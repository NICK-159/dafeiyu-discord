import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_ROOT, type GptSovitsTtsConfig } from "../config.js";
import {
  NdjsonPythonWorker,
  SerialSynthQueue,
  makeAbortError,
  type PersistentWorkerClient,
} from "./fish-rvc-tts.js";
import {
  concatPcmSegmentsWithGap,
  segmentMultilingualTts,
  type LanguagePitchMap,
  type MultilingualTtsSegment,
} from "./multilingual-tts.js";
import type { TtsProvider, TtsSynthesizeOptions } from "./tts.js";

/** 內建的台灣讀音表（相對於專案根目錄）。 */
export const DEFAULT_GSV_READINGS_RELATIVE_PATH = "scripts/tts/gsv-readings.zh-tw.json";
export const GSV_READINGS_FORMAT = "dafeiyu-gsv-readings";

/** 「僅在單獨成詞時」的覆寫條目。 */
export interface GsvStandaloneReading {
  reading: string[];
  /** 有設定時，原本會得到的讀音等於它才改（保留已判對的其他破音）。 */
  onlyIf?: string[];
}

/** 驗證後的讀音表（拼音已拆成陣列）。套用邏輯在 scripts/tts/gpt_sovits_worker.py。 */
export interface GsvReadings {
  /** 整詞讀音：詞本身固定為此讀音；rewriteCompounds 為 true 時，官方詞典內含有該詞的複合詞也會改。 */
  words: Record<string, string[]>;
  /** 單字讀音：不在官方詞典裡、又含有該字的詞都會改。 */
  chars: Record<string, string>;
  /** 僅在斷詞後整個詞剛好等於鍵時才改。 */
  standalone: Record<string, GsvStandaloneReading>;
  /** 從「必讀輕聲」詞表移除的詞。 */
  noNeutralTone: string[];
  /** 是否一併改寫官方詞典裡含有 words 詞條的複合詞（預設 true）。 */
  rewriteCompounds: boolean;
}

const READINGS_KEYS = new Set([
  "format",
  "version",
  "說明",
  "words",
  "chars",
  "standalone",
  "noNeutralTone",
  "rewriteCompounds",
]);
const STANDALONE_KEYS = new Set(["reading", "onlyIf"]);
const SYLLABLE_RE = /^[a-z]+[1-5]$/;
/** 中日韓統一表意文字（基本區與擴充 A 區）。 */
const HAN_WORD_RE = /^[\u{3400}-\u{4dbf}\u{4e00}-\u{9fff}]+$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSyllables(raw: unknown, label: string, expect: number): string[] {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`${label} 的讀音必須是以空白分隔的拼音字串（例如 "le4 se4"）`);
  }
  const syllables = raw.trim().split(/\s+/);
  for (const syllable of syllables) {
    if (!SYLLABLE_RE.test(syllable)) {
      throw new Error(
        `${label} 的拼音「${syllable}」格式錯誤：須為小寫拼音加聲調數字 1～5（輕聲寫 5，ü 寫 v）`,
      );
    }
  }
  if (syllables.length !== expect) {
    throw new Error(`${label} 有 ${expect} 個字，卻給了 ${syllables.length} 個拼音`);
  }
  return syllables;
}

/**
 * 驗證讀音表 JSON 的結構（規則與 worker 的 parse_readings 一致）；格式錯誤時拋出說明原因的 Error。
 * 這裡只檢查格式；拼音是否為官方音節表認得的音節，由 worker 啟動時逐條試轉音素確認。
 */
export function parseGsvReadings(data: unknown): GsvReadings {
  if (!isPlainObject(data)) throw new Error("最外層必須是 JSON 物件");
  const unknown = Object.keys(data).filter((key) => !READINGS_KEYS.has(key));
  if (unknown.length > 0) throw new Error(`不認得的欄位：${unknown.join("、")}`);
  if (data.format !== undefined && data.format !== GSV_READINGS_FORMAT) {
    throw new Error(`format 必須是 ${GSV_READINGS_FORMAT}`);
  }
  if (data.version !== 1) throw new Error("version 必須是 1");

  const section = (name: string): Record<string, unknown> => {
    const value = data[name] ?? {};
    if (!isPlainObject(value)) throw new Error(`${name} 必須是物件`);
    return value;
  };
  const charCount = (text: string): number => Array.from(text).length;

  const words: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(section("words"))) {
    if (!HAN_WORD_RE.test(key) || charCount(key) < 2) {
      throw new Error(`words 的鍵「${key}」必須是兩個字以上的中文詞`);
    }
    words[key] = parseSyllables(raw, `words「${key}」`, charCount(key));
  }
  const chars: Record<string, string> = {};
  for (const [key, raw] of Object.entries(section("chars"))) {
    if (!HAN_WORD_RE.test(key) || charCount(key) !== 1) {
      throw new Error(`chars 的鍵「${key}」必須是單一個中文字`);
    }
    chars[key] = parseSyllables(raw, `chars「${key}」`, 1)[0]!;
  }
  // standalone 的值可以是拼音字串（一律改），或 { reading, onlyIf }（原本的讀音是 onlyIf 時才改）。
  const standalone: Record<string, GsvStandaloneReading> = {};
  for (const [key, raw] of Object.entries(section("standalone"))) {
    if (!HAN_WORD_RE.test(key)) {
      throw new Error(`standalone 的鍵「${key}」必須是中文字詞`);
    }
    const label = `standalone「${key}」`;
    if (isPlainObject(raw)) {
      const unknownFields = Object.keys(raw).filter((field) => !STANDALONE_KEYS.has(field));
      if (unknownFields.length > 0) {
        throw new Error(`${label} 有不認得的欄位：${unknownFields.join("、")}`);
      }
      const entry: GsvStandaloneReading = {
        reading: parseSyllables(raw.reading, label, charCount(key)),
      };
      if ("onlyIf" in raw) {
        entry.onlyIf = parseSyllables(raw.onlyIf, `${label} 的 onlyIf`, charCount(key));
      }
      standalone[key] = entry;
    } else {
      standalone[key] = { reading: parseSyllables(raw, label, charCount(key)) };
    }
  }
  const noNeutralRaw = data.noNeutralTone ?? [];
  if (!Array.isArray(noNeutralRaw)) throw new Error("noNeutralTone 必須是陣列");
  const noNeutralTone: string[] = [];
  for (const item of noNeutralRaw) {
    if (typeof item !== "string" || !HAN_WORD_RE.test(item) || charCount(item) < 2) {
      throw new Error(`noNeutralTone 的項目「${String(item)}」必須是兩個字以上的中文詞`);
    }
    noNeutralTone.push(item);
  }
  const rewriteCompounds = data.rewriteCompounds ?? true;
  if (typeof rewriteCompounds !== "boolean") {
    throw new Error("rewriteCompounds 必須是 true 或 false");
  }
  return { words, chars, standalone, noNeutralTone, rewriteCompounds };
}

/** 實際使用的讀音表路徑：有設定 TTS_GSV_READINGS 用它，否則用內建預設表。 */
export function resolveGsvReadingsPath(
  cfg: GptSovitsTtsConfig,
  projectRoot: string = PROJECT_ROOT,
): string {
  return cfg.readingsPath ?? path.join(projectRoot, DEFAULT_GSV_READINGS_RELATIVE_PATH);
}

/** 讀取並驗證讀音表檔案；讀不到或格式錯誤時拋出只含檔名（不含完整路徑）的錯誤。 */
export async function loadGsvReadingsFile(filePath: string): Promise<GsvReadings> {
  const name = path.basename(filePath);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`讀音表 ${name} 無法讀取${code ? `（${code}）` : ""}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\u{FEFF}/u, ""));
  } catch {
    throw new Error(`讀音表 ${name} 不是有效的 JSON`);
  }
  try {
    return parseGsvReadings(data);
  } catch (error) {
    throw new Error(
      `讀音表 ${name} 格式錯誤：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** 組出 GPT-SoVITS worker 的命令列參數。workDir 用來放官方程式會改寫的設定檔副本，不寫進 repo。 */
export function buildGptSovitsWorkerArgs(
  cfg: GptSovitsTtsConfig,
  readingsPath: string,
  workDir: string,
): string[] {
  return [
    "--repo",
    cfg.repo,
    "--version",
    cfg.version,
    "--ref-audio",
    cfg.refAudioPath,
    "--ref-text-file",
    cfg.refTextPath,
    "--ref-lang",
    cfg.refLang,
    "--readings",
    readingsPath,
    "--work-dir",
    workDir,
    "--device",
    cfg.device,
    "--seed",
    String(cfg.seed),
    "--speed",
    String(cfg.speed),
    "--target-rms",
    String(cfg.targetRms),
  ];
}

export interface GptSovitsWorkerBundle {
  worker: PersistentWorkerClient;
  cleanup?: () => Promise<void>;
}

export interface GptSovitsTtsProviderOptions {
  config: GptSovitsTtsConfig;
  timeoutMs: number;
  onLog?: (message: string) => void;
  /** 測試用：注入模擬的 worker，免除實際載入 GPU 模型（此時不讀讀音表檔、不建立暫存目錄）。 */
  createWorker?: () => Promise<GptSovitsWorkerBundle>;
}

/** GPT-SoVITS 不經 RVC，沒有音高偏移；分段函式仍需要一組音高表。 */
const NO_PITCH_SHIFT: LanguagePitchMap = { zh: 0, en: 0, ja: 0 };
const SEGMENT_GAP_MS = 110;

/**
 * GPT-SoVITS 本機多語 TTS Provider（不經 RVC）：
 * - 常駐單一 Python worker（啟動一次、重複使用）
 * - 重用 segmentMultilingualTts 切出 zh／en／ja 段，逐段帶「明確語言」送 worker，不用官方的 auto 自動判斷
 * - 中文段原樣送出繁體：官方文字前端會自行轉簡體，讀音由 worker 內的讀音表調整，因此不做繁轉簡與語氣詞換字
 * - 佇列上限、排隊中與執行中的 AbortSignal 取消、逾時重建、關閉清理皆與 FishRvcTtsProvider 相同
 * - 輸出標準 48kHz / stereo / 16-bit LE PCM（音量正規化與防削波在 worker 內完成）
 */
export class GptSovitsTtsProvider implements TtsProvider {
  readonly name = "gpt-sovits";
  readonly defaultVoice = "dafeiyu-gpt-sovits";
  readonly speechLangTags = true;
  readonly previewLabel = "大肥魚多語聲線（GPT-SoVITS）";

  private bundlePromise: Promise<GptSovitsWorkerBundle> | null = null;
  private bundle: GptSovitsWorkerBundle | null = null;
  private closed = false;
  private readonly synthQueue: SerialSynthQueue;

  constructor(private readonly options: GptSovitsTtsProviderOptions) {
    this.synthQueue = new SerialSynthQueue(options.config.maxPending);
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[tts:gpt-sovits] ${message}`);
  }

  private async getBundle(): Promise<GptSovitsWorkerBundle> {
    if (this.closed) throw new Error("GPT-SoVITS TTS 已關閉");
    if (this.bundle) return this.bundle;
    if (!this.bundlePromise) {
      this.bundlePromise = this.initBundle().catch((error) => {
        this.bundlePromise = null;
        throw error;
      });
    }
    return this.bundlePromise;
  }

  private async initBundle(): Promise<GptSovitsWorkerBundle> {
    if (this.options.createWorker) {
      return this.adoptBundle(await this.options.createWorker());
    }

    const cfg = this.options.config;
    // 讀音表先在 Node 端驗證格式，壞檔不必等 Python 啟動就能明確報錯（worker 啟動時還會再驗一次並試轉音素）。
    const readingsPath = resolveGsvReadingsPath(cfg);
    await loadGsvReadingsFile(readingsPath);

    const workDir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-gsv-"));
    const worker = new NdjsonPythonWorker(
      "gpt-sovits",
      cfg.python,
      path.join(PROJECT_ROOT, "scripts", "tts", "gpt_sovits_worker.py"),
      buildGptSovitsWorkerArgs(cfg, readingsPath, workDir),
      cfg.startupTimeoutMs,
      this.options.onLog,
      // 不在 GPT-SoVITS 目錄內產生 __pycache__
      { PYTHONDONTWRITEBYTECODE: "1" },
    );
    const bundle: GptSovitsWorkerBundle = {
      worker,
      cleanup: async () => {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
    return this.adoptBundle(bundle);
  }

  /**
   * 初始化完成後才登記 bundle。初始化途中若已 close()，close() 當時還拿不到這個 bundle，
   * 所以在這裡立刻關閉 worker 並清理暫存目錄，不留下沒人管的行程。
   */
  private async adoptBundle(bundle: GptSovitsWorkerBundle): Promise<GptSovitsWorkerBundle> {
    if (this.closed) {
      await bundle.worker.close().catch(() => undefined);
      if (bundle.cleanup) await bundle.cleanup().catch(() => undefined);
      throw new Error("GPT-SoVITS TTS 已關閉");
    }
    this.bundle = bundle;
    return bundle;
  }

  /** 啟動 worker 並等到模型載入與預熱完成（供啟動可選預熱或首次 /join 呼叫）。 */
  async warmUp(): Promise<void> {
    if (this.closed) return;
    const bundle = await this.getBundle();
    await bundle.worker.ensureReady();
  }

  private enqueue<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (this.closed) return Promise.reject(new Error("GPT-SoVITS TTS 已關閉"));
    return this.synthQueue.enqueue(fn, signal);
  }

  async synthesizeToPcm48k(text: string, opts: TtsSynthesizeOptions = {}): Promise<Buffer> {
    const signal = opts.signal;
    if (signal?.aborted) throw makeAbortError();

    const segments = segmentMultilingualTts(text, NO_PITCH_SHIFT, undefined, {
      simplifyChinese: false,
    });
    if (segments.length === 0) return Buffer.alloc(0);

    return this.enqueue(async () => {
      if (signal?.aborted) throw makeAbortError();
      const bundle = await this.getBundle();
      await bundle.worker.ensureReady(signal);
      if (signal?.aborted) throw makeAbortError();

      const workDir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-tts-job-"));
      try {
        const pcmParts: Buffer[] = [];
        for (let i = 0; i < segments.length; i++) {
          if (signal?.aborted) throw makeAbortError();
          const pcm = await this.synthesizeSegment(bundle, workDir, i, segments[i]!, signal);
          if (signal?.aborted) throw makeAbortError();
          if (pcm.length > 0) pcmParts.push(pcm);
        }
        if (signal?.aborted) throw makeAbortError();
        return concatPcmSegmentsWithGap(pcmParts, SEGMENT_GAP_MS);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }, signal);
  }

  private async synthesizeSegment(
    bundle: GptSovitsWorkerBundle,
    workDir: string,
    index: number,
    seg: MultilingualTtsSegment,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const cfg = this.options.config;
    const outPcm = path.join(workDir, `seg_${index}_out.pcm`);
    const res = await bundle.worker.request(
      {
        cmd: "synthesize",
        text: seg.ttsText,
        // 一律明確指定語言：官方 auto 模式會把日文後緊接的中文語氣詞併進日文段而漏念
        lang: seg.lang,
        seed: cfg.seed,
        speed: cfg.speed,
        targetRms: cfg.targetRms,
        outputPcm: outPcm,
      },
      this.options.timeoutMs,
      signal,
    );
    if (signal?.aborted) throw makeAbortError();

    const pcm = await readFile(outPcm);
    if (pcm.length === 0) {
      throw new Error("GPT-SoVITS 未產出有效 PCM 音訊");
    }
    this.log(
      `分段[${index + 1}][${seg.lang}] 合成=${res.elapsedSeconds ?? "?"}s｜音長=${res.audioSeconds ?? "?"}s｜顯存尖峰=${res.vramPeakMb ?? "?"} MB`,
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

    await bundle.worker.close().catch(() => undefined);
    // 暫存目錄須等 worker 結束後才刪（worker 可能還握著裡面的設定檔）
    if (bundle.cleanup) await bundle.cleanup().catch(() => undefined);
  }
}
