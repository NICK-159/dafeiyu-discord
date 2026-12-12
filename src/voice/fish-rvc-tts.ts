import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_ROOT, type FishLangRefConfig, type FishRvcTtsConfig } from "../config.js";
import {
  concatPcmSegmentsWithGap,
  segmentMultilingualTts,
  toSimplifiedChinese,
  type LanguagePitchMap,
  type MultilingualTtsSegment,
} from "./multilingual-tts.js";
import type { TtsProvider, TtsSynthesizeOptions } from "./tts.js";

const DEFAULT_STARTUP_TIMEOUT_MS = 120000;
const DEFAULT_SHUTDOWN_GRACE_MS = 1500;
const STDERR_RING_LIMIT = 12;

export interface WorkerReadyInfo {
  worker?: string;
  device?: string;
  loadSeconds?: number;
  warmupSeconds?: number;
  /** Fish worker 是否實際以 torch.compile 編譯版就緒（未啟用或已退回時為 false）。 */
  compiled?: boolean;
  vramAllocatedMb?: number;
  /** 載入與預熱期間的 PyTorch 顯存尖峰（MB；目前只有 GPT-SoVITS worker 回報）。 */
  vramPeakMb?: number;
  sampleRate?: number;
  /** Fish worker 已載入專屬參考的語言清單（未設定專屬參考時為空陣列；舊版 worker 無此欄位）。 */
  langRefs?: string[];
}

/** 解析 worker 的 ready 訊息；型別不符的欄位一律忽略。 */
export function parseReadyInfo(parsed: Record<string, unknown>): WorkerReadyInfo {
  return {
    ...(typeof parsed.worker === "string" ? { worker: parsed.worker } : {}),
    ...(typeof parsed.device === "string" ? { device: parsed.device } : {}),
    ...(typeof parsed.loadSeconds === "number" ? { loadSeconds: parsed.loadSeconds } : {}),
    ...(typeof parsed.warmupSeconds === "number" ? { warmupSeconds: parsed.warmupSeconds } : {}),
    ...(typeof parsed.compiled === "boolean" ? { compiled: parsed.compiled } : {}),
    ...(typeof parsed.vramAllocatedMb === "number"
      ? { vramAllocatedMb: parsed.vramAllocatedMb }
      : {}),
    ...(typeof parsed.vramPeakMb === "number" ? { vramPeakMb: parsed.vramPeakMb } : {}),
    ...(typeof parsed.sampleRate === "number" ? { sampleRate: parsed.sampleRate } : {}),
    ...(Array.isArray(parsed.langRefs) && parsed.langRefs.every((v) => typeof v === "string")
      ? { langRefs: parsed.langRefs as string[] }
      : {}),
  };
}

export interface WorkerResponse {
  id?: string;
  ok?: boolean;
  cancelled?: boolean;
  error?: string;
  audioSeconds?: number;
  elapsedSeconds?: number;
  vramAllocatedMb?: number;
  /** 本次請求期間的 PyTorch 顯存尖峰（MB；目前只有 GPT-SoVITS worker 回報）。 */
  vramPeakMb?: number;
  sampleRate?: number;
  /** Fish worker 本次實際使用的參考：語言代碼，或 "default"（預設參考）。 */
  refLang?: string;
  /** GPT-SoVITS worker 本次實際使用的情緒名稱（預設語氣時為 "預設"；未設定任何情緒時沒有這個欄位）。 */
  emotion?: string;
  /** GPT-SoVITS worker：換上該語氣的參考特徵快取所花的毫秒數，以及官方程式是否沿用了快取（僅在有設定情緒時回報）。 */
  refSwitchMs?: number;
  refCacheHit?: boolean;
  /** GPT-SoVITS worker 多語一次推論：實際念的段數、官方切成的句數與音素總數（只有帶 spans 的請求會回報）。 */
  spanCount?: number;
  sentenceCount?: number;
  phoneCount?: number;
}

/** 可抽換的常駐 Worker 介面（便於單元測試與真實子程序切換）。 */
export interface PersistentWorkerClient {
  readonly label: string;
  ensureReady(signal?: AbortSignal): Promise<WorkerReadyInfo>;
  request(
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkerResponse>;
  close(): Promise<void>;
}

export function makeAbortError(message: string = "已中止語音合成"): DOMException {
  return new DOMException(message, "AbortError");
}

function makeTimeoutError(message: string): DOMException {
  return new DOMException(message, "TimeoutError");
}

/** 遮蔽錯誤訊息中的本機絕對路徑，避免將使用者目錄結構外洩至 Discord 回覆。 */
export function sanitizeWorkerError(raw: string): string {
  return raw
    .replace(/[A-Za-z]:\\[^\s"'()]+/g, "<path>")
    .replace(/\/(?:Users|home|root|mnt|tmp|var)\/[^\s"'()]+/g, "<path>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

interface PendingCall {
  resolve: (res: WorkerResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal: () => void;
}

/** 常駐 Python NDJSON Worker 管理器：負責啟動、逾時重建、取消與優雅關閉。 */
/** 將物件序列化為純 ASCII JSON（非 ASCII 以 \\uXXXX 跳脫），避免 Windows CP950 管線解成亂碼。 */
export function toAsciiSafeJson(obj: Record<string, unknown>): string {
  return JSON.stringify(obj).replace(
    /[\u007F-\uFFFF]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export class NdjsonPythonWorker implements PersistentWorkerClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<WorkerReadyInfo> | null = null;
  private readyInfo: WorkerReadyInfo | null = null;
  private stdoutBuffer = "";
  private stderrTail: string[] = [];
  private reqCounter = 0;
  private closed = false;
  private readonly pending = new Map<string, PendingCall>();

  constructor(
    readonly label: string,
    private readonly pythonPath: string,
    private readonly scriptPath: string,
    private readonly args: readonly string[],
    private readonly startupTimeoutMs: number = DEFAULT_STARTUP_TIMEOUT_MS,
    private readonly onLog?: (message: string) => void,
    private readonly extraEnv: Readonly<Record<string, string>> = {},
  ) {}

  private log(message: string): void {
    if (this.onLog) this.onLog(message);
    else console.log(`[tts:${this.label}] ${message}`);
  }

  ensureReady(signal?: AbortSignal): Promise<WorkerReadyInfo> {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (this.closed) return Promise.reject(new Error(`${this.label} worker 已關閉`));
    if (this.proc && this.readyInfo) return Promise.resolve(this.readyInfo);

    if (!this.startPromise) {
      this.startPromise = this.spawnAndWaitReady().catch((error) => {
        this.startPromise = null;
        throw error;
      });
    }

    if (!signal) return this.startPromise;
    return new Promise<WorkerReadyInfo>((resolve, reject) => {
      const onAbort = (): void => reject(makeAbortError());
      signal.addEventListener("abort", onAbort, { once: true });
      this.startPromise!.then(
        (info) => {
          signal.removeEventListener("abort", onAbort);
          resolve(info);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  private spawnAndWaitReady(): Promise<WorkerReadyInfo> {
    return new Promise<WorkerReadyInfo>((resolve, reject) => {
      this.stderrTail = [];
      this.stdoutBuffer = "";
      this.readyInfo = null;

      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(this.pythonPath, [this.scriptPath, ...this.args], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          // 強制 Python 啟用 UTF-8（避免 Windows CP950 終端機將 UTF-8 中文／日文解成亂碼）
          env: {
            ...process.env,
            ...this.extraEnv,
            PYTHONUTF8: "1",
            PYTHONIOENCODING: "utf-8",
          },
        });
      } catch (error) {
        reject(
          new Error(
            `無法啟動 ${this.label} worker：${sanitizeWorkerError(error instanceof Error ? error.message : String(error))}`,
          ),
        );
        return;
      }

      this.proc = child;
      let settled = false;
      const finishStart = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        fn();
      };

      const startupTimer = setTimeout(() => {
        this.forceKillProcess(child);
        finishStart(() =>
          reject(
            makeTimeoutError(
              `${this.label} worker 啟動逾時（超過 ${Math.round(this.startupTimeoutMs / 1000)} 秒）`,
            ),
          ),
        );
      }, this.startupTimeoutMs);
      startupTimer.unref?.();

      child.stderr.on("data", (chunk: Buffer) => {
        const lines = chunk
          .toString("utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        for (const line of lines) {
          this.stderrTail.push(line);
          if (this.stderrTail.length > STDERR_RING_LIMIT) {
            this.stderrTail.shift();
          }
        }
      });

      child.stdout.on("data", (chunk: Buffer) => {
        this.stdoutBuffer += chunk.toString("utf8");
        let nl = this.stdoutBuffer.indexOf("\n");
        while (nl >= 0) {
          const line = this.stdoutBuffer.slice(0, nl).trim();
          this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
          nl = this.stdoutBuffer.indexOf("\n");
          if (!line) continue;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (parsed.type === "ready" && !settled) {
            const info = parseReadyInfo(parsed);
            this.readyInfo = info;
            const warmupNote =
              info.warmupSeconds !== undefined && info.warmupSeconds > 0
                ? `（含預熱 ${info.warmupSeconds}s）`
                : "";
            const compiledNote = info.compiled === true ? "｜已編譯加速" : "";
            const langRefNote =
              info.langRefs && info.langRefs.length > 0
                ? `｜專屬參考：${info.langRefs.join("/")}`
                : "";
            const vramPeakNote =
              info.vramPeakMb !== undefined ? `｜載入與預熱尖峰：${info.vramPeakMb} MB` : "";
            this.log(
              `模型已常駐就緒（裝置：${info.device ?? "unknown"}｜載入：${info.loadSeconds ?? "?"}s${warmupNote}${compiledNote}${langRefNote}｜PyTorch 顯存：${info.vramAllocatedMb ?? "?"} MB${vramPeakNote}）`,
            );
            finishStart(() => resolve(info));
            continue;
          }
          this.handleResponseLine(parsed as WorkerResponse);
        }
      });

      child.stdin.on("error", () => {
        // 子程序意外結束時忽略 EPIPE，交由 close/exit 統一處理。
      });

      child.once("error", (error) => {
        if (this.proc === child) {
          this.proc = null;
          this.readyInfo = null;
          this.startPromise = null;
        }
        const err = new Error(
          `${this.label} worker 啟動錯誤：${sanitizeWorkerError(error.message)}`,
        );
        finishStart(() => reject(err));
        this.rejectAllPending(err);
      });

      child.once("close", (code, sig) => {
        if (this.proc === child) {
          this.proc = null;
          this.readyInfo = null;
          this.startPromise = null;
        }
        const detail = this.stderrTail.slice(-3).join(" | ");
        const suffix = detail ? `（${sanitizeWorkerError(detail)}）` : "";
        const err = new Error(
          `${this.label} worker 已中斷（code=${code ?? "null"}, signal=${sig ?? "none"}）${suffix}`,
        );
        finishStart(() => reject(err));
        this.rejectAllPending(err);
      });
    });
  }

  private handleResponseLine(res: WorkerResponse): void {
    const id = typeof res.id === "string" ? res.id : "";
    if (!id) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.cleanupSignal();
    if (res.cancelled) {
      entry.reject(makeAbortError());
      return;
    }
    if (!res.ok) {
      entry.reject(
        new Error(`${this.label} 執行失敗：${sanitizeWorkerError(res.error || "未知錯誤")}`),
      );
      return;
    }
    entry.resolve(res);
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupSignal();
      entry.reject(error);
    }
  }

  private sendJson(obj: Record<string, unknown>): boolean {
    const proc = this.proc;
    if (!proc || proc.killed || !proc.stdin.writable) return false;
    try {
      proc.stdin.write(`${toAsciiSafeJson(obj)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  }

  private forceKillProcess(proc: ChildProcessWithoutNullStreams | null): void {
    if (!proc) return;
    if (this.proc === proc) {
      this.proc = null;
      this.readyInfo = null;
      this.startPromise = null;
    }
    try {
      proc.kill("SIGKILL");
    } catch {
      try {
        proc.kill();
      } catch {
        // 忽略已結束行程
      }
    }
  }

  async request(
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkerResponse> {
    if (signal?.aborted) throw makeAbortError();
    await this.ensureReady(signal);
    if (signal?.aborted) throw makeAbortError();

    const proc = this.proc;
    if (!proc || !proc.stdin.writable) {
      throw new Error(`${this.label} worker 尚未連線`);
    }

    this.reqCounter += 1;
    const id = `${this.label}_${this.reqCounter}`;

    return new Promise<WorkerResponse>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupSignal();
        // 通知常駐 worker 提早跳過剩餘步驟，同時立即釋放呼叫端（不殺常駐模型）
        this.sendJson({ cmd: "cancel", id });
        reject(makeAbortError());
      };

      const cleanupSignal = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupSignal();
        this.sendJson({ cmd: "cancel", id });
        // 單次推論真的卡死逾時時，終止該 worker 以便下次自動重建恢復
        this.forceKillProcess(proc);
        reject(
          makeTimeoutError(
            `${this.label} 推論逾時（超過 ${Math.round(timeoutMs / 1000)} 秒），已重設 worker`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, cleanupSignal });

      const written = this.sendJson({ ...payload, id });
      if (!written) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupSignal();
        reject(new Error(`無法送出請求至 ${this.label} worker`));
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.rejectAllPending(new Error(`${this.label} worker 已關閉`));
    if (!proc) return;
    this.proc = null;
    this.readyInfo = null;
    this.startPromise = null;

    try {
      if (proc.stdin.writable) {
        proc.stdin.write(`${JSON.stringify({ cmd: "shutdown" })}\n`);
        proc.stdin.end();
      }
    } catch {
      // 忽略
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      proc.once("close", finish);
      const timer = setTimeout(() => {
        this.forceKillProcess(proc);
        finish();
      }, DEFAULT_SHUTDOWN_GRACE_MS);
      timer.unref?.();
    });
  }
}

/** 已備妥（逐字稿已正規化並寫入暫存檔）的語言專屬參考。 */
export interface PreparedFishLangRef {
  lang: FishLangRefConfig["lang"];
  audioPath: string;
  textFile: string;
}

export interface PreparedFishReferences {
  /** 存放正規化逐字稿的暫存目錄；須保留到 worker 關閉後才可刪除。 */
  dir: string;
  defaultTextFile: string;
  langRefs: PreparedFishLangRef[];
}

function isSamePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** 實際生效的語言專屬參考：音檔與逐字稿路徑都與預設參考相同者視為重複，直接略過（該語言沿用預設）。 */
export function effectiveFishLangRefs(cfg: FishRvcTtsConfig): FishLangRefConfig[] {
  return cfg.langRefs.filter(
    (ref) =>
      !(isSamePath(ref.audioPath, cfg.refAudioPath) && isSamePath(ref.textPath, cfg.refTextPath)),
  );
}

/**
 * 設了語言專屬參考卻沒有明確設定該語言 TTS_FISH_PITCH_* 時的警告訊息（不含任何路徑）。
 * RVC 音高偏移與參考音訊綁定，換了參考就必須重新量測。
 */
export function fishLangRefPitchWarnings(cfg: FishRvcTtsConfig): string[] {
  return effectiveFishLangRefs(cfg)
    .filter((ref) => !ref.pitchExplicit)
    .map((ref) => {
      const suffix = ref.lang.toUpperCase();
      return `已設定 ${ref.lang} 專屬參考音訊，但未明確設定 TTS_FISH_PITCH_${suffix}；音高偏移與參考音訊綁定，請依新參考重新量測後設定`;
    });
}

/**
 * 讀取所有參考逐字稿、去除頭尾空白並檢查非空後，重寫到新的暫存目錄：
 * - 預設參考與中文（zh）專屬參考：轉為簡體（僅送 Fish Speech 用，不改動原始檔案）。
 * - 日文（ja）專屬參考：原樣寫入，絕不做繁轉簡（會把日文漢字改壞）。
 * 參考逐字稿一律不套用台灣語氣詞換字。任何讀寫失敗都會清掉暫存目錄後再拋出。
 */
export async function prepareFishReferenceFiles(
  cfg: FishRvcTtsConfig,
  tmpRoot: string = os.tmpdir(),
): Promise<PreparedFishReferences> {
  const dir = await mkdtemp(path.join(tmpRoot, "dafeiyu-fish-ref-"));
  try {
    const readTranscript = async (filePath: string, emptyMessage: string): Promise<string> => {
      const text = (await readFile(filePath, "utf8")).trim();
      if (!text) throw new Error(emptyMessage);
      return text;
    };

    const defaultTextFile = path.join(dir, "ref-simplified.txt");
    const defaultText = await readTranscript(cfg.refTextPath, "參考逐字稿檔案為空");
    await writeFile(defaultTextFile, toSimplifiedChinese(defaultText), "utf8");

    const langRefs: PreparedFishLangRef[] = [];
    for (const ref of effectiveFishLangRefs(cfg)) {
      const raw = await readTranscript(ref.textPath, `${ref.lang} 專屬參考逐字稿檔案為空`);
      const textFile = path.join(dir, `ref-${ref.lang}.txt`);
      await writeFile(textFile, ref.lang === "zh" ? toSimplifiedChinese(raw) : raw, "utf8");
      langRefs.push({ lang: ref.lang, audioPath: ref.audioPath, textFile });
    }
    return { dir, defaultTextFile, langRefs };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * 組出 Fish Speech worker 的命令列參數；compile 為 true 時附加 --compile。
 * 有語言專屬參考時，於最後逐一附加 --lang-ref <語言> <音檔> <逐字稿檔>；沒有時參數列與原本完全相同。
 */
export function buildFishWorkerArgs(
  cfg: FishRvcTtsConfig,
  refTextFile: string,
  langRefs: readonly PreparedFishLangRef[] = [],
): string[] {
  return [
    "--repo",
    cfg.fishRepo,
    "--checkpoint",
    cfg.fishCheckpointDir,
    "--ref-audio",
    cfg.refAudioPath,
    "--ref-text-file",
    refTextFile,
    "--device",
    cfg.device,
    "--seed",
    String(cfg.seed),
    ...(cfg.compile ? ["--compile"] : []),
    ...langRefs.flatMap((ref) => ["--lang-ref", ref.lang, ref.audioPath, ref.textFile]),
  ];
}

/**
 * Fish Speech worker 額外環境變數：啟用編譯時把 inductor／triton 編譯快取固定在專案 data 目錄下，
 * 讓之後啟動可重用快取；環境已自行指定者不覆蓋。
 */
export function buildFishWorkerEnv(
  cfg: FishRvcTtsConfig,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  projectRoot: string = PROJECT_ROOT,
): Record<string, string> {
  if (!cfg.compile) return {};
  const cacheRoot = path.join(projectRoot, "data", "cache", "fish-compile");
  const extra: Record<string, string> = {};
  if (!baseEnv.TORCHINDUCTOR_CACHE_DIR) {
    extra.TORCHINDUCTOR_CACHE_DIR = path.join(cacheRoot, "inductor");
  }
  if (!baseEnv.TRITON_CACHE_DIR) {
    extra.TRITON_CACHE_DIR = path.join(cacheRoot, "triton");
  }
  return extra;
}

export interface FishRvcWorkerBundle {
  fish: PersistentWorkerClient;
  rvc: PersistentWorkerClient | null;
  cleanup?: () => Promise<void>;
}

export interface FishRvcTtsProviderOptions {
  config: FishRvcTtsConfig;
  timeoutMs: number;
  onLog?: (message: string) => void;
  /** 測試用：注入模擬的 Fish Speech 與 RVC worker，免除實際載入 GPU 模型。 */
  createWorkers?: () => Promise<FishRvcWorkerBundle>;
}

export class TtsQueueFullError extends Error {
  constructor(limit: number) {
    super(`語音合成佇列已滿（上限 ${limit} 筆）`);
    this.name = "TtsQueueFullError";
  }
}

interface QueuedSynthTask {
  run: () => Promise<void>;
  cancelQueued: () => void;
}

/**
 * 語音合成的序列佇列：一次只執行一件，其餘排隊；可設上限，並支援排隊中與執行中的 AbortSignal 取消。
 * 供各個常駐 worker 型 TTS Provider 共用。
 */
export class SerialSynthQueue {
  private running = false;
  private readonly queue: QueuedSynthTask[] = [];

  constructor(private readonly maxPending: number) {}

  /** 排隊中加上執行中的件數。 */
  get pendingCount(): number {
    return this.queue.length + (this.running ? 1 : 0);
  }

  enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (this.pendingCount >= this.maxPending) {
      return Promise.reject(new TtsQueueFullError(this.maxPending));
    }

    return new Promise<T>((resolve, reject) => {
      let started = false;
      let settled = false;

      const finish = (cb: () => void): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbortWhileQueued);
        cb();
      };

      const task: QueuedSynthTask = {
        run: async () => {
          started = true;
          signal?.removeEventListener("abort", onAbortWhileQueued);
          if (signal?.aborted) {
            finish(() => reject(makeAbortError()));
            return;
          }
          try {
            const value = await fn();
            finish(() => resolve(value));
          } catch (error) {
            finish(() => reject(error));
          }
        },
        cancelQueued: () => {
          finish(() => reject(makeAbortError()));
        },
      };

      const onAbortWhileQueued = (): void => {
        if (started) return;
        const idx = this.queue.indexOf(task);
        if (idx >= 0) this.queue.splice(idx, 1);
        task.cancelQueued();
      };
      signal?.addEventListener("abort", onAbortWhileQueued, { once: true });

      this.queue.push(task);
      this.drain();
    });
  }

  /** 取消所有尚在排隊的工作（執行中的那一件不受影響）。 */
  cancelAllQueued(): void {
    while (this.queue.length > 0) {
      this.queue.shift()?.cancelQueued();
    }
  }

  private drain(): void {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return;
    this.running = true;
    void next
      .run()
      .catch(() => undefined)
      .finally(() => {
        this.running = false;
        this.drain();
      });
  }
}

/**
 * Fish Speech 1.5 → RVC v2（B 版）多語一致聲線 TTS Provider：
 * - 常駐雙獨立 venv Python Worker（啟動一次、重複使用，不逐句重載模型）
 * - 自動進行中英日混合分段與中文繁轉簡正規化（僅影響 TTS，不改聊天文字）
 * - 可為各語言指定專屬參考音訊（未指定者用預設參考），並可選擇對中文段套用台灣語氣詞換字
 * - 支援佇列上限、排隊中與執行中 AbortSignal 即時取消、逾時重建與優雅關機清理
 * - 輸出標準 48kHz / stereo / 16-bit LE PCM
 */
export class FishRvcTtsProvider implements TtsProvider {
  readonly name = "fish-rvc";
  readonly defaultVoice = "dafeiyu-fish-rvc-b";
  readonly speechLangTags = true;
  readonly previewLabel = "大肥魚多語一致聲線（Fish Speech → RVC）";

  private bundlePromise: Promise<FishRvcWorkerBundle> | null = null;
  private bundle: FishRvcWorkerBundle | null = null;
  private closed = false;
  private readonly synthQueue: SerialSynthQueue;
  private readonly pitchMap: LanguagePitchMap;
  /** 有專屬參考的語言（其餘語言使用預設參考）；僅用於日誌標示，實際選用由 worker 依 lang 決定。 */
  private readonly langRefLangs: ReadonlySet<string>;

  constructor(private readonly options: FishRvcTtsProviderOptions) {
    this.synthQueue = new SerialSynthQueue(options.config.maxPending);
    this.pitchMap = {
      zh: options.config.pitchZh,
      en: options.config.pitchEn,
      ja: options.config.pitchJa,
    };
    this.langRefLangs = new Set(effectiveFishLangRefs(options.config).map((ref) => ref.lang));
    for (const warning of fishLangRefPitchWarnings(options.config)) {
      this.log(`警告：${warning}`);
    }
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[tts:fish-rvc] ${message}`);
  }

  private async getBundle(): Promise<FishRvcWorkerBundle> {
    if (this.closed) throw new Error("Fish-RVC TTS 已關閉");
    if (this.bundle) return this.bundle;
    if (!this.bundlePromise) {
      this.bundlePromise = this.initBundle().catch((error) => {
        this.bundlePromise = null;
        throw error;
      });
    }
    return this.bundlePromise;
  }

  private async initBundle(): Promise<FishRvcWorkerBundle> {
    if (this.options.createWorkers) {
      return this.adoptBundle(await this.options.createWorkers());
    }

    const cfg = this.options.config;
    // 逐字稿一律由 Node 讀取並正規化後寫入暫存目錄（預設與中文轉簡體、日文原樣）；暫存檔保留到 close()。
    const refs = await prepareFishReferenceFiles(cfg);
    const refDir = refs.dir;

    const fishScript = path.join(PROJECT_ROOT, "scripts", "tts", "fish_speech_worker.py");
    const rvcScript = path.join(PROJECT_ROOT, "scripts", "tts", "rvc_worker.py");

    const fish = new NdjsonPythonWorker(
      "fish-speech",
      cfg.fishPython,
      fishScript,
      buildFishWorkerArgs(cfg, refs.defaultTextFile, refs.langRefs),
      cfg.startupTimeoutMs,
      this.options.onLog,
      buildFishWorkerEnv(cfg),
    );

    const rvc = cfg.rvcEnabled
      ? new NdjsonPythonWorker(
          "rvc",
          cfg.rvcPython,
          rvcScript,
          [
            "--repo",
            cfg.rvcRepo,
            "--model",
            cfg.rvcModelPath,
            ...(cfg.rvcIndexPath ? ["--index", cfg.rvcIndexPath] : []),
            "--speaker-id",
            String(cfg.rvcSpeakerId),
            "--index-rate",
            String(cfg.rvcIndexRate),
            "--f0-method",
            cfg.rvcF0Method,
            "--rms-mix-rate",
            String(cfg.rvcRmsMixRate),
            "--protect",
            String(cfg.rvcProtect),
            "--seed",
            String(cfg.seed),
          ],
          cfg.startupTimeoutMs,
          this.options.onLog,
        )
      : null;

    const bundle: FishRvcWorkerBundle = {
      fish,
      rvc,
      cleanup: async () => {
        await rm(refDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
    return this.adoptBundle(bundle);
  }

  /**
   * 初始化完成後才登記 bundle。初始化途中若已 close()，close() 當時還拿不到這個 bundle，
   * 所以在這裡立刻關閉 worker 並清理暫存檔，不留下沒人管的行程。
   */
  private async adoptBundle(bundle: FishRvcWorkerBundle): Promise<FishRvcWorkerBundle> {
    if (this.closed) {
      await Promise.allSettled([
        bundle.fish.close(),
        ...(bundle.rvc ? [bundle.rvc.close()] : []),
        ...(bundle.cleanup ? [bundle.cleanup()] : []),
      ]);
      throw new Error("Fish-RVC TTS 已關閉");
    }
    this.bundle = bundle;
    return bundle;
  }

  /** 平行啟動並預熱 Fish Speech 與 RVC 常駐模型（供啟動可選預熱或首次 /join 呼叫）。 */
  async warmUp(): Promise<void> {
    if (this.closed) return;
    const bundle = await this.getBundle();
    await Promise.all([
      bundle.fish.ensureReady(),
      ...(bundle.rvc ? [bundle.rvc.ensureReady()] : []),
    ]);
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (this.closed) return Promise.reject(new Error("Fish-RVC TTS 已關閉"));
    return this.synthQueue.enqueue(fn, signal);
  }

  async synthesizeToPcm48k(text: string, opts: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const signal = opts.signal;
    if (signal?.aborted) throw makeAbortError();

    const segments = segmentMultilingualTts(text, this.pitchMap, undefined, {
      taiwanParticles: this.options.config.twParticles,
    });
    if (segments.length === 0) return Buffer.alloc(0);

    return this.enqueue(async () => {
      if (signal?.aborted) throw makeAbortError();
      const bundle = await this.getBundle();
      // 平行確認兩個常駐模型皆已就緒（首次冷啟動同時載入，暖模型 0ms）
      await Promise.all([
        bundle.fish.ensureReady(signal),
        ...(bundle.rvc ? [bundle.rvc.ensureReady(signal)] : []),
      ]);
      if (signal?.aborted) throw makeAbortError();

      const workDir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-tts-job-"));
      try {
        const pcmParts: Buffer[] = [];
        for (let i = 0; i < segments.length; i++) {
          if (signal?.aborted) throw makeAbortError();
          const seg = segments[i]!;
          const pcm = await this.synthesizeSegment(bundle, workDir, i, seg, signal);
          if (signal?.aborted) throw makeAbortError();
          if (pcm.length > 0) pcmParts.push(pcm);
        }
        if (signal?.aborted) throw makeAbortError();
        return concatPcmSegmentsWithGap(pcmParts, 110);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }, signal);
  }

  private async synthesizeSegment(
    bundle: FishRvcWorkerBundle,
    workDir: string,
    index: number,
    seg: MultilingualTtsSegment,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const cfg = this.options.config;
    const fishWav = path.join(workDir, `seg_${index}_fish.wav`);
    const outPcm = path.join(workDir, `seg_${index}_out.pcm`);

    const fishRes = await bundle.fish.request(
      {
        cmd: "synthesize",
        text: seg.ttsText,
        // worker 依語言選用專屬參考；沒有該語言的專屬參考時退回預設參考
        lang: seg.lang,
        seed: cfg.seed,
        ...(bundle.rvc ? { outputWav: fishWav } : { outputPcm: outPcm }),
      },
      this.options.timeoutMs,
      signal,
    );

    if (signal?.aborted) throw makeAbortError();

    if (!bundle.rvc) {
      return await readFile(outPcm);
    }

    const rvcRes = await bundle.rvc.request(
      {
        cmd: "convert",
        inputWav: fishWav,
        outputPcm: outPcm,
        pitch: seg.pitchSemitones,
        seed: cfg.seed,
        indexRate: cfg.rvcIndexRate,
        rmsMixRate: cfg.rvcRmsMixRate,
        protect: cfg.rvcProtect,
      },
      this.options.timeoutMs,
      signal,
    );

    if (signal?.aborted) throw makeAbortError();
    const pcm = await readFile(outPcm);
    if (pcm.length === 0) {
      throw new Error("Fish-RVC 未產出有效 PCM 音訊");
    }
    // 沒有任何生效的專屬參考時不印「參考」欄位，日誌維持原樣
    let refNote = "";
    if (this.langRefLangs.size > 0) {
      const refLabel = fishRes.refLang ?? (this.langRefLangs.has(seg.lang) ? seg.lang : "default");
      refNote = `, 參考=${refLabel === "default" ? "預設" : refLabel}`;
    }
    this.log(
      `分段[${index + 1}][${seg.lang}, pitch=${seg.pitchSemitones >= 0 ? "+" : ""}${seg.pitchSemitones}${refNote}] Fish=${fishRes.elapsedSeconds ?? "?"}s｜RVC=${rvcRes.elapsedSeconds ?? "?"}s｜音長=${rvcRes.audioSeconds ?? "?"}s`,
    );
    return pcm;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.synthQueue.cancelAllQueued();
    const bundle = this.bundle;
    this.bundle = null;
    this.bundlePromise = null;
    if (!bundle) return;

    await Promise.allSettled([
      bundle.fish.close(),
      ...(bundle.rvc ? [bundle.rvc.close()] : []),
      ...(bundle.cleanup ? [bundle.cleanup()] : []),
    ]);
  }
}
