import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { VtsConfig } from "./config.js";
import type { AgentTool } from "./tools.js";
import { PCM_BYTES_PER_SECOND } from "./voice.js";

const API_NAME = "VTubeStudioPublicAPI";
const API_VERSION = "1.0";
const PLUGIN_NAME = "DaFeiYu";
const PLUGIN_DEVELOPER = "DaFeiYu Bot";
const REQUEST_TIMEOUT_MS = 10000;
const LIPSYNC_TICK_MS = 50; // 20 FPS
const IDLE_TICK_MS = 100; // 10 FPS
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
  const rms = Math.sqrt(sumSq / sampleCount);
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
  private readonly activeExpressions = new Set<string>();
  private idlePhase = 0;
  private nextBlinkAt = Date.now() + 3000;
  private blinkUntil = 0;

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
    this.log(`已連線並完成 VTube Studio 認證（${this.options.config.wsUrl}）`);
    this.injectMouthOpen(0);
    if (this.options.config.idleMotion) {
      this.startIdleLoop();
    }
  }

  private startIdleLoop(): void {
    this.stopIdleLoop();
    this.idleTimer = setInterval(() => {
      if (!this.authenticated) return;
      const now = Date.now();
      this.idlePhase += 0.08;

      let eyeOpen = 1;
      if (now >= this.nextBlinkAt) {
        this.blinkUntil = now + 180;
        this.nextBlinkAt = now + 2600 + Math.floor(Math.random() * 3400);
      }
      if (now < this.blinkUntil) {
        eyeOpen = 0;
      }

      const angleX = Math.round(Math.sin(this.idlePhase * 0.6) * 4.5 * 100) / 100;
      const angleY = Math.round(Math.sin(this.idlePhase * 0.45) * 2.5 * 100) / 100;
      const angleZ = Math.round(Math.cos(this.idlePhase * 0.35) * 2.0 * 100) / 100;

      void this.injectParameters([
        { id: "FaceAngleX", value: angleX },
        { id: "FaceAngleY", value: angleY },
        { id: "FaceAngleZ", value: angleZ },
        { id: "EyeOpenLeft", value: eyeOpen },
        { id: "EyeOpenRight", value: eyeOpen },
      ]);
    }, IDLE_TICK_MS);
  }

  private stopIdleLoop(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private injectParameters(values: Array<{ id: string; value: number }>): Promise<void> {
    if (!this.authenticated) return Promise.resolve();
    return this.sendRequest("InjectParameterDataRequest", {
      faceFound: true,
      mode: "set",
      parameterValues: values,
    })
      .then(() => undefined)
      .catch(() => undefined);
  }

  private injectMouthOpen(value: number): void {
    const clamped = Math.max(0, Math.min(1, value));
    this.currentMouthOpen = clamped;
    // 搭配自然微笑弧度，避免 VTS 預設 MouthSmile=0 把嘴型壓窄
    const smile = Math.round((0.65 + clamped * 0.2) * 1000) / 1000;
    void this.injectParameters([
      { id: "MouthOpen", value: clamped },
      { id: "VoiceVolume", value: clamped },
      { id: "MouthSmile", value: smile },
    ]);
  }

  private stopLipSyncLocalOnly(): void {
    if (this.lipSyncTimer) {
      clearInterval(this.lipSyncTimer);
      this.lipSyncTimer = null;
    }
    this.currentMouthOpen = 0;
  }

  /** 依正在播放的 48kHz stereo PCM 即時驅動 Live2D 嘴型。 */
  startLipSyncForPcm(pcm48kStereo: Buffer): void {
    this.stopLipSyncLocalOnly();
    if (!this.authenticated || pcm48kStereo.length === 0) return;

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
      const target = computeMouthOpenFromPcm(slice, this.options.config.lipSyncGain);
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
    let mapped = this.options.config.expressions[trimmed] ?? trimmed;
    if (!mapped.toLowerCase().endsWith(".exp3.json")) {
      const expressions = await this.listExpressions().catch(() => []);
      const lower = mapped.toLowerCase();
      const matched = expressions.find(
        (e) =>
          e.name.toLowerCase() === lower ||
          e.file.toLowerCase() === `${lower}.exp3.json`,
      );
      mapped = matched ? matched.file : `${mapped}.exp3.json`;
    }
    await this.sendRequest("ExpressionActivationRequest", {
      expressionFile: mapped,
      fadeTime,
      active,
    });
    if (active) this.activeExpressions.add(mapped);
    else this.activeExpressions.delete(mapped);
    return { file: mapped, active };
  }

  /** 關閉全部已啟用的表情，回到預設臉部狀態。 */
  async resetExpressions(): Promise<number> {
    if (!this.authenticated) return 0;
    const files = [...this.activeExpressions];
    for (const file of files) {
      await this.sendRequest("ExpressionActivationRequest", {
        expressionFile: file,
        fadeTime: 0.2,
        active: false,
      }).catch(() => undefined);
      this.activeExpressions.delete(file);
    }
    return files.length;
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

  close(): void {
    this.closed = true;
    this.clearReconnectTimer();
    this.stopIdleLoop();
    this.stopLipSync();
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
        await vts.resetExpressions();
        await vts.setExpression(target, true);
        return `已將 Live2D 表情切換為「${target}」。`;
      } catch {
        return "切換 Live2D 表情失敗（不影響正常對話）。";
      }
    },
  };
}
