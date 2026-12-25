import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import type { Duplex } from "node:stream";
import { isLoopbackHost } from "../config.js";
import { subscribeStagePlayer, type ActivityPlayer } from "./song-activity.js";
import { renderActivityHtml } from "./activity-page.js";
import { resolveSafeAssetPath, type ActivityModelCatalog } from "./model-catalog.js";
import type { PreviewSongs } from "./preview-songs.js";
import type { ActivityStageHub } from "./stage-hub.js";

const SESSION_COOKIE_NAME = "dafeiyu_activity_session";
const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const WS_PING_INTERVAL_MS = 25_000;
/** 前端只送播放操作與應援這類小訊息，限制單一 WebSocket 訊息大小避免記憶體濫用。 */
const WS_MAX_PAYLOAD_BYTES = 4096;
/** 憑證到期與成員離開語音頻道時的關閉代碼（前端收到任何關閉都會重新走授權流程）。 */
const WS_CLOSE_SESSION_EXPIRED = 4001;
const WS_CLOSE_LEFT_VOICE = 4003;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const CHEERS_PER_SOCKET_PER_SECOND = 3;
const SNOWFLAKE_RE = /^\d{17,20}$/;
/** 本機預覽憑證的伺服器 ID 固定加上此前綴，與真實伺服器（純數字 snowflake）命名空間完全分離。 */
const DEV_GUILD_PREFIX = "dev:";
const DEV_CHANNEL_ID = "dev:voice";
const DEV_GUILD_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
/** 經 Cloudflare Tunnel 等反向代理轉發時會出現的標頭；本機預覽只接受直連 loopback 的請求。 */
const PROXY_HEADER_NAMES = [
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cf-ipcountry",
  "cdn-loop",
  "true-client-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "forwarded",
] as const;

export interface RoomSessionPayload {
  guildId: string;
  channelId: string;
  userId: string;
  exp: number;
}

export interface DiscordOAuthResult {
  accessToken: string;
  userId: string;
}

export interface ActivityMemberAuthResult {
  allowed: boolean;
  reason?: string;
}

export interface ActivityServerOptions {
  host: string;
  port: number;
  fadeMs: number;
  clientId: string;
  clientSecret: string;
  hub: ActivityStageHub;
  modelCatalog?: ActivityModelCatalog | null;
  vendorDir?: string;
  /** 驗證此 Discord 使用者是否有權觀看該伺服器／語音房的 Activity 舞台。 */
  authorizeMember: (
    guildId: string,
    channelId: string,
    userId: string,
  ) => ActivityMemberAuthResult | Promise<ActivityMemberAuthResult>;
  /** 測試可注入：覆寫與 Discord OAuth2 換取 access_token 與 userId 的網路請求。 */
  exchangeOAuthCode?: (code: string) => Promise<DiscordOAuthResult>;
  /** 測試可注入：驗證既有應用程式 OAuth2 授權，不接受使用者帳號 token。 */
  verifyOAuthAccessToken?: (accessToken: string) => Promise<DiscordOAuthResult>;
  /**
   * 本機開發預覽（預設 false）。啟用時 host 必須為 loopback，否則 start() 直接拋錯；
   * 預覽憑證只發給直連 loopback 且未帶反向代理標頭的請求，且伺服器 ID 固定為 `dev:` 命名空間，
   * 不可能取得任何真實伺服器房間的舞台內容。
   */
  allowDevPreview?: boolean;
  /** 本機預覽可試唱的已轉唱歌曲。只在 allowDevPreview 時提供端點。 */
  previewSongs?: PreviewSongs;
  /**
   * 是否要求觀眾持續待在憑證綁定的語音頻道（預設 false）。
   * 啟用時收到成員語音狀態事件或定期快取重查發現已離開，即主動中斷 WebSocket。
   */
  strictVoiceCheck?: boolean;
  /**
   * 選填：以本機快取（如 guild.voiceStates.cache）確認成員是否仍在語音頻道，不應發出 REST 請求。
   * 回傳 undefined 表示無法判斷（例如伺服器不在快取），此時不中斷連線。
   */
  isMemberInVoiceChannel?: (guildId: string, channelId: string, userId: string) => boolean | undefined;
  /** 測試用固定密鑰；未指定時每次啟動隨機產生 32 bytes。 */
  sessionSecret?: Buffer;
  player?: ActivityPlayer;
  thumbnail?: (id: string) => Promise<string | undefined>;
  tokenTtlMs?: number;
  onLog?: (message: string) => void;
}

interface WsClientLike {
  readonly readyState: number;
  send(data: string): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: () => void): void;
  on(event: "message", listener: (data: Buffer, binary: boolean) => void): void;
  on(event: "pong", listener: () => void): void;
}

interface ActiveSocketEntry {
  ws: WsClientLike;
  session: RoomSessionPayload;
  alive: boolean;
  expiryTimer: ReturnType<typeof setTimeout> | null;
  unsubscribe: () => void;
}

interface WsServerLike {
  handleUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (client: WsClientLike) => void,
  ): void;
  close(cb?: () => void): void;
}

const MIME_BY_EXT: Record<string, string> = {
  ".json": "application/json; charset=utf-8",
  ".moc3": "application/octet-stream",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
};

const CUBISM4_COLOR_PATCH_RULES: ReadonlyArray<readonly [string, string]> = [
  [
    "precision mediump float;varying vec2       v_texCoord;uniform vec4       u_baseColor;uniform sampler2D  s_texture0;void main(){   gl_FragColor = texture2D(s_texture0 , v_texCoord) * u_baseColor;}",
    "precision mediump float;varying vec2 v_texCoord;uniform vec4 u_baseColor;uniform vec4 u_multiplyColor;uniform vec4 u_screenColor;uniform sampler2D s_texture0;void main(){vec4 texColor = texture2D(s_texture0, v_texCoord);texColor.rgb = texColor.rgb * u_multiplyColor.rgb;texColor.rgb = texColor.rgb + u_screenColor.rgb * texColor.a - texColor.rgb * u_screenColor.rgb;gl_FragColor = texColor * u_baseColor;}",
  ],
  [
    "precision mediump float;varying vec2       v_texCoord;varying vec4       v_clipPos;uniform vec4       u_baseColor;uniform vec4       u_channelFlag;uniform sampler2D  s_texture0;uniform sampler2D  s_texture1;void main(){   vec4 col_formask = texture2D(s_texture0 , v_texCoord) * u_baseColor;   vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;   float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;   col_formask = col_formask * maskVal;   gl_FragColor = col_formask;}",
    "precision mediump float;varying vec2 v_texCoord;varying vec4 v_clipPos;uniform vec4 u_baseColor;uniform vec4 u_multiplyColor;uniform vec4 u_screenColor;uniform vec4 u_channelFlag;uniform sampler2D s_texture0;uniform sampler2D s_texture1;void main(){vec4 texColor = texture2D(s_texture0, v_texCoord);texColor.rgb = texColor.rgb * u_multiplyColor.rgb;texColor.rgb = texColor.rgb + u_screenColor.rgb * texColor.a - texColor.rgb * u_screenColor.rgb;vec4 col_formask = texColor * u_baseColor;vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;col_formask = col_formask * maskVal;gl_FragColor = col_formask;}",
  ],
  [
    "precision mediump float;varying vec2 v_texCoord;varying vec4 v_clipPos;uniform sampler2D s_texture0;uniform sampler2D s_texture1;uniform vec4 u_channelFlag;uniform vec4 u_baseColor;void main(){vec4 col_formask = texture2D(s_texture0, v_texCoord) * u_baseColor;vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;col_formask = col_formask * (1.0 - maskVal);gl_FragColor = col_formask;}",
    "precision mediump float;varying vec2 v_texCoord;varying vec4 v_clipPos;uniform sampler2D s_texture0;uniform sampler2D s_texture1;uniform vec4 u_channelFlag;uniform vec4 u_baseColor;uniform vec4 u_multiplyColor;uniform vec4 u_screenColor;void main(){vec4 texColor = texture2D(s_texture0, v_texCoord);texColor.rgb = texColor.rgb * u_multiplyColor.rgb;texColor.rgb = texColor.rgb + u_screenColor.rgb * texColor.a - texColor.rgb * u_screenColor.rgb;vec4 col_formask = texColor * u_baseColor;vec4 clipMask = (1.0 - texture2D(s_texture1, v_clipPos.xy / v_clipPos.w)) * u_channelFlag;float maskVal = clipMask.r + clipMask.g + clipMask.b + clipMask.a;col_formask = col_formask * (1.0 - maskVal);gl_FragColor = col_formask;}",
  ],
  [
    'this._shaderSets[9].uniformBaseColorLocation=this.gl.getUniformLocation(this._shaderSets[9].shaderProgram,"u_baseColor")}',
    'this._shaderSets[9].uniformBaseColorLocation=this.gl.getUniformLocation(this._shaderSets[9].shaderProgram,"u_baseColor");for(let k=1;k<10;k++)this._shaderSets[k].uniformMultiplyColorLocation=this.gl.getUniformLocation(this._shaderSets[k].shaderProgram,"u_multiplyColor"),this._shaderSets[k].uniformScreenColorLocation=this.gl.getUniformLocation(this._shaderSets[k].shaderProgram,"u_screenColor")}',
  ],
  [
    "this.setIsCulling(this.getModel().getDrawableCulling(t)),this.drawMesh(",
    "this._currentDrawableIndex=t,this.setIsCulling(this.getModel().getDrawableCulling(t)),this.drawMesh(",
  ],
  [
    "this.gl.uniform4f(n.uniformBaseColorLocation,h.R,h.G,h.B,h.A)}",
    "this.gl.uniform4f(n.uniformBaseColorLocation,h.R,h.G,h.B,h.A),this._di=typeof t._currentDrawableIndex==='number'?t._currentDrawableIndex:-1,this._dr=this._di>=0&&t.getModel&&t.getModel()._model&&t.getModel()._model.drawables,this._mc=this._dr&&this._dr.multiplyColors,this._sc=this._dr&&this._dr.screenColors,this._o4=this._di*4,n.uniformMultiplyColorLocation&&(this._mc?this.gl.uniform4f(n.uniformMultiplyColorLocation,this._mc[this._o4],this._mc[this._o4+1],this._mc[this._o4+2],this._mc[this._o4+3]):this.gl.uniform4f(n.uniformMultiplyColorLocation,1,1,1,1)),n.uniformScreenColorLocation&&(this._sc?this.gl.uniform4f(n.uniformScreenColorLocation,this._sc[this._o4],this._sc[this._o4+1],this._sc[this._o4+2],this._sc[this._o4+3]):this.gl.uniform4f(n.uniformScreenColorLocation,0,0,0,1))}",
  ],
  [
    "this._clippingMaskBufferSize=256,",
    "this._clippingMaskBufferSize=2048,",
  ],
];

/**
 * 替 pixi-live2d-display@0.4.0 補上：
 * 1. Cubism 4.2 / 5.0 的 MultiplyColor 與 ScreenColor 著色器支援（修正鼻尖等處黑塊）
 * 2. 提高裁切遮罩緩衝區解析度（256 -> 2048），避免超過 36 組遮罩的大面積部件（如尾巴）外緣出現方塊鋸齒溢色
 */
export function patchCubism4ColorSupport(source: string): string {
  if (
    source.includes("u_multiplyColor") &&
    source.includes("u_screenColor") &&
    source.includes("_clippingMaskBufferSize=2048")
  ) {
    return source;
  }
  let patched = source;
  for (const [target, replacement] of CUBISM4_COLOR_PATCH_RULES) {
    if (!patched.includes(target)) {
      return source;
    }
    patched = patched.replace(target, replacement);
  }
  return patched;
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

function base64UrlDecode(str: string): Buffer {
  return Buffer.from(str, "base64url");
}

/** 簽發綁定單一伺服器與語音房的短效 HMAC-SHA256 憑證。 */
export function signRoomSessionToken(payload: RoomSessionPayload, secret: Buffer): string {
  const body = base64UrlEncode(JSON.stringify(payload));
  const sig = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

/** 驗證房間憑證的簽章與效期；無效或過期一律回傳 null。 */
export function verifyRoomSessionToken(
  token: string | undefined | null,
  secret: Buffer,
  now: number = Date.now(),
): RoomSessionPayload | null {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!body || !sig) return null;

  const expected = createHmac("sha256", secret).update(body).digest();
  let provided: Buffer;
  try {
    provided = base64UrlDecode(sig);
  } catch {
    return null;
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(body).toString("utf8")) as Partial<RoomSessionPayload>;
    if (
      typeof parsed.guildId !== "string" ||
      !parsed.guildId ||
      typeof parsed.channelId !== "string" ||
      typeof parsed.userId !== "string" ||
      !parsed.userId ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= now
    ) {
      return null;
    }
    return {
      guildId: parsed.guildId,
      channelId: parsed.channelId,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

interface ExtractedToken {
  token: string | null;
  fromCookie: boolean;
}

/**
 * 依序從 query `?token=`、`Authorization: Bearer` 取得房間憑證；
 * 只有 allowCookie=true（模型資產路徑）才退回讀取 Cookie，WebSocket 一律不接受 Cookie 憑證。
 */
function extractTokenFromRequest(req: IncomingMessage, url: URL, allowCookie: boolean): ExtractedToken {
  const queryToken = url.searchParams.get("token")?.trim();
  if (queryToken) return { token: queryToken, fromCookie: false };
  const auth = req.headers.authorization?.trim();
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return { token: bearer, fromCookie: false };
  }
  if (!allowCookie) return { token: null, fromCookie: false };
  const cookieToken = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME];
  return cookieToken ? { token: cookieToken, fromCookie: true } : { token: null, fromCookie: false };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function normalizeOrigin(raw: string): string {
  return raw.trim().replace(/\/+$/, "").toLowerCase();
}

/** 請求是否帶有任何反向代理標頭（代表並非本機直連）。 */
function hasProxyHeaders(req: IncomingMessage): boolean {
  return PROXY_HEADER_NAMES.some((name) => req.headers[name] !== undefined);
}

const REJECTION_LOG_INTERVAL_MS = 60_000;
const MAX_LOGGED_ORIGIN_LENGTH = 100;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * 將 Origin 清理成僅含 scheme://host[:port] 的可記錄字串：去除控制字元、
 * 捨棄帳密／路徑／query／fragment，並截斷至 100 字，避免日誌注入或外洩敏感資料。
 */
export function sanitizeOriginForLog(raw: string | undefined): string {
  if (raw === undefined) return "（缺少）";
  const cleaned = raw.replace(CONTROL_CHARS, "").trim();
  if (cleaned === "") return "（空白）";
  if (cleaned === "null") return "null";
  let result: string;
  try {
    const url = new URL(cleaned);
    if (!url.host) return "（無法解析）";
    result = `${url.protocol}//${url.host}`;
  } catch {
    return "（無法解析）";
  }
  return result.replace(CONTROL_CHARS, "").slice(0, MAX_LOGGED_ORIGIN_LENGTH);
}

/** 清理 Sec-Fetch-Site 標頭值以供記錄（去除控制字元、限制長度）。 */
export function sanitizeFetchSiteForLog(raw: string | undefined): string {
  if (raw === undefined) return "（缺少）";
  const cleaned = raw.replace(CONTROL_CHARS, "").trim().toLowerCase().slice(0, 32);
  return cleaned === "" ? "（空白）" : cleaned;
}

/** 不是應援訊息時回傳 undefined；是應援但格式不符時回傳 null，由呼叫端靜默丟棄。 */
function parseCheer(raw: string): { x: number; y: number } | null | undefined {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  if (data?.type !== "cheer") return;
  const { x, y } = data;
  const ratio = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
  if (!ratio(x) || !ratio(y) || Object.keys(data).some(k => k !== "type" && k !== "x" && k !== "y")) return null;
  return { x, y };
}

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function stripProxyPrefix(pathname: string): string {
  if (pathname === "/.proxy") return "/";
  if (pathname.startsWith("/.proxy/")) return pathname.slice("/.proxy".length);
  return pathname;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error("請求內容過大");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("請求格式必須為 JSON 物件");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

async function defaultExchangeDiscordOAuthCode(
  clientId: string,
  clientSecret: string,
  code: string,
): Promise<DiscordOAuthResult> {
  const tokenBody = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: "authorization_code",
    code,
  });
  const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenBody.toString(),
  });
  if (!tokenRes.ok) {
    throw new Error(`Discord OAuth2 換取權杖失敗（HTTP ${tokenRes.status}）`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: unknown };
  const accessToken = typeof tokenJson.access_token === "string" ? tokenJson.access_token : "";
  if (!accessToken) {
    throw new Error("Discord OAuth2 回應缺少 access_token");
  }

  const userRes = await fetch("https://discord.com/api/v10/users/@me", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) {
    throw new Error(`查詢 Discord 使用者身分失敗（HTTP ${userRes.status}）`);
  }
  const userJson = (await userRes.json()) as { id?: unknown };
  const userId = typeof userJson.id === "string" ? userJson.id : "";
  if (!SNOWFLAKE_RE.test(userId)) {
    throw new Error("Discord 使用者 ID 格式無效");
  }
  return { accessToken, userId };
}

export async function verifyDiscordOAuthAccessToken(
  clientId: string,
  accessToken: string,
  request: typeof fetch = fetch,
): Promise<DiscordOAuthResult> {
  const response = await request("https://discord.com/api/v10/oauth2/@me", {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Discord OAuth2 授權已失效");
  const data = await response.json() as {
    application?: { id?: string }; user?: { id?: string }; scopes?: string[]; expires?: string;
  };
  if (data.application?.id !== clientId || !data.scopes?.includes("identify") ||
      !SNOWFLAKE_RE.test(data.user?.id ?? "") ||
      !Number.isFinite(Date.parse(data.expires ?? "")) || Date.parse(data.expires!) <= Date.now()) {
    throw new Error("Discord OAuth2 授權不符合此應用程式");
  }
  return { accessToken, userId: data.user!.id! };
}

/**
 * 大肥魚 Discord Activity 獨立 HTTP + WebSocket 伺服器：
 * - 預設僅綁定本機 127.0.0.1（由 Cloudflare Tunnel 轉發，不對外開 Port）
 * - 透過 Discord OAuth2 與房間成員驗證後核發單房短效憑證
 * - WebSocket 推播與本機 Live2D 模型檔皆強制驗證憑證，杜絕跨服串台與外人存取
 */
export class ActivityServer {
  private server: Server | null = null;
  private wss: WsServerLike | null = null;
  private readonly sessionSecret: Buffer;
  private readonly tokenTtlMs: number;
  private readonly activeSockets = new Set<ActiveSocketEntry>();
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private actualPort: number;
  private patchedCubism4Cache: { mtimeMs: number; data: Buffer } | null = null;
  private readonly rejectionLoggedAt = new Map<string, number>();

  constructor(private readonly options: ActivityServerOptions) {
    this.sessionSecret = options.sessionSecret ?? randomBytes(32);
    this.tokenTtlMs = Math.max(60_000, options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS);
    this.actualPort = options.port;
  }

  get url(): string {
    return `http://${this.options.host}:${this.actualPort}`;
  }

  get port(): number {
    return this.actualPort;
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[activity] ${message}`);
  }

  private warn(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.warn(`[activity] ${message}`);
  }

  /**
   * 記錄因 Origin／Sec-Fetch-Site 被拒的請求；同類訊息每 60 秒最多一次。
   * 只記錄清理後的 Origin 與 Sec-Fetch-Site，不記錄 token、Cookie 或 query。
   */
  private logOriginRejection(kind: "websocket" | "asset", req: IncomingMessage): void {
    const now = Date.now();
    const last = this.rejectionLoggedAt.get(kind);
    if (last !== undefined && now - last < REJECTION_LOG_INTERVAL_MS) return;
    this.rejectionLoggedAt.set(kind, now);
    const target = kind === "websocket" ? "WebSocket 升級" : "模型資產請求";
    const origin = sanitizeOriginForLog(firstHeader(req.headers.origin));
    const fetchSite = sanitizeFetchSiteForLog(firstHeader(req.headers["sec-fetch-site"]));
    this.warn(`警告：已拒絕${target}（來源檢查未通過）Origin=${origin} Sec-Fetch-Site=${fetchSite}；60 秒內同類訊息不再重複記錄`);
  }

  private detectVendorAvailability(): { hasOfficialSdkVendor: boolean; hasLive2dVendor: boolean } {
    const dir = this.options.vendorDir;
    if (!dir) return { hasOfficialSdkVendor: false, hasLive2dVendor: false };
    const hasOfficialSdkVendor = existsSync(path.join(dir, "discord-sdk.mjs"));
    const hasLive2dVendor =
      existsSync(path.join(dir, "live2dcubismcore.min.js")) &&
      existsSync(path.join(dir, "pixi.min.js")) &&
      existsSync(path.join(dir, "pixi-live2d-cubism4.min.js"));
    return { hasOfficialSdkVendor, hasLive2dVendor };
  }

  private buildModelInfo() {
    const catalog = this.options.modelCatalog;
    if (!catalog) {
      return { enabled: false, entryFile: "", name: "", expressions: [] as string[] };
    }
    return {
      enabled: true,
      entryFile: catalog.modelEntryFile,
      revision: catalog.revision,
      name: catalog.modelName,
      mouthParts: catalog.mouthParts,
      greeting: this.options.hub.localAction("打招呼"),
      rig: { bindings: catalog.profile.bindings, outputs: catalog.profile.outputs, camera: catalog.profile.camera },
      expressions: catalog.expressions.map((e) => e.name),
      singing: catalog.profile.singing,
    };
  }

  /**
   * WebSocket 與帶 Cookie 資產請求允許的 Origin（皆以小寫比較）。
   * Discord Activity iframe 的來源固定為 https://<應用程式 ID>.discordsays.com，瀏覽器送出的
   * Origin 即為此值；Discord 代理（/.proxy）轉發至 URL Mapping 目標時保留原 Origin，
   * 若代理改寫大小寫或附帶結尾斜線，normalizeOrigin 仍可容忍。其餘任何網站一律拒絕。
   */
  private getAllowedOrigins(): Set<string> {
    const allowed = new Set<string>();
    if (this.options.clientId) {
      allowed.add(normalizeOrigin(`https://${this.options.clientId}.discordsays.com`));
    }
    if (this.options.allowDevPreview) {
      for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
        allowed.add(normalizeOrigin(`http://${host}:${this.actualPort}`));
      }
    }
    return allowed;
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return false;
    return this.getAllowedOrigins().has(normalizeOrigin(origin));
  }

  /**
   * 僅以 Cookie 取得憑證的資產請求需額外確認來自舞台頁本身：
   * - 帶 Origin 時必須在白名單內；
   * - 帶 Sec-Fetch-Site 時必須為 same-origin（或使用者直接開啟的 none）。
   * Live2D 貼圖、moc3 等以相對路徑載入會遺失 ?token=，只能依賴 Cookie；同源 GET 通常不帶 Origin，
   * 若 Discord 代理剝除 Sec-Fetch-* 標頭則兩者皆缺，此時退回 SameSite Cookie 的瀏覽器保護。
   */
  private isCookieAssetRequestTrusted(req: IncomingMessage): boolean {
    const origin = firstHeader(req.headers.origin);
    if (origin !== undefined && !this.isAllowedOrigin(origin)) return false;
    const fetchSite = firstHeader(req.headers["sec-fetch-site"])?.trim().toLowerCase();
    if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") return false;
    return true;
  }

  private disconnect(entry: ActiveSocketEntry, code: number, reason: string): void {
    this.releaseEntry(entry);
    try {
      entry.ws.close(code, reason);
    } catch {
      entry.ws.terminate();
    }
  }

  private releaseEntry(entry: ActiveSocketEntry): void {
    if (!this.activeSockets.delete(entry)) return;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    entry.unsubscribe();
  }

  /**
   * 由 Discord voiceStateUpdate 事件轉入：成員離開（或切換出）憑證綁定的語音頻道時立即中斷其連線。
   * ACTIVITY_STRICT_VOICE_CHECK=false 時不處理（憑證效期仍照常套用）。
   */
  handleMemberVoiceStateUpdate(guildId: string, userId: string, channelId: string | null): void {
    if (!this.options.strictVoiceCheck) return;
    for (const entry of [...this.activeSockets]) {
      const { session } = entry;
      if (session.guildId !== guildId || session.userId !== userId) continue;
      if (session.channelId === channelId) continue;
      this.log("觀眾已離開語音頻道，中斷其舞台連線");
      this.disconnect(entry, WS_CLOSE_LEFT_VOICE, "left voice channel");
    }
  }

  /** 定期檢查：憑證到期一律中斷；嚴格模式下以快取重查成員是否仍在語音頻道。 */
  private sweepSessions(now: number): void {
    const checkVoice = this.options.strictVoiceCheck ? this.options.isMemberInVoiceChannel : undefined;
    for (const entry of [...this.activeSockets]) {
      const { session } = entry;
      if (session.exp <= now) {
        this.disconnect(entry, WS_CLOSE_SESSION_EXPIRED, "session expired");
        continue;
      }
      if (!checkVoice) continue;
      let inChannel: boolean | undefined;
      try {
        inChannel = checkVoice(session.guildId, session.channelId, session.userId);
      } catch {
        inChannel = undefined;
      }
      if (inChannel === false) {
        this.disconnect(entry, WS_CLOSE_LEFT_VOICE, "left voice channel");
      }
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.options.allowDevPreview && !isLoopbackHost(this.options.host)) {
      throw new Error("ACTIVITY_DEV_PREVIEW 僅允許綁定 loopback（127.0.0.1／::1／localhost），拒絕啟動");
    }
    const require = createRequire(import.meta.url);
    const { WebSocketServer } = require("ws") as {
      WebSocketServer: new (opts: { noServer: boolean; perMessageDeflate: boolean; maxPayload: number }) => WsServerLike;
    };
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: WS_MAX_PAYLOAD_BYTES });
    this.wss = wss;

    const srv = createServer((req, res) => {
      void this.handleHttp(req, res).catch((error: unknown) => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "伺服器內部錯誤" });
        }
        this.log(`請求處理失敗：${error instanceof Error ? error.message : String(error)}`);
      });
    });

    srv.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        srv.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        srv.off("error", onError);
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        this.server = srv;
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(this.options.port, this.options.host);
    });

    this.pingTimer = setInterval(() => {
      this.sweepSessions(Date.now());
      for (const entry of this.activeSockets) {
        if (!entry.alive) {
          entry.ws.terminate();
          continue;
        }
        entry.alive = false;
        try {
          entry.ws.ping();
        } catch {
          entry.ws.terminate();
        }
      }
    }, WS_PING_INTERVAL_MS);
    this.pingTimer.unref?.();

    const { hasLive2dVendor } = this.detectVendorAvailability();
    const modelLabel = this.options.modelCatalog
      ? `Live2D 模型「${this.options.modelCatalog.modelName}」（${this.options.modelCatalog.expressions.length} 種表情｜前端套件：${hasLive2dVendor ? "就緒" : "未下載，請執行 npm run download:activity"}）`
      : "語音舞台模式（未設定 ACTIVITY_MODEL_DIR）";
    this.log(`Discord Activity 舞台已啟動：${this.url}（${modelLabel}）`);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, `http://${this.options.host}:${this.actualPort}`);
    } catch {
      sendJson(res, 400, { error: "無效的網址" });
      return;
    }

    const pathname = stripProxyPrefix(parsed.pathname);
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        modelLoaded: Boolean(this.options.modelCatalog),
        subscribers: this.options.hub.getSubscriberCount(),
      });
      return;
    }

    if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const { hasOfficialSdkVendor, hasLive2dVendor } = this.detectVendorAvailability();
      const html = renderActivityHtml({
        clientId: this.options.clientId,
        fadeMs: this.options.fadeMs,
        hasOfficialSdkVendor,
        hasLive2dVendor,
        hasModel: Boolean(this.options.modelCatalog),
        allowDevPreview: this.options.allowDevPreview === true,
      });
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(html);
      return;
    }

    if (method === "POST" && pathname === "/api/activity/auth") {
      await this.handleDiscordAuth(req, res);
      return;
    }

    if (method === "POST" && pathname === "/api/activity/dev-auth") {
      await this.handleDevAuth(req, res);
      return;
    }

    if (method === "GET" && this.options.allowDevPreview && pathname.startsWith("/api/preview/songs")) {
      await this.handlePreviewSongs(req, res, pathname.slice("/api/preview/songs".length));
      return;
    }

    if (method === "GET" && pathname.startsWith("/assets/vendor/")) {
      const subPath = pathname.slice("/assets/vendor/".length);
      this.serveStaticAsset(this.options.vendorDir, subPath, res, true);
      return;
    }

    if (method === "GET" && pathname.startsWith("/assets/model/")) {
      const { token, fromCookie } = extractTokenFromRequest(req, parsed, true);
      if (fromCookie && !this.isCookieAssetRequestTrusted(req)) {
        this.logOriginRejection("asset", req);
        sendJson(res, 403, { error: "拒絕跨站存取模型資產" });
        return;
      }
      const session = verifyRoomSessionToken(token, this.sessionSecret);
      if (!session) {
        sendJson(res, 401, { error: "未授權存取模型資產" });
        return;
      }
      const subPath = pathname.slice("/assets/model/".length);
      this.serveStaticAsset(this.options.modelCatalog?.rootDir, subPath, res, false);
      return;
    }

    sendJson(res, 404, { error: "找不到路徑" });
  }

  private async handleDiscordAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : "無效請求" });
      return;
    }

    const code = typeof body.code === "string" ? body.code.trim() : "";
    const accessToken = typeof body.accessToken === "string" ? body.accessToken.trim() : "";
    const guildId = typeof body.guildId === "string" ? body.guildId.trim() : "";
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
    if ((!code && !accessToken) || !SNOWFLAKE_RE.test(guildId) || !SNOWFLAKE_RE.test(channelId)) {
      sendJson(res, 400, { error: "缺少有效的 code、guildId 或 channelId" });
      return;
    }

    let oauth: DiscordOAuthResult;
    try {
      oauth = accessToken
        ? await (this.options.verifyOAuthAccessToken
            ? this.options.verifyOAuthAccessToken(accessToken)
            : verifyDiscordOAuthAccessToken(this.options.clientId, accessToken))
        : this.options.exchangeOAuthCode
        ? await this.options.exchangeOAuthCode(code)
        : await defaultExchangeDiscordOAuthCode(
            this.options.clientId,
            this.options.clientSecret,
            code,
          );
    } catch {
      this.log("OAuth2 驗證失敗");
      sendJson(res, 401, { error: "Discord 身分驗證失敗" });
      return;
    }

    const decision = await this.options.authorizeMember(guildId, channelId, oauth.userId);
    if (!decision.allowed) {
      sendJson(res, 403, { error: decision.reason || "無權限觀看此語音房的舞台" });
      return;
    }

    const wsToken = signRoomSessionToken(
      {
        guildId,
        channelId,
        userId: oauth.userId,
        exp: Date.now() + this.tokenTtlMs,
      },
      this.sessionSecret,
    );
    const maxAgeSec = Math.floor(this.tokenTtlMs / 1000);
    const isHttps = req.headers["x-forwarded-proto"] === "https";
    const cookieAttrs = isHttps
      ? `HttpOnly; Path=/; SameSite=None; Secure; Max-Age=${maxAgeSec}`
      : `HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}`;

    sendJson(
      res,
      200,
      {
        access_token: oauth.accessToken,
        wsToken,
        guildId,
        channelId,
        model: this.buildModelInfo(),
      },
      { "Set-Cookie": `${SESSION_COOKIE_NAME}=${wsToken}; ${cookieAttrs}` },
    );
  }

  private async handleDevAuth(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.allowDevPreview) {
      sendJson(res, 403, { error: "未啟用本機預覽模式" });
      return;
    }
    // Cloudflare Tunnel 也是從本機連入，remoteAddress 同樣是 loopback；必須同時排除反向代理標頭
    if (!isLoopbackHost(req.socket.remoteAddress ?? "") || hasProxyHeaders(req)) {
      sendJson(res, 403, { error: "本機預覽僅限本機直接連線" });
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      body = {};
    }
    const rawGuild = typeof body.guildId === "string" ? body.guildId.trim() : "";
    const devName = rawGuild.startsWith(DEV_GUILD_PREFIX) ? rawGuild.slice(DEV_GUILD_PREFIX.length) : rawGuild;
    if (devName && (!DEV_GUILD_NAME_RE.test(devName) || /^\d+$/.test(devName))) {
      sendJson(res, 400, { error: "預覽伺服器名稱僅限英數、底線與連字號，且不可為純數字 ID" });
      return;
    }
    const guildId = DEV_GUILD_PREFIX + (devName || "dev-preview");
    const wsToken = signRoomSessionToken(
      {
        guildId,
        channelId: DEV_CHANNEL_ID,
        userId: "dev-local-user",
        exp: Date.now() + this.tokenTtlMs,
      },
      this.sessionSecret,
    );
    const maxAgeSec = Math.floor(this.tokenTtlMs / 1000);
    sendJson(
      res,
      200,
      {
        wsToken,
        guildId,
        channelId: DEV_CHANNEL_ID,
        model: {
          ...this.buildModelInfo(), preview: this.options.hub.previewActions(),
          settingsFile: this.options.modelCatalog?.settingsFile,
          previewFiles: {
            expressions: this.options.modelCatalog?.expressions.map(e => e.file) ?? [],
            motions: this.options.modelCatalog?.motions ?? [],
          },
        },
      },
      { "Set-Cookie": `${SESSION_COOKIE_NAME}=${wsToken}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}` },
    );
  }

  /** 本機預覽專用：歌曲清單、音檔與時間軸。只接受本機直連的同站請求，路徑只認 64 位十六進位的歌曲代號。 */
  private async handlePreviewSongs(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
    const site = req.headers["sec-fetch-site"];
    if (!isLoopbackHost(req.socket.remoteAddress ?? "") || hasProxyHeaders(req) ||
        (site !== undefined && site !== "same-origin" && site !== "none")) {
      sendJson(res, 403, { error: "本機預覽僅限本機直接連線" });
      return;
    }
    const songs = this.options.previewSongs;
    if (rest === "" || rest === "/") {
      sendJson(res, 200, songs ? { songs: songs.list(), hint: songs.hint } : { songs: [], hint: "未設定轉唱設定檔" });
      return;
    }
    const match = /^\/([a-f0-9]{64})\/(audio|timeline)$/.exec(rest);
    if (!match) {
      sendJson(res, 400, { error: "無效的歌曲代號" });
      return;
    }
    const song = songs?.locate(match[1]!);
    if (!songs || !song) {
      sendJson(res, 404, { error: "找不到可試唱的歌曲" });
      return;
    }
    if (match[2] === "timeline") {
      const timeline = await songs.timeline(match[1]!);
      if (timeline) sendJson(res, 200, timeline);
      else sendJson(res, 404, { error: "找不到可試唱的歌曲" });
      return;
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
    const partial = Boolean(range && (range[1] || range[2]));
    let start = 0, end = song.size - 1;
    if (range && range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range && range[2]) {
      start = Math.max(0, song.size - Number(range[2]));
    }
    if (!(start <= end)) {
      res.writeHead(416, { "Content-Range": "bytes */" + song.size });
      res.end();
      return;
    }
    res.writeHead(partial ? 206 : 200, {
      "Content-Type": "audio/wav",
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...(partial ? { "Content-Range": "bytes " + start + "-" + end + "/" + song.size } : {}),
    });
    const stream = createReadStream(song.file, { start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  private serveStaticAsset(
    rootDir: string | undefined,
    subPath: string,
    res: ServerResponse,
    cacheable: boolean,
  ): void {
    if (!rootDir) {
      sendJson(res, 404, { error: "未設定資產目錄" });
      return;
    }
    const safePath = resolveSafeAssetPath(rootDir, subPath);
    const relative = safePath && path.relative(rootDir, safePath).split(path.sep).join("/");
    if (!safePath || (!cacheable && (!relative || !this.options.modelCatalog?.assets.has(relative)))) {
      sendJson(res, 403, { error: "無效的資產路徑" });
      return;
    }
    let stats;
    try {
      stats = statSync(safePath);
    } catch {
      sendJson(res, 404, { error: "找不到資產檔案" });
      return;
    }
    if (!stats.isFile()) {
      sendJson(res, 404, { error: "找不到資產檔案" });
      return;
    }
    const ext = path.extname(safePath).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
    let data: Buffer;
    if (cacheable && path.basename(safePath).toLowerCase() === "pixi-live2d-cubism4.min.js") {
      if (this.patchedCubism4Cache && this.patchedCubism4Cache.mtimeMs === stats.mtimeMs) {
        data = this.patchedCubism4Cache.data;
      } else {
        const patched = patchCubism4ColorSupport(readFileSync(safePath, "utf8"));
        data = Buffer.from(patched, "utf8");
        this.patchedCubism4Cache = { mtimeMs: stats.mtimeMs, data };
      }
    } else {
      data = readFileSync(safePath);
    }
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": String(data.length),
      "Cache-Control": cacheable ? "public, max-age=3600" : "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(data);
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.wss) {
      socket.destroy();
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "/", `http://${this.options.host}:${this.actualPort}`);
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const pathname = stripProxyPrefix(parsed.pathname);
    if (pathname !== "/ws") {
      rejectUpgrade(socket, "404 Not Found");
      return;
    }
    // 防止跨站 WebSocket 劫持：瀏覽器一定會送 Origin，缺少或不在白名單一律拒絕
    if (!this.isAllowedOrigin(firstHeader(req.headers.origin))) {
      this.logOriginRejection("websocket", req);
      rejectUpgrade(socket, "403 Forbidden");
      return;
    }
    // 只接受 ?token= 或 Bearer，不接受 Cookie（避免其他網站借用瀏覽器 Cookie 建立連線）
    const { token } = extractTokenFromRequest(req, parsed, false);
    const session = verifyRoomSessionToken(token, this.sessionSecret);
    if (!session) {
      rejectUpgrade(socket, "401 Unauthorized");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const entry: ActiveSocketEntry = {
        ws,
        alive: true,
        session,
        expiryTimer: null,
        unsubscribe: () => undefined,
      };
      const send = (message: object) => {
        if (ws.readyState !== 1) return;
        try { ws.send(JSON.stringify(message)); } catch { /* 連線已關閉 */ }
      };
      const unsubscribeStage = this.options.hub.subscribe(session.guildId, message => send({ ...message, serverNow: Date.now() }), session.channelId);
      const { player, isMemberInVoiceChannel } = this.options;
      // 沿用同一條已驗證的舞台連線，個人控制權不經共用舞台廣播。
      const songs = player && isMemberInVoiceChannel && !session.guildId.startsWith(DEV_GUILD_PREFIX)
        ? subscribeStagePlayer(session, player, isMemberInVoiceChannel, send, this.options.thumbnail) : undefined;
      entry.unsubscribe = () => { songs?.stop(); unsubscribeStage(); };
      let cheerResetAt = 0;
      let cheers = 0;
      ws.on("message", (data, binary) => {
        if (binary || ws.readyState !== 1) return;
        const raw = data.toString("utf8");
        const cheer = parseCheer(raw);
        // 應援與播放操作分開限流，狂點應援不會讓點歌者無法暫停。
        if (cheer === undefined) return songs?.command(raw);
        const now = Date.now();
        if (!cheer || now >= session.exp) return;
        if (now >= cheerResetAt) {
          cheerResetAt = now + 1000;
          cheers = 0;
        }
        if (++cheers <= CHEERS_PER_SOCKET_PER_SECOND) {
          this.options.hub.cheer(session.guildId, session.channelId, cheer.x, cheer.y);
        }
      });
      this.activeSockets.add(entry);
      // 憑證只在連線時驗證一次，因此依 exp 排程到期即中斷；前端斷線後會重新授權取得新憑證
      entry.expiryTimer = setTimeout(() => {
        entry.expiryTimer = null;
        if (this.activeSockets.has(entry)) {
          this.disconnect(entry, WS_CLOSE_SESSION_EXPIRED, "session expired");
        }
      }, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, session.exp - Date.now())));
      entry.expiryTimer.unref?.();

      const cleanup = (): void => {
        this.releaseEntry(entry);
      };
      ws.on("pong", () => {
        entry.alive = true;
      });
      ws.on("close", cleanup);
      ws.on("error", cleanup);
    });
  }

  async stop(): Promise<void> {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const entry of [...this.activeSockets]) {
      this.releaseEntry(entry);
      try {
        entry.ws.close(1001, "server shutting down");
      } catch {
        // 忽略關閉中錯誤
      }
    }
    this.activeSockets.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    const srv = this.server;
    this.server = null;
    if (!srv) return;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
