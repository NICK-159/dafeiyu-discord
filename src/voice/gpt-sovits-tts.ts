import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PROJECT_ROOT, type GptSovitsTtsConfig, type GsvEmotionConfig } from "../config.js";
import { normalizeSpeechEmotionName } from "../core/text.js";
import {
  NdjsonPythonWorker,
  SerialSynthQueue,
  makeAbortError,
  type PersistentWorkerClient,
} from "./fish-rvc-tts.js";
import {
  concatPcmSegmentsTrimmed,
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

export const GSV_EMOTIONS_FILE_NAME = "emotions.json";

/** 交給 worker 的情緒清單檔內容（放在 workDir；語速由每次請求帶入，不寫在這裡）。 */
export function buildGsvEmotionsFile(emotions: readonly GsvEmotionConfig[]): {
  version: 1;
  emotions: Array<{ name: string; refAudio: string; refText: string; mode: string }>;
} {
  return {
    version: 1,
    emotions: emotions.map((emotion) => ({
      name: emotion.name,
      refAudio: emotion.refAudioPath,
      refText: emotion.refTextPath,
      mode: emotion.mode,
    })),
  };
}

/**
 * 組出 GPT-SoVITS worker 的命令列參數。workDir 用來放官方程式會改寫的設定檔副本，不寫進 repo。
 * emotionsFile 只在有設定情緒時給；沒給時參數與未支援情緒前完全相同。
 */
export function buildGptSovitsWorkerArgs(
  cfg: GptSovitsTtsConfig,
  readingsPath: string,
  workDir: string,
  emotionsFile?: string,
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
    ...(cfg.topK !== undefined && cfg.topK !== 15 ? ["--top-k", String(cfg.topK)] : []),
    ...(cfg.topP !== undefined && cfg.topP !== 1 ? ["--top-p", String(cfg.topP)] : []),
    ...(cfg.temperature !== undefined && cfg.temperature !== 1 ? ["--temperature", String(cfg.temperature)] : []),
    ...(cfg.repetitionPenalty !== undefined && cfg.repetitionPenalty !== 1.35
      ? ["--repetition-penalty", String(cfg.repetitionPenalty)]
      : []),
    ...(cfg.clarityEq !== undefined && cfg.clarityEq > 0 ? ["--clarity-eq", String(cfg.clarityEq)] : []),
    ...(cfg.clarityEqProfile && cfg.clarityEqProfile !== "v1"
      ? ["--clarity-eq-profile", cfg.clarityEqProfile]
      : []),
    "--target-rms",
    String(cfg.targetRms),
    ...(cfg.pauseRepair === false ? ["--no-pause-repair"] : []),
    ...(emotionsFile ? ["--emotions-file", emotionsFile] : []),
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

/** 多語句子一次推論時交給 worker 的一段文字與它的語言。 */
export interface GsvSpan {
  text: string;
  lang: MultilingualTtsSegment["lang"];
}

/**
 * 把分段結果整理成一次推論用的清單：相鄰同語言的段落併成一段（英文之間補空白），
 * 所以清單超過一段就代表這一句真的有語言切換。
 */
export function buildGsvSpans(segments: readonly MultilingualTtsSegment[]): GsvSpan[] {
  const spans: GsvSpan[] = [];
  for (const seg of segments) {
    const text = seg.ttsText.trim();
    if (!text) continue;
    const prev = spans[spans.length - 1];
    if (prev && prev.lang === seg.lang) {
      const needsSpace = seg.lang === "en" || (/[A-Za-z0-9]$/.test(prev.text) && /^[A-Za-z0-9]/.test(text));
      prev.text = needsSpace ? `${prev.text} ${text}` : `${prev.text}${text}`;
    } else {
      spans.push({ text, lang: seg.lang });
    }
  }
  return spans;
}

/** GPT-SoVITS 不經 RVC，沒有音高偏移；分段函式仍需要一組音高表。 */
const NO_PITCH_SHIFT: LanguagePitchMap = { zh: 0, en: 0, ja: 0 };
/** 多語句子分段合成時，修掉各段朝向接縫那一側的靜音後，段與段之間留的短間隔。 */
const MIXED_SEGMENT_GAP_MS = 40;
/** 單一語言的句子因長度上限被切成多段時的間隔（不修靜音，維持原本的行為）。 */
const SAME_LANG_SEGMENT_GAP_MS = 110;

/**
 * GPT-SoVITS 本機多語 TTS Provider（不經 RVC）：
 * - 常駐單一 Python worker（啟動一次、重複使用）
 * - 重用 segmentMultilingualTts 切出 zh／en／ja 段，語言一律由這裡明確指定，不用官方的 auto 自動判斷
 * - 多語句子（TTS_GSV_MIXED_LANG）：single＝整句帶分段清單送 worker 一次推論（失敗自動退回分段）；
 *   segments＝逐段送 worker，修掉各段朝向接縫那一側的靜音後以短間隔相接。
 *   單一語言的句子兩種設定都一樣（含超過長度上限被切成多段的：逐段送、110ms 間隔、不修靜音）
 * - 中文段原樣送出繁體：官方文字前端會自行轉簡體，讀音由 worker 內的讀音表調整，因此不做繁轉簡與語氣詞換字
 * - 佇列上限、排隊中與執行中的 AbortSignal 取消、逾時重建、關閉清理皆與 FishRvcTtsProvider 相同
 * - 輸出標準 48kHz / stereo / 16-bit LE PCM（音量正規化與防削波在 worker 內完成）
 */
export class GptSovitsTtsProvider implements TtsProvider {
  readonly name = "gpt-sovits";
  readonly defaultVoice = "dafeiyu-gpt-sovits";
  readonly speechLangTags = true;
  /** 可切換的情緒名稱（TTS_GSV_EMOTIONS）；沒設定時是空陣列，語音聊天就不會要求語氣標記。 */
  readonly speechEmotions: readonly string[];
  readonly previewLabel = "大肥魚多語聲線（GPT-SoVITS）";

  private readonly emotionsByKey: Map<string, GsvEmotionConfig>;
  private readonly warnedEmotions = new Set<string>();

  private bundlePromise: Promise<GptSovitsWorkerBundle> | null = null;
  private bundle: GptSovitsWorkerBundle | null = null;
  private closed = false;
  private readonly synthQueue: SerialSynthQueue;

  constructor(private readonly options: GptSovitsTtsProviderOptions) {
    this.synthQueue = new SerialSynthQueue(options.config.maxPending);
    const emotions = options.config.emotions ?? [];
    this.speechEmotions = emotions.map((emotion) => emotion.name);
    this.emotionsByKey = new Map(emotions.map((emotion) => [normalizeSpeechEmotionName(emotion.name), emotion]));
  }

  /** 把呼叫端給的情緒名稱對到設定；沒給或不認得時回傳 undefined（用預設語氣），不認得的名稱只警告一次。 */
  private resolveEmotion(name: string | undefined): GsvEmotionConfig | undefined {
    const key = normalizeSpeechEmotionName(name ?? "");
    if (!key) return undefined;
    const emotion = this.emotionsByKey.get(key);
    if (!emotion && !this.warnedEmotions.has(key) && this.warnedEmotions.size < 32) {
      this.warnedEmotions.add(key);
      this.log(`不認得的情緒「${key.slice(0, 16)}」，改用預設語氣`);
    }
    return emotion;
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
    // 情緒清單寫成暫存檔交給 worker（路徑可能含空白或非 ASCII 字元，不走命令列）
    let emotionsFile: string | undefined;
    const emotions = [...this.emotionsByKey.values()];
    if (emotions.length > 0) {
      emotionsFile = path.join(workDir, GSV_EMOTIONS_FILE_NAME);
      await writeFile(emotionsFile, JSON.stringify(buildGsvEmotionsFile(emotions)), "utf8");
    }
    const worker = new NdjsonPythonWorker(
      "gpt-sovits",
      cfg.python,
      path.join(PROJECT_ROOT, "scripts", "tts", "gpt_sovits_worker.py"),
      buildGptSovitsWorkerArgs(cfg, readingsPath, workDir, emotionsFile),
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
    const emotion = this.resolveEmotion(opts.emotion);
    const spans = buildGsvSpans(segments);
    const singleShot = spans.length > 1 && this.options.config.mixedLang === "single";

    return this.enqueue(async () => {
      if (signal?.aborted) throw makeAbortError();
      const bundle = await this.getBundle();
      await bundle.worker.ensureReady(signal);
      if (signal?.aborted) throw makeAbortError();

      const workDir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-tts-job-"));
      try {
        if (singleShot) {
          try {
            const pcm = await this.synthesizeSingleShot(bundle, workDir, spans, emotion, signal);
            if (signal?.aborted) throw makeAbortError();
            return concatPcmSegmentsWithGap([pcm], 0);
          } catch (error) {
            // 取消、逾時（worker 已重設）與關閉照常往外拋；其餘失敗退回逐段合成，這一句仍念得出來
            const name = error instanceof Error ? error.name : "";
            if (signal?.aborted || this.closed || name === "AbortError" || name === "TimeoutError") throw error;
            this.log(
              `一次念完失敗，這一句改用分段合成：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        const pcmParts: Buffer[] = [];
        for (let i = 0; i < segments.length; i++) {
          if (signal?.aborted) throw makeAbortError();
          const pcm = await this.synthesizeSegment(bundle, workDir, i, segments[i]!, emotion, signal);
          if (signal?.aborted) throw makeAbortError();
          if (pcm.length > 0) pcmParts.push(pcm);
        }
        if (signal?.aborted) throw makeAbortError();
        // 只有真的有語言切換的句子才修接縫的靜音；單一語言被長度上限切開的多段照原本的方式相接
        return spans.length > 1
          ? concatPcmSegmentsTrimmed(pcmParts, MIXED_SEGMENT_GAP_MS)
          : concatPcmSegmentsWithGap(pcmParts, SAME_LANG_SEGMENT_GAP_MS);
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }, signal);
  }

  /** 送一個合成請求給 worker 並讀回 PCM；label 是日誌行的開頭（哪一段、什麼語言）。 */
  private async requestSynthesis(
    bundle: GptSovitsWorkerBundle,
    outPcm: string,
    label: string,
    fields: Record<string, unknown>,
    emotion: GsvEmotionConfig | undefined,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const cfg = this.options.config;
    const res = await bundle.worker.request(
      {
        cmd: "synthesize",
        ...fields,
        seed: cfg.seed,
        // 語速不會從參考音帶過來，所以每種情緒可以有自己的倍率
        speed: emotion?.speed ?? cfg.speed,
        ...(cfg.topK !== undefined ? { topK: cfg.topK } : {}),
        ...(cfg.topP !== undefined ? { topP: cfg.topP } : {}),
        ...(cfg.temperature !== undefined ? { temperature: cfg.temperature } : {}),
        ...(cfg.repetitionPenalty !== undefined ? { repetitionPenalty: cfg.repetitionPenalty } : {}),
        ...(cfg.clarityEq !== undefined ? { clarityEq: cfg.clarityEq } : {}),
        ...(cfg.clarityEqProfile ? { clarityEqProfile: cfg.clarityEqProfile } : {}),
        targetRms: cfg.targetRms,
        outputPcm: outPcm,
        // 預設語氣不帶 emotion 欄位（與未支援情緒前的請求相同）
        ...(emotion ? { emotion: emotion.name } : {}),
      },
      this.options.timeoutMs,
      signal,
    );
    if (signal?.aborted) throw makeAbortError();

    const pcm = await readFile(outPcm);
    if (pcm.length === 0) {
      throw new Error("GPT-SoVITS 未產出有效 PCM 音訊");
    }
    // 正常不會發生（名稱已先對過設定）：worker 回報用的不是要求的情緒，代表它退回了預設語氣
    if (emotion && typeof res.emotion === "string" && res.emotion !== emotion.name) {
      this.log(`worker 沒有套用情緒「${emotion.name}」，這一段改用「${res.emotion}」語氣`);
    }
    // 有設定情緒時，日誌多一格標出實際用的語氣（worker 回報的為準）
    const emotionLabel =
      this.speechEmotions.length > 0 ? `[${res.emotion ?? emotion?.name ?? "預設"}]` : "";
    const phoneNote = typeof res.phoneCount === "number" ? `｜音素=${res.phoneCount}` : "";
    const switchNote =
      typeof res.refSwitchMs === "number"
        ? `｜換語氣=${res.refSwitchMs}ms${res.refCacheHit === false ? "（快取未命中）" : ""}`
        : "";
    this.log(
      `${label}${emotionLabel} 合成=${res.elapsedSeconds ?? "?"}s｜音長=${res.audioSeconds ?? "?"}s｜顯存尖峰=${res.vramPeakMb ?? "?"} MB${phoneNote}${switchNote}`,
    );
    return pcm;
  }

  /** 多語句子一次念完：整句只送 worker 一次，各段的語言由 spans 指定（不經官方的自動語言偵測）。 */
  private async synthesizeSingleShot(
    bundle: GptSovitsWorkerBundle,
    workDir: string,
    spans: GsvSpan[],
    emotion: GsvEmotionConfig | undefined,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return this.requestSynthesis(
      bundle,
      path.join(workDir, "mixed_out.pcm"),
      `一次念完[${spans.map((span) => span.lang).join("+")}]`,
      // text／lang 是整句文字與第一段的語言；worker 以 spans 為準
      { text: spans.map((span) => span.text).join(""), lang: spans[0]!.lang, spans },
      emotion,
      signal,
    );
  }

  private async synthesizeSegment(
    bundle: GptSovitsWorkerBundle,
    workDir: string,
    index: number,
    seg: MultilingualTtsSegment,
    emotion: GsvEmotionConfig | undefined,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return this.requestSynthesis(
      bundle,
      path.join(workDir, `seg_${index}_out.pcm`),
      `分段[${index + 1}][${seg.lang}]`,
      // 一律明確指定語言：官方 auto 模式會把日文後緊接的中文語氣詞併進日文段而漏念
      { text: seg.ttsText, lang: seg.lang },
      emotion,
      signal,
    );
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
