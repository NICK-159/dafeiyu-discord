import { VOCAL_FRAME_MS } from "../voice/vocal-envelope.js";
import { actionKey, overlayBehavior, type ActionLibrary } from "./actions.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { VtsConfig } from "../config.js";
import type { AgentTool } from "../tools/tools.js";
import { toTraditionalTaiwan } from "../core/traditional.js";
import { PCM_BYTES_PER_SECOND } from "../voice/voice.js";

import { BUILTIN_VTS_GESTURES, computeGesturePose, mixPose, resolveBuiltinGesture,
  type VtsActivityState, type VtsGestureName, type Behavior } from "./behavior.js";
export { BUILTIN_VTS_GESTURES, computeGesturePose, resolveBuiltinGesture,
  type VtsActivityState, type VtsGestureName, type GesturePoseOffset } from "./behavior.js";

const API_NAME = "VTubeStudioPublicAPI";
const API_VERSION = "1.0";
const PLUGIN_NAME = "DaFeiYu";
const PLUGIN_DEVELOPER = "DaFeiYu Bot";
const REQUEST_TIMEOUT_MS = 10000;
const LIPSYNC_TICK_MS = 50; // 20 FPS（停用待機動態時的純嘴型模式）
const MOTION_TICK_MS = 33; // ~30 FPS（擬真鏡頭追蹤主迴圈）
const INITIAL_RECONNECT_MS = 3000;
const MAX_RECONNECT_MS = 30000;
const LIPSYNC_NOISE_FLOOR = 0.012;

export interface VtsStatus {
  enabled: boolean;
  connected: boolean;
  authenticated: boolean;
  wsUrl: string;
  mouthOpen: number;
  activeExpressions: string[];
}

export interface VtsExpressionInfo {
  name: string;
  file: string;
  active: boolean;
}

export interface VtsHotkeyInfo {
  id: string;
  name: string;
  type: string;
  file: string;
}

export interface VtsParameterInfo {
  name: string;
  min: number;
  max: number;
  defaultValue: number;
  value: number;
}

export interface ParsedLive2dReply {
  /** 已剝除 [live2d:...] 標籤後的乾淨回覆文字。 */
  text: string;
  /** 從回覆中擷取出的動作／表情指令名稱（依出現順序）。 */
  directives: string[];
}

const LIVE2D_TAG_RE = /\[live2d\s*[:：]\s*([^\]\r\n]{1,64})\]/gi;
const DEFAULT_EXPRESSION_AUTO_RESET_MS = 18000;
const MAX_PROMPT_EXPRESSIONS = 40;
const MAX_PROMPT_HOTKEYS = 25;

function stripExpExtension(name: string): string {
  return name.replace(/\.exp3\.json$/i, "").trim();
}

function normalizeLabel(name: string): string {
  return toTraditionalTaiwan(stripExpExtension(name)).trim().toLowerCase();
}

/** 擷取並剝除回覆中的 `[live2d:名稱]` 標籤（支援以逗號／頓號組合多個項目），確保不外露到文字、字幕、語音或歷史。 */
export function parseAndStripLive2dTags(raw: string): ParsedLive2dReply {
  const directives: string[] = [];
  const stripped = raw.replace(LIVE2D_TAG_RE, (_match, target: string) => {
    for (const part of target.split(/[,，、|+]+/)) {
      const cleaned = part.trim();
      if (cleaned) directives.push(cleaned);
    }
    return "";
  });
  const text = stripped
    .replace(/^[ \t]+/gm, (spaces, offset: number) => (offset === 0 ? "" : spaces))
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { text, directives };
}

export interface VtsSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
}

export type VtsSocketFactory = (url: string) => VtsSocketLike;

const WS_OPEN = 1;

interface NodeWsInstance {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: "open", listener: () => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: () => void): void;
  on(event: "message", listener: (data: Buffer | string) => void): void;
}

/**
 * 使用 ws 並明確關閉 perMessageDeflate，避免與 VTube Studio 舊版 websocket-sharp
 * 在第 2 幀之後發生壓縮不相容導致回應逾時。
 */
function createDefaultVtsSocket(url: string): VtsSocketLike {
  const require = createRequire(import.meta.url);
  const WsCtor = require("ws") as new (
    address: string,
    options: { perMessageDeflate: boolean },
  ) => NodeWsInstance;
  const ws = new WsCtor(url, { perMessageDeflate: false });
  const adapter: VtsSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close() {
      ws.close();
    },
    addEventListener(type: string, listener: ((event: { data: unknown }) => void) | (() => void)) {
      if (type === "message") {
        const onMsg = listener as (event: { data: unknown }) => void;
        ws.on("message", (buf) => {
          const text = typeof buf === "string" ? buf : buf.toString("utf8");
          onMsg({ data: text });
        });
      } else if (type === "open") {
        ws.on("open", listener as () => void);
      } else if (type === "close") {
        ws.on("close", listener as () => void);
      } else if (type === "error") {
        ws.on("error", listener as () => void);
      }
    },
  };
  return adapter;
}

/** 從 48kHz / 16-bit LE / stereo PCM 切片計算嘴型開合度（0.0～1.0）。 */
export function computeMouthOpenFromPcm(
  pcm48kStereo: Buffer,
  gain: number = 7.5,
  noiseFloor: number = LIPSYNC_NOISE_FLOOR,
): number {
  const sampleCount = Math.floor(pcm48kStereo.length / 2);
  if (sampleCount === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i++) {
    const normalized = pcm48kStereo.readInt16LE(i * 2) / 32768;
    sumSq += normalized * normalized;
  }
  return mouthFromLevel(Math.sqrt(sumSq / sampleCount), gain, noiseFloor);
}

export function mouthFromLevel(rms: number, gain: number, noiseFloor = LIPSYNC_NOISE_FLOOR) {
  if (rms <= noiseFloor) return 0;
  const scaled = Math.min(1, (rms - noiseFloor) * gain);
  return Math.round(Math.pow(scaled, 0.7) * 1000) / 1000;
}

/** 解析環境變數表情對應表，例如「開心=smile.exp3.json,生氣=angry.exp3.json」。 */
export function parseVtsExpressionsMap(raw: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  for (const entry of (raw ?? "").split(/[,，\n]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const alias = trimmed.slice(0, eq).trim();
    const file = trimmed.slice(eq + 1).trim();
    if (alias && file) map[alias] = file;
  }
  return map;
}

export interface VtsAdapterOptions {
  config: VtsConfig;
  socketFactory?: VtsSocketFactory;
  onLog?: (message: string) => void;
}

interface PendingRequest {
  resolve: (data: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * VTube Studio Public API 1.0 轉接層：
 * - 自動認證並將外掛 Token 儲存在本機檔案（不印出至日誌）
 * - 斷線自動退避重連，絕不干擾文字或語音主流程
 * - 依真實播放 PCM 即時驅動嘴型，停止／插話／斷線立刻歸零閉合
 * - 支援柔和待機呼吸眨眼與表情切換
 */
export class VtsAdapter {
  private socket: VtsSocketLike | null = null;
  private connected = false;
  private authenticated = false;
  private closed = false;
  private reconnectDelayMs = INITIAL_RECONNECT_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private lipSyncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private reqCounter = 0;

  private currentMouthOpen = 0;
  private currentModelName = "";
  private modelRevision = 0;
  private modelReady = false;
  private readonly activeExpressions = new Set<string>();
  private readonly initialActiveExpressions = new Set<string>();
  private cachedExpressions: VtsExpressionInfo[] = [];
  private cachedHotkeys: VtsHotkeyInfo[] = [];
  private readonly cachedParameterBounds = new Map<
    string,
    { min: number; max: number; defaultValue: number }
  >();
  private expressionResetTimer: ReturnType<typeof setTimeout> | null = null;

  // 擬真鏡頭追蹤狀態（30 FPS 平滑緩動）
  private activityState: VtsActivityState = "idle";
  private thinkingSide: 1 | -1 = 1;
  private activeGesture: { name?: VtsGestureName; action?: Behavior; startedAt: number; side: 1 | -1 } | null = null;
  private activeLipSync: { vocals?: Float32Array; pcm: Buffer; startedAt: number; smoothed: number } | null = null;
  private lastMotionTickAt = Date.now();
  private motionElapsedSec = 0;
  private nextBlinkAt = Date.now() + 2600;
  private blinkUntil = 0;
  private pendingSecondBlinkAt = 0;
  private nextDriftAt = 0;
  private driftTarget = { angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 };
  private nextGazeAt = 0;
  private gazeTarget = { x: 0, y: 0 };
  private smoothedPose = {
    angleX: 0,
    angleY: 0,
    angleZ: 0,
    posX: 0,
    posY: 0,
    posZ: 0,
    eyeX: 0,
    eyeY: 0,
    brows: 0.5,
  };

  private readonly socketFactory: VtsSocketFactory;
  private readonly onLog: ((message: string) => void) | undefined;

  constructor(private readonly options: VtsAdapterOptions) {
    this.socketFactory = options.socketFactory ?? createDefaultVtsSocket;
    this.onLog = options.onLog;
  }

  private log(message: string): void {
    if (this.onLog) this.onLog(message);
    else console.log(`[vts] ${message}`);
  }

  start(): void {
    this.closed = false;
    this.connect();
  }

  private connect(): void {
    if (this.closed) return;
    this.clearReconnectTimer();

    let ws: VtsSocketLike;
    try {
      ws = this.socketFactory(this.options.config.wsUrl);
    } catch (error) {
      this.log(`無法建立連線：${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    ws.addEventListener("open", () => {
      if (this.socket !== ws || this.closed) return;
      this.connected = true;
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      void this.authenticate().catch((error: unknown) => {
        this.log(`認證失敗：${error instanceof Error ? error.message : String(error)}，稍後自動重連…`);
        if (this.socket === ws && !this.closed) {
          try {
            ws.close();
          } catch {
            // 忽略
          }
        }
      });
    });

    ws.addEventListener("message", (event) => {
      if (this.socket !== ws) return;
      this.handleMessage(event.data);
    });

    ws.addEventListener("error", () => {
      // 錯誤細節交由 close 統一處理與重連，避免重複刷日誌
    });

    ws.addEventListener("close", () => {
      if (this.socket !== ws) return;
      const wasAuthed = this.authenticated;
      this.socket = null;
      this.connected = false;
      this.authenticated = false;
      this.invalidateModel();
      this.activityState = "idle";
      this.stopLipSyncLocalOnly();
      this.stopIdleLoop();
      this.rejectAllPending("VTube Studio 連線已中斷");
      if (wasAuthed && !this.closed) {
        this.log("與 VTube Studio 斷線，將自動嘗試重連…");
      }
      if (!this.closed) this.scheduleReconnect();
    });
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_MS, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** 舊模型的非同步回應不可再修改新模型，重新探索完成前也不送出舊的追蹤值。 */
  private invalidateModel(): void {
    this.modelRevision++;
    this.modelReady = false;
    this.currentModelName = "";
    this.clearExpressionResetTimer();
    this.activeExpressions.clear();
    this.initialActiveExpressions.clear();
    this.cachedExpressions = [];
    this.cachedHotkeys = [];
    this.cachedParameterBounds.clear();
    this.activeGesture = null;
  }

  private requireModel(revision: number): void {
    if (!this.modelReady || revision !== this.modelRevision) {
      throw new Error("Live2D 模型已變更或尚未就緒");
    }
  }

  private handleMessage(raw: unknown): void {
    const text = typeof raw === "string" ? raw : String(raw ?? "");
    if (!text.trim()) return;
    let payload: {
      requestID?: unknown;
      messageType?: unknown;
      data?: Record<string, unknown>;
    };
    try {
      payload = JSON.parse(text) as typeof payload;
    } catch {
      return;
    }
    if (payload.messageType === "ModelLoadedEvent") {
      this.invalidateModel();
      if (payload.data?.modelLoaded === true) {
        this.currentModelName = typeof payload.data.modelName === "string" ? payload.data.modelName.trim() : "";
        this.log("偵測到切換 Live2D 模型，重新同步表情與動作…");
        void this.refreshCapabilities();
      }
      return;
    }

    const reqId = typeof payload.requestID === "string" ? payload.requestID : "";
    const pending = this.pending.get(reqId);
    if (!pending) return;
    this.pending.delete(reqId);
    clearTimeout(pending.timer);

    if (payload.messageType === "APIError") {
      const msg =
        typeof payload.data?.message === "string"
          ? payload.data.message
          : "VTube Studio API 錯誤";
      pending.reject(new Error(msg));
      return;
    }
    pending.resolve(payload.data ?? {});
  }

  private rejectAllPending(reason: string): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private sendRequest(
    messageType: string,
    data?: Record<string, unknown>,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const ws = this.socket;
    if (!ws || ws.readyState !== WS_OPEN) {
      return Promise.reject(new Error("尚未連線到 VTube Studio"));
    }
    this.reqCounter += 1;
    const requestID = `dafeiyu_${this.reqCounter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestID);
        reject(new Error(`VTube Studio 回應逾時（${messageType}）`));
      }, timeoutMs);
      this.pending.set(requestID, { resolve, reject, timer });
      ws.send(
        JSON.stringify({
          apiName: API_NAME,
          apiVersion: API_VERSION,
          requestID,
          messageType,
          ...(data ? { data } : {}),
        }),
      );
    });
  }

  private async readSavedToken(): Promise<string | null> {
    try {
      const raw = (await readFile(this.options.config.tokenPath, "utf8")).trim();
      return raw || null;
    } catch {
      return null;
    }
  }

  private async saveToken(token: string): Promise<void> {
    await mkdir(path.dirname(this.options.config.tokenPath), { recursive: true });
    await writeFile(this.options.config.tokenPath, token, "utf8");
  }

  private async authenticate(): Promise<void> {
    let token = await this.readSavedToken();
    if (token) {
      const authRes = await this.sendRequest("AuthenticationRequest", {
        pluginName: PLUGIN_NAME,
        pluginDeveloper: PLUGIN_DEVELOPER,
        authenticationToken: token,
      });
      if (authRes.authenticated === true) {
        this.onAuthenticated();
        return;
      }
      token = null;
    }

    this.log("正在向 VTube Studio 請求外掛授權，請在 VTube Studio 視窗中點選「允許」…");
    const tokenRes = await this.sendRequest(
      "AuthenticationTokenRequest",
      {
        pluginName: PLUGIN_NAME,
        pluginDeveloper: PLUGIN_DEVELOPER,
      },
      60000,
    );
    const newToken =
      typeof tokenRes.authenticationToken === "string" ? tokenRes.authenticationToken.trim() : "";
    if (!newToken) {
      throw new Error("未取得 VTube Studio 授權權杖（可能被拒絕或逾時）");
    }
    await this.saveToken(newToken);

    const authRes = await this.sendRequest("AuthenticationRequest", {
      pluginName: PLUGIN_NAME,
      pluginDeveloper: PLUGIN_DEVELOPER,
      authenticationToken: newToken,
    });
    if (authRes.authenticated !== true) {
      throw new Error("VTube Studio 權杖驗證未通過");
    }
    this.onAuthenticated();
  }

  private onAuthenticated(): void {
    this.authenticated = true;
    this.log("已連線並完成 VTube Studio 認證");
    const revision = this.modelRevision;
    if (this.options.config.idleMotion) {
      this.startIdleLoop();
    }
    void this.sendRequest("EventSubscriptionRequest", {
      eventName: "ModelLoadedEvent",
      subscribe: true,
    }).catch(() => undefined);
    void this.refreshCapabilities().then(() => {
      // 若前一次異常中斷遺留白名單表情，連線完成時先歸位預設（不動非白名單配件與初始開啟服裝）
      if (revision === this.modelRevision && Object.keys(this.options.config.expressions).length > 0) {
        void this.resetExpressions();
      }
    });
  }

  private clearExpressionResetTimer(): void {
    if (this.expressionResetTimer) {
      clearTimeout(this.expressionResetTimer);
      this.expressionResetTimer = null;
    }
  }

  private scheduleExpressionAutoReset(): void {
    this.clearExpressionResetTimer();
    const delayMs = this.options.config.expressionAutoResetMs ?? DEFAULT_EXPRESSION_AUTO_RESET_MS;
    if (delayMs <= 0) return;
    this.expressionResetTimer = setTimeout(() => {
      this.expressionResetTimer = null;
      void this.resetExpressions().then((count) => {
        if (count > 0) this.log("Live2D 表情已自動恢復預設");
      });
    }, delayMs);
    this.expressionResetTimer.unref?.();
  }

  /** 設定目前對話活動狀態（idle / thinking / speaking），驅動虛擬鏡頭姿態與視線變化。 */
  setActivityState(state: VtsActivityState): void {
    if (this.activityState !== state && state === "thinking") {
      this.thinkingSide = Math.random() < 0.5 ? 1 : -1;
    }
    this.activityState = state;
  }

  /** 行為與模型分開解析。只允許已知行為及對應模型的表情／動畫。 */
  async perform(name: string, library: ActionLibrary, extra?: string): Promise<boolean> {
    if (!this.authenticated || !this.modelReady) return false;
    const key = actionKey(name);
    if (key === "reset" || key === "重設") return this.applyDirective("reset");
    const action = library.actions.get(key);
    if (!action || this.isExcludedAction(key)) return false;
    const secondary = extra && !this.isExcludedAction(extra) ? library.actions.get(extra) : undefined;
    if (this.options.config.idleMotion) {
      this.activeGesture = { action: overlayBehavior(action, secondary), name: action.gesture,
        startedAt: Date.now(), side: Math.random() < 0.5 ? 1 : -1 };
    }
    const map = library.vts.get(this.currentModelName);
    const revision = this.modelRevision;
    const keys = extra && secondary ? [extra, key] : [key];
    const labels = keys.filter(k => !this.isExcludedAction(map?.get(k) ?? k))
      .map(k => ({ key: k, normalized: normalizeLabel(map?.get(k) ?? k) }));
    const auto = this.options.config.autoDiscover !== false;
    const whitelist = this.options.config.expressions;
    const allowed = Object.keys(whitelist).filter(k => !this.isExcludedAction(k) && !this.isExcludedAction(whitelist[k]!));
    const matches = labels.map(({ key, normalized }) => {
      // 舊設定可能使用 happy、shy 等別名。明確指定的模型映射優先於通用別名。
      const configured = allowed.find(k => normalizeLabel(k) === normalized)
        ?? (!map?.has(key) ? allowed.find(k => actionKey(k) === key) : undefined);
      if (configured) return configured;
      if (auto) return this.cachedExpressions.find(e =>
        !this.initialActiveExpressions.has(e.file) && !this.isExcludedAction(e.file) && !this.isExcludedAction(e.name)
        && [e.name, e.file].some(label => normalizeLabel(label) === normalized))?.file;
    });
    const expression = matches.find(Boolean);
    const hotkey = auto && this.cachedHotkeys.find(h => h.type === "TriggerAnimation" &&
      !this.isExcludedAction(h.file) && labels.some(({ normalized }) => normalized === normalizeLabel(h.name)));
    try {
      if (expression) await this.replaceExpression(expression);
      if (hotkey && revision === this.modelRevision) await this.triggerHotkey(hotkey.id);
    } catch { /* 原生資源不可用時仍保留通用姿態 */ }
    return revision === this.modelRevision;
  }

  /** 觸發內建真人肢體動作（點頭、搖頭、歪頭、湊近、嚇一跳、害羞）。 */
  triggerGesture(name: string): boolean {
    const resolved = resolveBuiltinGesture(name);
    if (!resolved) return false;
    this.activeGesture = {
      name: resolved,
      startedAt: Date.now(),
      side: Math.random() < 0.5 ? 1 : -1,
    };
    return true;
  }

  private startIdleLoop(): void {
    this.stopIdleLoop();
    this.lastMotionTickAt = Date.now();
    this.idleTimer = setInterval(() => {
      if (!this.authenticated) return;
      const now = Date.now();
      const dt = Math.min(0.1, Math.max(0.01, (now - this.lastMotionTickAt) / 1000));
      this.lastMotionTickAt = now;
      this.motionElapsedSec += dt;
      const t = this.motionElapsedSec;

      // 1) 更新 PCM 嘴型（整合在同一個 30 FPS 影格，避免與待機封包互相覆寫）
      let mouthVal = this.currentMouthOpen;
      if (this.activeLipSync) {
        const elapsedMs = now - this.activeLipSync.startedAt;
        const startByte = Math.floor((elapsedMs / 1000) * PCM_BYTES_PER_SECOND) & ~3;
        if (startByte >= this.activeLipSync.pcm.length) {
          this.activeLipSync = null;
          mouthVal = 0;
          this.currentMouthOpen = 0;
        } else {
          const bytesPerWindow = Math.floor((PCM_BYTES_PER_SECOND * MOTION_TICK_MS) / 1000);
          const slice = this.activeLipSync.pcm.subarray(
            startByte,
            Math.min(this.activeLipSync.pcm.length, startByte + bytesPerWindow),
          );
          const targetMouth = this.activeLipSync.vocals
            ? mouthFromLevel(this.activeLipSync.vocals[Math.floor(elapsedMs / VOCAL_FRAME_MS)] ?? 0, this.options.config.lipSyncGain)
            : computeMouthOpenFromPcm(slice, this.options.config.lipSyncGain);
          this.activeLipSync.smoothed = this.activeLipSync.smoothed * 0.35 + targetMouth * 0.65;
          mouthVal =
            this.activeLipSync.smoothed < 0.02
              ? 0
              : Math.round(this.activeLipSync.smoothed * 1000) / 1000;
          this.currentMouthOpen = mouthVal;
        }
      }

      // 2) 不規則自然眨眼（20% 機率可愛雙眨眼）
      // 注意：VTS InputParameterListRequest 的 EyeOpenLeft/Right defaultValue 常為 0（未追蹤歸零值），
      // 正常張眼應取 1（並對齊實際上限），眨眼才降到 0，否則會全程閉眼變成瞇瞇眼。
      let eyeOpenLeft = this.clampToParam("EyeOpenLeft", 1, 0, 1);
      let eyeOpenRight = this.clampToParam("EyeOpenRight", 1, 0, 1);
      if (this.pendingSecondBlinkAt > 0 && now >= this.pendingSecondBlinkAt) {
        this.blinkUntil = now + 135;
        this.pendingSecondBlinkAt = 0;
      } else if (now >= this.nextBlinkAt) {
        this.blinkUntil = now + 155;
        if (Math.random() < 0.2) {
          this.pendingSecondBlinkAt = now + 260;
        }
        this.nextBlinkAt = now + 2400 + Math.floor(Math.random() * 3400);
      }
      if (now < this.blinkUntil) {
        eyeOpenLeft = this.clampToParam("EyeOpenLeft", 0, 0, 1);
        eyeOpenRight = this.clampToParam("EyeOpenRight", 0, 0, 1);
      }

      // 3) 隨機自然目標點漂移（擺脫機械正弦波）
      if (now >= this.nextDriftAt) {
        this.nextDriftAt = now + 2200 + Math.floor(Math.random() * 2600);
        this.driftTarget = {
          angleX: (Math.random() * 2 - 1) * 13,
          angleY: (Math.random() * 2 - 1) * 7.5,
          angleZ: (Math.random() * 2 - 1) * 10,
          posX: (Math.random() * 2 - 1) * 1.4,
          posY: (Math.random() * 2 - 1) * 0.7,
        };
      }
      if (now >= this.nextGazeAt) {
        this.nextGazeAt = now + 1500 + Math.floor(Math.random() * 2400);
        // 65% 時間自然看向前方附近，35% 偶爾瞄向一側
        const lookCenter = Math.random() < 0.65;
        this.gazeTarget = {
          x: lookCenter ? (Math.random() * 2 - 1) * 0.18 : (Math.random() * 2 - 1) * 0.62,
          y: lookCenter ? (Math.random() * 2 - 1) * 0.12 : (Math.random() * 2 - 1) * 0.36,
        };
      }

      const event = this.activeGesture;
      const elapsed = event ? (now - event.startedAt) / 1000 : 0;
      const offset = event?.name ? computeGesturePose(event.name, elapsed, event.side) : null;
      if (!offset && elapsed >= (event?.action?.duration ?? 0)) this.activeGesture = null;
      const isSpeaking = this.activityState === "speaking" || this.activeLipSync !== null;
      const pose = mixPose({
        time: t, state: isSpeaking ? "speaking" : this.activityState, mouth: mouthVal, blink: eyeOpenLeft,
        side: event?.side ?? this.thinkingSide, drift: this.driftTarget, gaze: this.gazeTarget,
        offset, action: event?.action, elapsed, singing: !!this.activeLipSync?.vocals,
      });
      const targetAngleX = pose.headYaw * 30, targetAngleY = pose.headPitch * 30, targetAngleZ = pose.headRoll * 30;
      const targetPosX = pose.bodyYaw * 6, targetPosY = pose.bodyPitch * 6, targetPosZ = pose.bodyRoll * 6;
      const targetEyeX = pose.gazeX, targetEyeY = pose.gazeY;
      const targetBrows = this.getParamMidpoint("Brows", 0.5) + (pose.browLeft + pose.browRight) / 4;
      eyeOpenLeft = this.clampToParam("EyeOpenLeft", pose.eyeOpenLeft, 0, 1);
      eyeOpenRight = this.clampToParam("EyeOpenRight", pose.eyeOpenRight, 0, 1);

      // 6) 指數平滑阻尼，所有狀態與動作切換像真人一樣自然柔順（上下限優先對齊 VTS 動態回報的實際範圍）
      const bodyAlpha = 1 - Math.exp(-(this.activeGesture ? 11 : isSpeaking ? 7.5 : 3.2) * dt);
      const eyeAlpha = 1 - Math.exp(-12 * dt);
      const p = this.smoothedPose;
      p.angleX += (this.clampToParam("FaceAngleX", targetAngleX, -28, 28) - p.angleX) * bodyAlpha;
      p.angleY += (this.clampToParam("FaceAngleY", targetAngleY, -25, 25) - p.angleY) * bodyAlpha;
      p.angleZ += (this.clampToParam("FaceAngleZ", targetAngleZ, -26, 26) - p.angleZ) * bodyAlpha;
      p.posX += (this.clampToParam("FacePositionX", targetPosX, -6, 6) - p.posX) * bodyAlpha;
      p.posY += (this.clampToParam("FacePositionY", targetPosY, -6, 6) - p.posY) * bodyAlpha;
      p.posZ += (this.clampToParam("FacePositionZ", targetPosZ, -6, 6) - p.posZ) * bodyAlpha;
      p.eyeX += (this.clampToParam("EyeRightX", targetEyeX, -1, 1) - p.eyeX) * eyeAlpha;
      p.eyeY += (this.clampToParam("EyeRightY", targetEyeY, -1, 1) - p.eyeY) * eyeAlpha;
      p.brows += (this.clampToParam("Brows", targetBrows, 0, 1) - p.brows) * bodyAlpha;

      const r2 = (v: number): number => Math.round(v * 100) / 100;
      const mouthClamped = this.clampToParam("MouthOpen", mouthVal, 0, 1);
      const voiceClamped = this.clampToParam("VoiceVolume", mouthVal, 0, 1);
      const smile = Math.round(this.clampToParam("MouthSmile", 0.5 + pose.smile * 0.5, 0, 1) * 1000) / 1000;

      void this.injectParameters([
        { id: "FaceAngleX", value: r2(p.angleX) },
        { id: "FaceAngleY", value: r2(p.angleY) },
        { id: "FaceAngleZ", value: r2(p.angleZ) },
        { id: "FacePositionX", value: r2(p.posX) },
        { id: "FacePositionY", value: r2(p.posY) },
        { id: "FacePositionZ", value: r2(p.posZ) },
        { id: "EyeRightX", value: r2(p.eyeX) },
        { id: "EyeRightY", value: r2(p.eyeY) },
        { id: "EyeOpenLeft", value: r2(eyeOpenLeft) },
        { id: "EyeOpenRight", value: r2(eyeOpenRight) },
        { id: "Brows", value: r2(p.brows) },
        { id: "MouthOpen", value: mouthClamped },
        { id: "VoiceVolume", value: voiceClamped },
        { id: "MouthSmile", value: smile },
      ]);
    }, MOTION_TICK_MS);
    this.idleTimer.unref?.();
  }

  private stopIdleLoop(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private clampToParam(
    id: string,
    value: number,
    fallbackMin: number,
    fallbackMax: number,
  ): number {
    const bounds = this.cachedParameterBounds.get(id);
    if (bounds) {
      const low = Math.max(bounds.min, Math.min(bounds.max, fallbackMin));
      const high = Math.min(bounds.max, Math.max(bounds.min, fallbackMax));
      // 若 VTS 回報的實際範圍比預設更窄，遵守 VTS 真實範圍；若範圍不同（例如自訂範圍），以 VTS 上下限為最終硬界
      const effectiveMin = bounds.min > fallbackMin ? bounds.min : low;
      const effectiveMax = bounds.max < fallbackMax ? bounds.max : high;
      return Math.max(effectiveMin, Math.min(effectiveMax, value));
    }
    return Math.max(fallbackMin, Math.min(fallbackMax, value));
  }

  private getParamMidpoint(id: string, fallback: number): number {
    const bounds = this.cachedParameterBounds.get(id);
    return bounds ? (bounds.min + bounds.max) / 2 : fallback;
  }

  private injectParameters(values: Array<{ id: string; value: number }>): Promise<void> {
    if (!this.authenticated || !this.modelReady) return Promise.resolve();
    const filtered =
      this.cachedParameterBounds.size > 0
        ? values.filter((v) => this.cachedParameterBounds.has(v.id))
        : values;
    if (filtered.length === 0) return Promise.resolve();
    return this.sendRequest("InjectParameterDataRequest", {
      faceFound: true,
      mode: "set",
      parameterValues: filtered,
    })
      .then(() => undefined)
      .catch(() => undefined);
  }

  private injectMouthOpen(value: number): void {
    const clamped = this.clampToParam("MouthOpen", value, 0, 1);
    const voiceClamped = this.clampToParam("VoiceVolume", value, 0, 1);
    this.currentMouthOpen = clamped;
    // 搭配自然微笑弧度，避免 VTS 預設 MouthSmile=0 把嘴型壓窄
    const smile =
      Math.round(this.clampToParam("MouthSmile", 0.65 + clamped * 0.2, 0, 1) * 1000) / 1000;
    void this.injectParameters([
      { id: "MouthOpen", value: clamped },
      { id: "VoiceVolume", value: voiceClamped },
      { id: "MouthSmile", value: smile },
    ]);
  }

  private stopLipSyncLocalOnly(): void {
    if (this.lipSyncTimer) {
      clearInterval(this.lipSyncTimer);
      this.lipSyncTimer = null;
    }
    this.activeLipSync = null;
    this.currentMouthOpen = 0;
  }

  /** 依正在播放的 48kHz stereo PCM 即時驅動 Live2D 嘴型。 */
  startLipSyncForPcm(pcm48kStereo: Buffer, vocals?: Float32Array): void {
    this.stopLipSyncLocalOnly();
    if (!this.authenticated || pcm48kStereo.length === 0) return;

    // 若 30 FPS 動態主迴圈正在執行，直接交由主迴圈於同一幀整合送出（零封包衝突）
    if (this.idleTimer) {
      this.activeLipSync = { vocals, pcm: pcm48kStereo, startedAt: Date.now(), smoothed: 0 };
      return;
    }

    const startedAt = Date.now();
    const bytesPerWindow = Math.floor((PCM_BYTES_PER_SECOND * LIPSYNC_TICK_MS) / 1000);
    let smoothed = 0;

    const tick = (): void => {
      if (!this.authenticated) {
        this.stopLipSyncLocalOnly();
        return;
      }
      const elapsedMs = Date.now() - startedAt;
      const startByte = Math.floor((elapsedMs / 1000) * PCM_BYTES_PER_SECOND) & ~3;
      if (startByte >= pcm48kStereo.length) {
        this.stopLipSync();
        return;
      }
      const slice = pcm48kStereo.subarray(
        startByte,
        Math.min(pcm48kStereo.length, startByte + bytesPerWindow),
      );
      const target = vocals
        ? mouthFromLevel(vocals[Math.floor(elapsedMs / VOCAL_FRAME_MS)] ?? 0, this.options.config.lipSyncGain)
        : computeMouthOpenFromPcm(slice, this.options.config.lipSyncGain);
      // 平滑開合避免畫面抖動
      smoothed = smoothed * 0.35 + target * 0.65;
      this.injectMouthOpen(smoothed < 0.02 ? 0 : Math.round(smoothed * 1000) / 1000);
    };

    tick();
    this.lipSyncTimer = setInterval(tick, LIPSYNC_TICK_MS);
  }

  /** 停止嘴型驅動並強制將嘴型歸零閉合（用於播放結束、/stop 或插話中止）。 */
  stopLipSync(): void {
    this.stopLipSyncLocalOnly();
    if (this.authenticated) {
      this.injectMouthOpen(0);
    }
  }

  /** 測試嘴型動畫（約 2.2 秒連續張合，方便切換視窗觀察 VTS 連動效果）。 */
  async pulseMouthTest(): Promise<boolean> {
    if (!this.authenticated) return false;
    this.stopLipSyncLocalOnly();
    const steps = [0.85, 0.2, 1.0, 0.15, 0.9, 0.25, 0.95, 0.2, 0.7, 0];
    for (const v of steps) {
      if (!this.authenticated) return false;
      this.injectMouthOpen(v);
      await new Promise((r) => setTimeout(r, 220));
    }
    return true;
  }

  /** 查詢目前 VTube Studio 模型支援的所有表情檔清單。 */
  async listExpressions(): Promise<VtsExpressionInfo[]> {
    if (!this.authenticated) return [];
    const data = await this.sendRequest("ExpressionStateRequest", { details: false });
    const raw = data.expressions;
    if (!Array.isArray(raw)) return [];
    const list: VtsExpressionInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const file = typeof obj.file === "string" ? obj.file : "";
      if (!file) continue;
      list.push({
        name: typeof obj.name === "string" && obj.name ? obj.name : file,
        file,
        active: obj.active === true,
      });
    }
    return list;
  }

  /** 查詢目前 VTube Studio 模型支援的所有快捷鍵動作清單。 */
  async listHotkeys(): Promise<VtsHotkeyInfo[]> {
    if (!this.authenticated) return [];
    const data = await this.sendRequest("HotkeysInCurrentModelRequest", {});
    const raw = data.availableHotkeys;
    if (!Array.isArray(raw)) return [];
    const list: VtsHotkeyInfo[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.hotkeyID === "string" ? obj.hotkeyID.trim() : "";
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!id || !name) continue;
      list.push({
        id,
        name,
        type: typeof obj.type === "string" ? obj.type : "",
        file: typeof obj.file === "string" ? obj.file : "",
      });
    }
    return list;
  }

  private isExcludedAction(nameOrFile: string): boolean {
    const excludes = this.options.config.excludeActions ?? [];
    if (excludes.length === 0) return false;
    const normTarget = normalizeLabel(nameOrFile);
    return excludes.some((kw) => {
      const normKw = normalizeLabel(kw);
      return normKw.length > 0 && normTarget.includes(normKw);
    });
  }

  /** 查詢目前 VTube Studio 可用的全部輸入追蹤參數（含實際 min / max / defaultValue）。 */
  async listInputParameters(): Promise<VtsParameterInfo[]> {
    if (!this.authenticated) return [];
    const data = await this.sendRequest("InputParameterListRequest", {});
    const rawLists = [data.defaultParameters, data.customParameters];
    const list: VtsParameterInfo[] = [];
    const seen = new Set<string>();
    for (const raw of rawLists) {
      if (!Array.isArray(raw)) continue;
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === "string" ? obj.name.trim() : "";
        const min = typeof obj.min === "number" ? obj.min : Number.NaN;
        const max = typeof obj.max === "number" ? obj.max : Number.NaN;
        const defaultValue = typeof obj.defaultValue === "number" ? obj.defaultValue : 0;
        const value = typeof obj.value === "number" ? obj.value : defaultValue;
        if (!name || seen.has(name) || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
          continue;
        }
        seen.add(name);
        list.push({
          name,
          min,
          max,
          defaultValue: Number.isFinite(defaultValue) ? Math.max(min, Math.min(max, defaultValue)) : 0,
          value: Number.isFinite(value) ? value : 0,
        });
      }
    }
    return list;
  }

  /** 連線後或切換模型時同步目前模型的名稱、表情、動作快捷鍵與追蹤參數上下限，供系統提示詞與動作控制動態使用。 */
  async refreshCapabilities(): Promise<{
    expressions: VtsExpressionInfo[];
    hotkeys: VtsHotkeyInfo[];
    parameters: VtsParameterInfo[];
  }> {
    if (!this.authenticated) return { expressions: [], hotkeys: [], parameters: [] };
    const revision = this.modelRevision;
    const [modelData, expressions, hotkeys, parameters] = await Promise.all([
      this.sendRequest("CurrentModelRequest", {}).catch(() => ({})),
      this.listExpressions().catch(() => []),
      this.listHotkeys().catch(() => []),
      this.listInputParameters().catch(() => []),
    ]);
    const modelName =
      typeof (modelData as Record<string, unknown>).modelName === "string"
        ? String((modelData as Record<string, unknown>).modelName).trim()
        : "";
    if (revision !== this.modelRevision || !this.authenticated) return { expressions: [], hotkeys: [], parameters: [] };
    if ((modelData as Record<string, unknown>).modelLoaded === false) {
      this.invalidateModel();
      return { expressions: [], hotkeys: [], parameters: [] };
    }
    if (modelName) this.currentModelName = modelName;

    this.cachedExpressions = expressions;
    this.cachedHotkeys = hotkeys;
    this.cachedParameterBounds.clear();
    for (const param of parameters) {
      this.cachedParameterBounds.set(param.name, {
        min: param.min,
        max: param.max,
        defaultValue: param.defaultValue,
      });
    }
    if (this.cachedParameterBounds.has("Brows")) {
      this.smoothedPose.brows = this.getParamMidpoint("Brows", 0.5);
    }

    // 記下模型原本預設開啟的非白名單配件（如衣服／裝飾），避免重設表情或自動探索誤關服裝
    this.initialActiveExpressions.clear();
    const whitelistNorms = new Set(
      Object.values(this.options.config.expressions).map((v) => normalizeLabel(v)),
    );
    for (const expr of expressions) {
      if (
        expr.active &&
        !this.activeExpressions.has(expr.file) &&
        !whitelistNorms.has(normalizeLabel(expr.file)) &&
        !whitelistNorms.has(normalizeLabel(expr.name))
      ) {
        this.initialActiveExpressions.add(expr.file);
      }
    }

    if (!this.modelReady) {
      this.modelReady = true;
      this.injectMouthOpen(this.currentMouthOpen);
    }
    this.log(`模型同步完成，表情 ${expressions.length} 個，快捷鍵 ${hotkeys.length} 個，追蹤參數 ${parameters.length} 個`);
    return { expressions, hotkeys, parameters };
  }

  /** 整理目前應暴露給系統提示詞的表情、模型動畫與內建肢體動作清單。 */
  private collectPromptCapabilities(): {
    exprNames: string[];
    hotkeyNames: string[];
    gestureNames: string[];
  } {
    const whitelist = this.options.config.expressions;
    const whitelistEntries = Object.entries(whitelist);
    const autoDiscover = this.options.config.autoDiscover ?? true;
    const exprNames: string[] = [];
    const hotkeyNames: string[] = [];

    const seenExprNames = new Set<string>();
    const coveredExprFiles = new Set<string>();

    // 1) 先納入設定好的別名（例如「尷尬=＞＜.exp3.json」會優先以較自然名稱顯示）
    for (const [alias, file] of whitelistEntries) {
      if (this.isExcludedAction(alias) || this.isExcludedAction(file)) continue;
      const key = normalizeLabel(alias);
      if (!key || seenExprNames.has(key)) continue;
      seenExprNames.add(key);
      coveredExprFiles.add(normalizeLabel(file));
      exprNames.push(alias);
    }

    // 2) 全自動探索模式：補上目前模型其餘表情與所有非重複動作／操控快捷鍵
    if (autoDiscover || whitelistEntries.length === 0) {
      for (const expr of this.cachedExpressions) {
        if (this.initialActiveExpressions.has(expr.file)) continue;
        if (this.isExcludedAction(expr.name) || this.isExcludedAction(expr.file)) continue;
        const fileNorm = normalizeLabel(expr.file);
        if (coveredExprFiles.has(fileNorm)) continue;
        const display = toTraditionalTaiwan(stripExpExtension(expr.name || expr.file)).trim();
        const key = normalizeLabel(display);
        if (!display || seenExprNames.has(key)) continue;
        seenExprNames.add(key);
        coveredExprFiles.add(fileNorm);
        exprNames.push(display);
        if (exprNames.length >= MAX_PROMPT_EXPRESSIONS) break;
      }

      const seenHotkey = new Set<string>();
      for (const hk of this.cachedHotkeys) {
        if (hk.type === "RemoveAllExpressions") continue;
        if (this.isExcludedAction(hk.name) || this.isExcludedAction(hk.file)) continue;
        // 避免與上方表情清單重複的 ToggleExpression 快捷鍵
        if (
          hk.type === "ToggleExpression" &&
          (coveredExprFiles.has(normalizeLabel(hk.file)) || seenExprNames.has(normalizeLabel(hk.name)))
        ) {
          continue;
        }
        const display = toTraditionalTaiwan(hk.name).trim();
        const key = normalizeLabel(display);
        if (!display || seenHotkey.has(key)) continue;
        seenHotkey.add(key);
        hotkeyNames.push(display);
        if (hotkeyNames.length >= MAX_PROMPT_HOTKEYS) break;
      }
    }

    const gestureNames: string[] = this.options.config.idleMotion ? [...BUILTIN_VTS_GESTURES] : [];
    return { exprNames, hotkeyNames, gestureNames };
  }

  /** 觸發目前模型的快捷鍵動作（可傳入 hotkeyID、原名或繁體正規化名稱）。 */
  async triggerHotkey(nameOrId: string): Promise<{ id: string; name: string }> {
    if (!this.authenticated) {
      throw new Error("尚未連線到 VTube Studio");
    }
    const trimmed = nameOrId.trim();
    const revision = this.modelRevision;
    this.requireModel(revision);
    const hotkeys =
      this.cachedHotkeys.length > 0 ? this.cachedHotkeys : await this.listHotkeys().catch(() => []);
    this.requireModel(revision);
    const lower = trimmed.toLowerCase();
    const norm = normalizeLabel(trimmed);
    const matched = hotkeys.find(
      (h) => h.id === trimmed || h.name.toLowerCase() === lower || normalizeLabel(h.name) === norm,
    );
    if (!matched) {
      throw new Error(`找不到 Live2D 動作快捷鍵：${trimmed}`);
    }
    await this.sendRequest("HotkeyTriggerRequest", { hotkeyID: matched.id });
    this.requireModel(revision);
    return { id: matched.id, name: matched.name };
  }

  /**
   * 產生要動態注入 system prompt 的 Live2D 表情／動作說明（未連線或無可用項目時回傳 undefined）。
   * includeState 為 false 時不含會變動的「目前表情」行（改由 getPromptStateSection 提供）。
   */
  getPromptCapabilitySection(opts: { includeState?: boolean } = {}): string | undefined {
    if (!this.authenticated) return undefined;
    const { exprNames, hotkeyNames, gestureNames } = this.collectPromptCapabilities();
    if (exprNames.length === 0 && hotkeyNames.length === 0 && gestureNames.length === 0) {
      return undefined;
    }

    // 依目前模型實際讀到的項目動態組成示範範例，不寫死任何特定模型名稱
    const examples: string[] = [];
    if (exprNames[0] && gestureNames[0]) {
      examples.push(`\`[live2d:${exprNames[0]},${gestureNames[0]}] 嘿嘿\``);
    } else if (exprNames[0]) {
      examples.push(`\`[live2d:${exprNames[0]}] 嘿嘿\``);
    }
    if (hotkeyNames[0] && gestureNames[0]) {
      examples.push(`\`[live2d:${hotkeyNames[0]},${gestureNames[0]}] 看這邊\``);
    } else if (hotkeyNames[0]) {
      examples.push(`\`[live2d:${hotkeyNames[0]}] 看這邊\``);
    } else if (examples.length === 0 && gestureNames[0]) {
      examples.push(`\`[live2d:${gestureNames[0]}] 知道了\``);
    }
    const exampleText = examples.length > 0 ? `（例如 ${examples.join(" 或 ")}）` : "";

    const lines = [
      "## Live2D 表情、動作與模型操控（選用）",
      "你目前正以 Live2D 形象顯示給對方看，可直接操控以下表情、肢體動作與模型動畫。",
      `- 想配合語氣切換表情或做動作時，在回覆最開頭加上 \`[live2d:項目]\` 標籤，可用逗號同時組合${exampleText}，或 \`[live2d:reset]\` 恢復預設；平淡對話可不加。`,
      "- 若對方直接問你「有什麼動作／表情」或叫你示範，請用大肥魚口吻大方介紹幾項有趣的能力，並順手用標籤當場示範一個（不要在正文唸出方括號語法，也絕不用括號寫動作）。",
      "- 只能從以下清單挑選精確名稱：",
    ];
    if (exprNames.length > 0) lines.push(`- 可用表情與道具：${exprNames.join("、")}、reset（恢復預設）`);
    if (gestureNames.length > 0) lines.push(`- 可用肢體動作：${gestureNames.join("、")}`);
    if (hotkeyNames.length > 0) lines.push(`- 可用模型動畫與操控：${hotkeyNames.join("、")}`);
    if (exprNames.length > 0 && opts.includeState !== false) {
      lines.push(this.buildActiveExpressionLine());
    }
    return lines.join("\n");
  }

  /**
   * 目前表情狀態段落（每次切換表情都會變）：供放進「本輪脈絡」而非 system prompt，避免破壞端點的前綴快取。
   * 未連線或沒有可用表情時回傳 undefined。
   */
  getPromptStateSection(library?: ActionLibrary): string | undefined {
    if (!this.authenticated) return undefined;
    if (this.collectPromptCapabilities().exprNames.length === 0) return undefined;
    return ["## Live2D 目前狀態", this.buildActiveExpressionLine(library)].join("\n");
  }

  private buildActiveExpressionLine(library?: ActionLibrary): string {
    const activeLabels: string[] = [];
    const seenActive = new Set<string>();
    for (const activeFile of this.activeExpressions) {
      const normFile = normalizeLabel(activeFile);
      const aliasEntry = Object.entries(this.options.config.expressions).find(
        ([, val]) => val.toLowerCase() === activeFile.toLowerCase() || normalizeLabel(val) === normFile,
      );
      const cachedMatch = this.cachedExpressions.find(
        (e) => e.file.toLowerCase() === activeFile.toLowerCase() || normalizeLabel(e.file) === normFile,
      );
      let label =
        aliasEntry?.[0] ??
        toTraditionalTaiwan(stripExpExtension(cachedMatch?.name || activeFile)).trim();
      if (library) {
        const mapping = library.vts.get(this.currentModelName);
        const match = mapping && [...mapping].find(([, target]) =>
          [normalizeLabel(label), normFile].includes(normalizeLabel(target)));
        label = match?.[0] ?? actionKey(label);
        if (!library.actions.has(label)) continue;
      }
      const key = label.toLowerCase();
      if (label && !seenActive.has(key)) {
        seenActive.add(key);
        activeLabels.push(label);
      }
    }
    return `- 目前表情：${activeLabels.length > 0 ? activeLabels.join("、") : "預設"}`;
  }

  /** 執行由回覆內聯標籤解析出的多個指令（最多同時套用 1 個表情／重設＋1 個肢體動作＋1 個模型動畫）。 */
  async applyDirectives(directives: readonly string[]): Promise<boolean> {
    if (!this.authenticated || !this.modelReady || directives.length === 0) return false;
    const revision = this.modelRevision;
    let appliedAny = false;
    let expressionApplied = false;
    let gestureApplied = false;
    let hotkeyApplied = false;

    for (const raw of directives) {
      const target = raw.trim();
      if (!target) continue;
      if (!gestureApplied && this.options.config.idleMotion) {
        const builtin = resolveBuiltinGesture(target);
        if (builtin) {
          this.triggerGesture(builtin);
          this.log(`執行 Live2D 肢體動作：${builtin}`);
          gestureApplied = true;
          appliedAny = true;
          continue;
        }
      }
      if (!expressionApplied || !hotkeyApplied) {
        const kind = await this.applyDirectiveInternal(target);
        if (revision !== this.modelRevision) return false;
        if (kind === "expression" && !expressionApplied) {
          expressionApplied = true;
          appliedAny = true;
        } else if (kind === "hotkey" && !hotkeyApplied) {
          hotkeyApplied = true;
          appliedAny = true;
        }
      }
    }
    return appliedAny;
  }

  /** 執行由回覆內聯標籤 `[live2d:名稱]` 解析出的表情或動作指令（失敗靜默降級不影響對話）。 */
  async applyDirective(rawDirective: string): Promise<boolean> {
    return (await this.applyDirectiveInternal(rawDirective)) !== null;
  }

  private async applyDirectiveInternal(
    rawDirective: string,
  ): Promise<"expression" | "gesture" | "hotkey" | null> {
    const target = rawDirective.trim();
    if (!target || !this.authenticated || !this.modelReady) return null;
    const revision = this.modelRevision;
    const lower = target.toLowerCase();
    if (
      lower === "reset" ||
      target === "預設" ||
      target === "恢復預設" ||
      target === "重設" ||
      target === "正常"
    ) {
      await this.resetExpressions().catch(() => undefined);
      if (revision !== this.modelRevision) return null;
      this.activeGesture = null;
      this.log("Live2D 表情已恢復預設");
      return "expression";
    }

    if (this.options.config.idleMotion) {
      const builtin = resolveBuiltinGesture(target);
      if (builtin) {
        this.triggerGesture(builtin);
        this.log(`執行 Live2D 肢體動作：${builtin}`);
        return "gesture";
      }
    }

    if (this.isExcludedAction(target)) return null;

    const whitelist = this.options.config.expressions;
    const whitelistKeys = Object.keys(whitelist);
    const autoDiscover = this.options.config.autoDiscover ?? true;
    const norm = normalizeLabel(target);

    // 1) 優先比對設定的別名（例如 尷尬 -> ＞＜.exp3.json）
    if (whitelistKeys.length > 0) {
      const matchedKey = whitelistKeys.find(
        (k) => k.toLowerCase() === lower || normalizeLabel(k) === norm,
      );
      if (matchedKey) {
        try {
          await this.replaceExpression(matchedKey);
          this.log(`切換 Live2D 表情：${matchedKey}`);
          return "expression";
        } catch {
          return null;
        }
      }
      if (!autoDiscover) return null;
    }

    // 2) 自動比對目前模型掃描到的表情
    const exprs =
      this.cachedExpressions.length > 0
        ? this.cachedExpressions
        : await this.listExpressions().catch(() => []);
    if (revision !== this.modelRevision) return null;
    const matchedExpr = exprs.find(
      (e) =>
        !this.initialActiveExpressions.has(e.file) &&
        !this.isExcludedAction(e.name) &&
        !this.isExcludedAction(e.file) &&
        (e.name.toLowerCase() === lower ||
          e.file.toLowerCase() === lower ||
          stripExpExtension(e.file).toLowerCase() === lower ||
          normalizeLabel(e.name) === norm ||
          normalizeLabel(e.file) === norm),
    );
    if (matchedExpr) {
      try {
        await this.replaceExpression(matchedExpr.file);
        this.log(`切換 Live2D 表情：${target}（${matchedExpr.file}）`);
        return "expression";
      } catch {
        return null;
      }
    }

    // 3) 自動比對目前模型掃描到的動畫與操控快捷鍵
    const hotkeys =
      this.cachedHotkeys.length > 0 ? this.cachedHotkeys : await this.listHotkeys().catch(() => []);
    if (revision !== this.modelRevision) return null;
    const matchedHotkey = hotkeys.find(
      (h) =>
        h.type !== "RemoveAllExpressions" &&
        !this.isExcludedAction(h.name) &&
        !this.isExcludedAction(h.file) &&
        (h.id === target || h.name.toLowerCase() === lower || normalizeLabel(h.name) === norm),
    );
    if (matchedHotkey) {
      try {
        await this.triggerHotkey(matchedHotkey.id);
        this.log(`觸發 Live2D 模型動作：${matchedHotkey.name}`);
        return "hotkey";
      } catch {
        return null;
      }
    }
    return null;
  }

  /** 清除舊表情與套用目標必須屬於同一個模型。 */
  async replaceExpression(nameOrFile: string): Promise<void> {
    const revision = this.modelRevision;
    await this.resetExpressions();
    this.requireModel(revision);
    await this.setExpression(nameOrFile);
  }

  /** 切換表情（可傳入設定好的別名、模型表情名稱或 .exp3.json 檔名）。 */
  async setExpression(
    nameOrFile: string,
    active: boolean = true,
    fadeTime: number = 0.25,
  ): Promise<{ file: string; active: boolean }> {
    if (!this.authenticated) {
      throw new Error("尚未連線到 VTube Studio");
    }
    const trimmed = nameOrFile.trim();
    const revision = this.modelRevision;
    this.requireModel(revision);
    let mapped = this.options.config.expressions[trimmed] ?? trimmed;
    if (!mapped.toLowerCase().endsWith(".exp3.json")) {
      const expressions =
        this.cachedExpressions.length > 0
          ? this.cachedExpressions
          : await this.listExpressions().catch(() => []);
      const lower = mapped.toLowerCase();
      const norm = normalizeLabel(mapped);
      const matched = expressions.find(
        (e) =>
          e.name.toLowerCase() === lower ||
          e.file.toLowerCase() === `${lower}.exp3.json` ||
          normalizeLabel(e.name) === norm ||
          normalizeLabel(e.file) === norm,
      );
      mapped = matched ? matched.file : `${mapped}.exp3.json`;
    }
    this.requireModel(revision);
    await this.sendRequest("ExpressionActivationRequest", {
      expressionFile: mapped,
      fadeTime,
      active,
    });
    this.requireModel(revision);
    if (active) {
      this.activeExpressions.add(mapped);
      this.scheduleExpressionAutoReset();
    } else {
      this.activeExpressions.delete(mapped);
      if (this.activeExpressions.size === 0) this.clearExpressionResetTimer();
    }
    return { file: mapped, active };
  }

  /** 關閉全部已啟用的表情，回到預設臉部狀態（同時查詢 VTS 目前開啟中的表情，避免重啟殘留；有白名單時不誤關非白名單配件）。 */
  async resetExpressions(): Promise<number> {
    this.clearExpressionResetTimer();
    if (!this.authenticated || !this.modelReady) return 0;

    const revision = this.modelRevision;
    const toDisable = new Set<string>(this.activeExpressions);
    const current = await this.listExpressions().catch(() => []);
    if (revision !== this.modelRevision) return 0;
    const whitelistValues = Object.values(this.options.config.expressions);
    const whitelistNorms = new Set<string>(whitelistValues.map((v) => normalizeLabel(v)));
    const hasWhitelist = whitelistValues.length > 0;

    for (const expr of current) {
      if (!expr.active) continue;
      // 絕不誤關模型初始原本就開著的服裝／裝飾配件（除非是 Bot 主動開啟的）
      if (this.initialActiveExpressions.has(expr.file) && !this.activeExpressions.has(expr.file)) {
        continue;
      }
      if (
        !hasWhitelist ||
        whitelistNorms.has(normalizeLabel(expr.file)) ||
        whitelistNorms.has(normalizeLabel(expr.name))
      ) {
        toDisable.add(expr.file);
      }
    }

    let disabledCount = 0;
    for (const file of toDisable) {
      await this.sendRequest("ExpressionActivationRequest", {
        expressionFile: file,
        fadeTime: 0.2,
        active: false,
      }).catch(() => undefined);
      if (revision !== this.modelRevision) break;
      this.activeExpressions.delete(file);
      disabledCount += 1;
    }
    return disabledCount;
  }

  getStatus(): VtsStatus {
    return {
      enabled: this.options.config.enabled,
      connected: this.connected,
      authenticated: this.authenticated,
      wsUrl: this.options.config.wsUrl,
      mouthOpen: this.currentMouthOpen,
      activeExpressions: [...this.activeExpressions],
    };
  }

  /** 優雅關閉：先歸零嘴型並重設所有啟用中表情（最多等 1.2 秒），再斷開 WebSocket。 */
  async shutdown(): Promise<void> {
    this.stopIdleLoop();
    this.stopLipSync();
    if (this.authenticated) {
      await Promise.race([
        this.resetExpressions().catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1200);
          timer.unref?.();
        }),
      ]);
    }
    this.close();
  }

  close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    this.activityState = "idle";
    this.stopIdleLoop();
    this.stopLipSync();
    this.invalidateModel();
    this.rejectAllPending("VTS 轉接層已關閉");
    try {
      this.socket?.close();
    } catch {
      // 忽略
    }
    this.socket = null;
    this.connected = false;
    this.authenticated = false;
  }
}

/** 建立給模型主動呼叫的 Live2D 表情工具（僅在有設定表情對應表時註冊）。 */
export function createLive2dExpressionTool(
  vts: VtsAdapter,
  expressions: Readonly<Record<string, string>>,
): AgentTool | null {
  const names = Object.keys(expressions);
  if (names.length === 0) return null;
  return {
    name: "set_live2d_expression",
    definition: {
      type: "function",
      function: {
        name: "set_live2d_expression",
        description: `切換大肥魚的 Live2D 表情。可用表情：${names.join("、")}，或傳入 "reset" 恢復預設表情。只在語氣明顯符合時呼叫。`,
        parameters: {
          type: "object",
          properties: {
            expression: {
              type: "string",
              description: `表情名稱（${names.join(" / ")} / reset）`,
            },
          },
          required: ["expression"],
          additionalProperties: false,
        },
      },
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      const target = typeof args.expression === "string" ? args.expression.trim() : "";
      if (!target) return "未指定表情名稱。";
      if (!vts.getStatus().authenticated) {
        return "目前未連線到 VTube Studio，表情未變更（不影響正常對話）。";
      }
      try {
        if (target.toLowerCase() === "reset") {
          await vts.resetExpressions();
          return "已將 Live2D 表情恢復預設。";
        }
        if (!(target in expressions)) {
          return `沒有名為「${target}」的表情；可用表情：${names.join("、")}。`;
        }
        await vts.replaceExpression(target);
        return `已將 Live2D 表情切換為「${target}」。`;
      } catch {
        return "切換 Live2D 表情失敗（不影響正常對話）。";
      }
    },
  };
}
