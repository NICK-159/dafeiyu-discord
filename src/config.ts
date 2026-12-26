import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  SPEECH_EMOTION_DEFAULT_NAMES,
  SPEECH_EMOTION_NAME_RE,
  normalizeSpeechEmotionName,
} from "./core/text.js";
import { toQwen3AsrHotwords, toQwen3AsrLanguage } from "./voice/asr-model.js";

/** 專案根目錄：src/ 與 dist/ 皆位於根目錄下一層，因此 tsx 與 build 後行為一致，且不依賴 cwd。 */
export const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

export const DEFAULT_PERSONA_PATH = "personas/dafeiyu.md";

export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface LlmConfig {
  apiUrl: string;
  model: string;
  /** 選填；設定時以 Bearer 認證送出。 */
  apiKey: string | undefined;
  timeoutMs: number;
  /** LLM 連線池的閒置連線保持時間（毫秒）。 */
  keepAliveMs: number;
  maxOutputTokens: number;
  temperature: number;
  contextTokens: number;
  /** 選填；設定時以 reasoning_effort 送出（none / low / medium / high）。 */
  reasoningEffort: ReasoningEffort | undefined;
  /** 選填；背景輔助任務（記憶整理、RAG 判斷、小日記）的思考強度（留空時若主設定有開思考則自動用 none）。 */
  auxReasoningEffort: ReasoningEffort | undefined;
}

export interface BudgetPercentages {
  /** 本次提問的彈性上限比例（10～80%，短問句只消耗實際字數）。 */
  userMax: number;
  /** 扣完本次提問後，剩餘空間分配給個人記憶、RAG、近期對話的比例（三者總和為 100）。 */
  memory: number;
  archive: number;
  history: number;
}

export const DEFAULT_BUDGET_PERCENTAGES: BudgetPercentages = {
  userMax: 40,
  memory: 30,
  archive: 25,
  history: 45,
};

export type SearchProviderKind = "tavily" | "searxng";

export interface WebSearchConfig {
  provider: SearchProviderKind;
  tavilyApiKey: string | undefined;
  searxngUrl: string | undefined;
  maxResults: number;
  timeoutMs: number;
}

export interface ToolsConfig {
  enabled: boolean;
  search: WebSearchConfig | null;
  reader?: { url: string; key: string };
  threads?: { accessToken: string; maxResults: number; timeoutMs: number };
}

export interface VisionConfig {
  enabled: boolean;
  maxImages: number;
  maxImageBytes: number;
  downloadTimeoutMs: number;
}

export type AsrProviderKind = "gemini-live" | "sherpa" | "sherpa-qwen3" | "openai" | "none";
export type TtsProviderKind = "edge" | "openai" | "fish-rvc" | "gpt-sovits" | "none";

export interface AsrConfig {
  vocabulary?: string[];
  dynamicVocabulary?: boolean;
  provider: AsrProviderKind;
  /** ASR_PROVIDER=sherpa 的 SenseVoice 模型目錄。 */
  modelDir: string;
  /** ASR_PROVIDER=sherpa-qwen3 的 Qwen3-ASR 模型目錄。 */
  qwen3ModelDir: string;
  /** ASR_QWEN3_HOTWORDS 整理後的 Qwen3-ASR 熱詞（半形逗號分隔；空字串表示不使用）。 */
  qwen3Hotwords: string;
  language: string;
  threads: number;
  apiUrl: string | undefined;
  model: string | undefined;
  apiKey: string | undefined;
  timeoutMs: number;
}

/** 可設定專屬 Fish Speech 參考音訊的語言（日後要支援其他語言，只需在此陣列加一個元素）。 */
export const FISH_LANG_REF_LANGUAGES = ["zh", "ja"] as const;
export type FishLangRefLanguage = (typeof FISH_LANG_REF_LANGUAGES)[number];

/** 單一語言的專屬參考音訊與逐字稿（TTS_FISH_REF_AUDIO_<語言>／TTS_FISH_REF_TEXT_<語言>，須成對設定）。 */
export interface FishLangRefConfig {
  lang: FishLangRefLanguage;
  audioPath: string;
  textPath: string;
  /** 是否明確設定了該語言的 TTS_FISH_PITCH_*（音高須隨參考音訊重新量測，未設定時啟動會警告）。 */
  pitchExplicit: boolean;
}

export interface FishRvcTtsConfig {
  fishPython: string;
  fishRepo: string;
  fishCheckpointDir: string;
  /** 預設參考音訊與逐字稿；沒有專屬參考的語言一律使用這一組。 */
  refAudioPath: string;
  refTextPath: string;
  /** 各語言的專屬參考（選填）；未列出的語言退回預設參考。 */
  langRefs: FishLangRefConfig[];
  /** 送進 Fish Speech 前，是否把中文段的台灣語氣詞換成較易唸對的寫法（只影響 TTS 文字）。 */
  twParticles: boolean;
  rvcEnabled: boolean;
  rvcPython: string;
  rvcRepo: string;
  rvcModelPath: string;
  rvcIndexPath: string | undefined;
  rvcSpeakerId: number;
  rvcIndexRate: number;
  rvcF0Method: string;
  rvcRmsMixRate: number;
  rvcProtect: number;
  pitchZh: number;
  pitchEn: number;
  pitchJa: number;
  seed: number;
  device: string;
  maxPending: number;
  startupTimeoutMs: number;
  warmUpOnStart: boolean;
  /** 以 torch.compile 加速 Fish Speech 逐 token 解碼（需 triton；失敗時 worker 自動退回未編譯）。 */
  compile: boolean;
}

/** GPT-SoVITS 可合成的語言（也是參考逐字稿可用的語言）。 */
export const GSV_LANGUAGES = ["zh", "ja", "en"] as const;
export type GsvLanguage = (typeof GSV_LANGUAGES)[number];

/** GPT-SoVITS 官方程式接受的模型版本代碼（大小寫須一致）。 */
export const GSV_VERSIONS = ["v1", "v2", "v3", "v4", "v2Pro", "v2ProPlus", "v5dev", "v5turbo"] as const;
export type GsvVersion = (typeof GSV_VERSIONS)[number];

/**
 * 情緒參考音的音色來源：
 * - self：情緒片段是唯一的參考音（語氣與音色都來自它）。
 * - anchor：情緒片段只給語氣，音色只用預設參考音（鎖音色）。
 * - blend：音色取情緒片段與預設參考音的平均（各半）。
 */
export const GSV_EMOTION_MODES = ["self", "anchor", "blend"] as const;
export type GsvEmotionMode = (typeof GSV_EMOTION_MODES)[number];
/** anchor／blend 要把語氣與音色拆開給，只有不經聲碼器的版本做得到。 */
export const GSV_EMOTION_SPLIT_VERSIONS: readonly GsvVersion[] = ["v1", "v2", "v2Pro", "v2ProPlus"];
export const GSV_MAX_EMOTIONS = 12;

export interface GsvEmotionConfig {
  /** 情緒名稱：主模型在 [tone:名稱] 標記裡寫的就是它。 */
  name: string;
  /** 情緒參考音訊（3～10 秒）與其逐字稿。 */
  refAudioPath: string;
  refTextPath: string;
  mode: GsvEmotionMode;
  /** 這個情緒專用的語速倍率；未設定時沿用 TTS_GSV_SPEED。 */
  speed: number | undefined;
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 解析 TTS_GSV_EMOTIONS：以分號（或換行）分隔多個情緒，每個情緒寫成
 * 「名稱=參考音路徑[,text=逐字稿路徑][,mode=self|anchor|blend][,speed=倍率]」。
 * 逐字稿預設是參考音同名的 .txt；mode 預設用 defaultMode；speed 預設沿用 TTS_GSV_SPEED。
 * 格式錯誤、名稱重複（繁簡、全半形、大小寫視為相同）、檔案不存在都拋出指名是哪一個情緒的 ConfigError。空字串回傳空陣列。
 * options.checkFiles 為 false 時不檢查檔案是否存在（語音功能停用時用，與其他必填項的處理一致）。
 */
export function parseGsvEmotions(
  raw: string | undefined,
  defaultMode: GsvEmotionMode = "self",
  resolvePath: (value: string) => string = (value) => resolvePersonaPath(value),
  options: { checkFiles?: boolean } = {},
): GsvEmotionConfig[] {
  const checkFiles = options.checkFiles !== false;
  const entries = (raw ?? "")
    .split(/[;\r\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const fail = (message: string): never => {
    throw new ConfigError(`TTS_GSV_EMOTIONS ${message}`);
  };
  if (entries.length > GSV_MAX_EMOTIONS) fail(`最多只能設定 ${GSV_MAX_EMOTIONS} 個情緒`);

  const reserved = new Set(SPEECH_EMOTION_DEFAULT_NAMES.map(normalizeSpeechEmotionName));
  const seen = new Map<string, string>();
  const emotions: GsvEmotionConfig[] = [];
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) fail(`的「${entry}」格式錯誤：每個情緒要寫成 名稱=參考音路徑`);
    const name = entry.slice(0, eq).trim();
    const label = `的情緒「${name}」`;
    if (!SPEECH_EMOTION_NAME_RE.test(name)) {
      fail(`的情緒名稱「${name}」格式錯誤：只能用 1～16 個文字、數字、底線或連字號`);
    }
    const key = normalizeSpeechEmotionName(name);
    if (reserved.has(key)) {
      fail(`${label}是保留名稱（${SPEECH_EMOTION_DEFAULT_NAMES.join("、")} 代表預設語氣），請換一個名稱`);
    }
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      fail(
        earlier === name
          ? `${label}重複設定`
          : `${label}與「${earlier}」重複設定（繁簡、全半形、大小寫不同仍視為同一個名稱）`,
      );
    }
    seen.set(key, name);

    const [audioRaw = "", ...optionParts] = entry
      .slice(eq + 1)
      .split(",")
      .map((part) => part.trim());
    if (!audioRaw) fail(`${label}沒有寫參考音路徑`);
    if (audioRaw.includes("=")) {
      fail(`${label}的第一個欄位必須是參考音路徑（選項要寫在路徑後面；路徑不可含等號）`);
    }
    let textRaw: string | undefined;
    let mode: GsvEmotionMode = defaultMode;
    let speed: number | undefined;
    for (const part of optionParts) {
      if (!part) continue;
      const optEq = part.indexOf("=");
      const optKey = (optEq > 0 ? part.slice(0, optEq) : part).trim().toLowerCase();
      const optValue = optEq > 0 ? part.slice(optEq + 1).trim() : "";
      if (optEq <= 0 || !optValue) fail(`${label}的選項「${part}」格式錯誤：要寫成 選項=值`);
      if (optKey === "text") {
        textRaw = optValue;
      } else if (optKey === "mode") {
        const found = GSV_EMOTION_MODES.find((item) => item === optValue.toLowerCase());
        if (!found) fail(`${label}的 mode 只支援 ${GSV_EMOTION_MODES.join("、")}`);
        mode = found!;
      } else if (optKey === "speed") {
        const value = /^\d+(\.\d+)?$/.test(optValue) ? Number(optValue) : Number.NaN;
        if (!(value >= 0.5 && value <= 2)) fail(`${label}的 speed 必須是介於 0.5 與 2 之間的數字`);
        speed = value;
      } else {
        fail(`${label}有不認得的選項「${optKey}」（可用：text、mode、speed）`);
      }
    }

    const refAudioPath = resolvePath(audioRaw);
    const refTextPath = textRaw
      ? resolvePath(textRaw)
      : path.join(path.dirname(refAudioPath), `${path.basename(refAudioPath, path.extname(refAudioPath))}.txt`);
    if (checkFiles && !isFile(refAudioPath)) fail(`${label}找不到參考音訊：${refAudioPath}`);
    if (checkFiles && !isFile(refTextPath)) {
      fail(
        `${label}找不到逐字稿：${refTextPath}${textRaw ? "" : "（預設找參考音同名的 .txt，可用 text=路徑 另外指定）"}`,
      );
    }
    emotions.push({ name, refAudioPath, refTextPath, mode, speed });
  }
  return emotions;
}

/**
 * 一句話裡有多段語言（中日、中英混合）時的合成方式：
 * - single：整句送 worker 一次，各段語言由我們指定，一次推論念完（失敗時自動退回 segments）。
 * - segments：逐段分開合成，修掉每段頭尾的空白後接起來。
 */
export const GSV_MIXED_LANG_MODES = ["single", "segments"] as const;
export type GsvMixedLangMode = (typeof GSV_MIXED_LANG_MODES)[number];

export const GSV_CLARITY_EQ_PROFILES = [
  "v1",
  "claude",
  "claude-noshelf",
  "natural",
  "natural-noshelf",
] as const;
export type GsvClarityEqProfile = (typeof GSV_CLARITY_EQ_PROFILES)[number];

export interface GptSovitsTtsConfig {
  /** GPT-SoVITS 專用 Python 直譯器。 */
  python: string;
  /** GPT-SoVITS 原始碼目錄（內含 GPT_SoVITS 資料夾與預訓練模型）。 */
  repo: string;
  version: GsvVersion;
  /** 參考音訊（3～10 秒）與其逐字稿。 */
  refAudioPath: string;
  refTextPath: string;
  refLang: GsvLanguage;
  /** 自訂讀音表路徑；未設定時使用內建的 scripts/tts/gsv-readings.zh-tw.json。 */
  readingsPath: string | undefined;
  device: string;
  seed: number;
  /** 語速倍率（1.0 為原速）。 */
  speed: number;
  /** 語意取樣參數（調低可降低吞音與字音飄移，預設沿用官方 15 / 1 / 1 / 1.35）。 */
  topK?: number;
  topP?: number;
  temperature?: number;
  repetitionPenalty?: number;
  /** 語音清晰度等化（EQ）強度（0～1；0 表示關閉）與曲線。 */
  clarityEq?: number;
  clarityEqProfile?: GsvClarityEqProfile;
  /** 可切換的情緒參考音（TTS_GSV_EMOTIONS）；空陣列表示只用預設參考音，行為與未支援情緒前相同。 */
  emotions: GsvEmotionConfig[];
  /** 多語句子的合成方式（TTS_GSV_MIXED_LANG）；單一語言的句子不受影響。 */
  mixedLang: GsvMixedLangMode;
  /** 中文輕聲「的」後候選停頓修正，未指定時啟用。 */
  pauseRepair?: boolean;
  /** 輸出音量目標（有聲音框的 RMS，0～0.5）；0 表示不調整音量。 */
  targetRms: number;
  maxPending: number;
  startupTimeoutMs: number;
  warmUpOnStart: boolean;
}

export interface TtsConfig {
  provider: TtsProviderKind;
  voice: string;
  rate: string;
  pitch: string;
  apiUrl: string | undefined;
  model: string | undefined;
  apiKey: string | undefined;
  timeoutMs: number;
  fishRvc: FishRvcTtsConfig | undefined;
  gptSovits: GptSovitsTtsConfig | undefined;
}

export interface VoiceConfig {
  enabled: boolean;
  singingConfig?: string;
  silenceMs: number;
  vadModel?: string;
  maxSegmentSec: number;
  wakeWords: string[];
  asr: AsrConfig;
  tts: TtsConfig;
}

export interface VtsConfig {
  enabled: boolean;
  wsUrl: string;
  tokenPath: string;
  idleMotion: boolean;
  lipSyncGain: number;
  /** 切換表情後自動淡出恢復預設的毫秒數（0 為不自動恢復）。 */
  expressionAutoResetMs: number;
  /** 是否自動探索目前模型的全部表情與動作快捷鍵並注入系統提示詞（預設 true）。 */
  autoDiscover: boolean;
  /** 黑名單關鍵字（繁簡自動正規化），符合名稱的表情或快捷鍵不暴露給模型也禁止觸發。 */
  excludeActions: string[];
  expressions: Record<string, string>;
}

export interface OverlayConfig {
  enabled: boolean;
  host: string;
  port: number;
  fadeMs: number;
}

/** 判斷綁定主機是否為本機 loopback（127.0.0.0/8、::1、localhost）。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (normalized === "localhost" || normalized === "::1") return true;
  const v4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

export interface ActivityConfig {
  enabled: boolean;
  host: string;
  port: number;
  fadeMs: number;
  clientId: string;
  clientSecret: string;
  modelDir: string | undefined;
  vendorDir: string;
  strictVoiceCheck: boolean;
  allowDevPreview: boolean;
}

export interface LivenessConfig {
  burstReply: boolean;
  reactionsEnabled: boolean;
  presenceEnabled: boolean;
  moodEnabled: boolean;
  diaryEnabled: boolean;
  followupEnabled: boolean;
  followupCooldownMs: number;
  nameTriggerWords: string[];
  nameTriggerCooldownMs: number;
}

export interface AppConfig {
  llm: LlmConfig;
  personaPath: string;
  historyMaxMessages: number;
  /** 是否採用利於 LLM 端點對話快取的「逐字稿追加」版面（false 完全回到舊順序）。 */
  promptCacheLayout: boolean;
  mastraBot: boolean;
  mastraWorkingMemory: boolean;
  mastraTraceContent: boolean;
  queueMaxPending: number;
  convertToTraditional: boolean;
  budgetPercentages: BudgetPercentages;
  dbPath: string;
  memory: {
    enabled: boolean;
    autoExtract: boolean;
    autoReplay: boolean;
    autoExtractConcurrency: number;
    ttlDays: number;
    maxFactsPerOwner: number;
    maxKeyChars: number;
    maxValueChars: number;
  };
  archive: { enabled: boolean; maxBackfill: number };
  tools: ToolsConfig;
  vision: VisionConfig;
  voice: VoiceConfig;
  vts: VtsConfig;
  overlay: OverlayConfig;
  activity: ActivityConfig;
  liveness: LivenessConfig;
}

export type CommandChannelMode = "blacklist" | "whitelist";

export interface CommandChannelPolicy {
  mode: CommandChannelMode;
  channels: ReadonlySet<string>;
}

export interface DiscordConfig {
  token: string;
  activityAwarenessEnabled: boolean;
  /** 允許自動同步歷史、抽取記憶與撰寫小日記的頻道清單（空代表不自動存檔任何頻道）。 */
  memoryChannels: ReadonlySet<string>;
  /** 若由舊版 ALLOWED_CHANNELS 向下相容載入則為 true，供啟動時提示改名。 */
  usedLegacyAllowedChannels: boolean;
  /** 斜線指令的頻道黑／白名單策略（預設 blacklist + 空集合 = 所有看得到的頻道皆可用）。 */
  commandChannels: CommandChannelPolicy;
  userCooldownMs: number;
}

/** 從專案根目錄載入 .env；既有的環境變數優先，不會被覆蓋。 */
export function loadEnv(): void {
  dotenv.config({ path: path.join(PROJECT_ROOT, ".env"), quiet: true });
}

function readInt(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} 必須是整數`);
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ConfigError(`${name} 必須介於 ${min} 與 ${max} 之間`);
  }
  return value;
}

function readFloat(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new ConfigError(`${name} 必須是數字`);
  const value = Number(raw);
  if (value < min || value > max) {
    throw new ConfigError(`${name} 必須介於 ${min} 與 ${max} 之間`);
  }
  return value;
}

function readBool(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new ConfigError(`${name} 必須是 true 或 false`);
}

export function resolvePersonaPath(personaPath: string, root: string = PROJECT_ROOT): string {
  return path.isAbsolute(personaPath) ? personaPath : path.resolve(root, personaPath);
}

function parseHttpUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${name} 不是有效的 URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${name} 只支援 http 或 https`);
  }
  return raw;
}

function loadToolsConfig(env: Env): ToolsConfig {
  const enabled = readBool(env, "TOOLS_ENABLED", true);
  const rawProvider = env.SEARCH_PROVIDER?.trim().toLowerCase() ?? "";
  const accessToken = enabled && env.THREADS_ACCESS_TOKEN?.trim();
  const url = enabled && env.THREADS_READER_URL?.trim();
  const key = env.THREADS_READER_KEY?.trim();
  if (url && (!/^http:\/\/(127\.0\.0\.1|threads-reader):8787$/.test(url) || !key || !/^[a-zA-Z0-9_-]{32,128}$/.test(key))) {
    throw new ConfigError("請確認 THREADS_READER_URL 為本機或內部服務，並設定 THREADS_READER_KEY");
  }
  if (!rawProvider && !accessToken && !url) {
    return { enabled, search: null };
  }
  if (rawProvider && rawProvider !== "tavily" && rawProvider !== "searxng") {
    throw new ConfigError("SEARCH_PROVIDER 只支援 tavily 或 searxng（留空可停用聯網搜尋）");
  }
  if (!enabled) {
    return { enabled: false, search: null };
  }

  const maxResults = readInt(env, "SEARCH_MAX_RESULTS", 4, 1, 8);
  const timeoutMs = readInt(env, "SEARCH_TIMEOUT_MS", 15000, 1000, 60000);

  const base = url && key ? { enabled, reader: { url, key } } : accessToken
    ? { enabled, threads: { accessToken, maxResults, timeoutMs } }
    : { enabled };
  if (!rawProvider) return { ...base, search: null };

  if (rawProvider === "tavily") {
    const tavilyApiKey = env.TAVILY_API_KEY?.trim();
    if (!tavilyApiKey) {
      throw new ConfigError("SEARCH_PROVIDER=tavily 時必須設定 TAVILY_API_KEY");
    }
    return {
      ...base,
      search: {
        provider: "tavily",
        tavilyApiKey,
        searxngUrl: undefined,
        maxResults,
        timeoutMs,
      },
    };
  }

  const rawSearxngUrl = env.SEARXNG_URL?.trim();
  if (!rawSearxngUrl) {
    throw new ConfigError("SEARCH_PROVIDER=searxng 時必須設定 SEARXNG_URL");
  }
  return {
    ...base,
    search: {
      provider: "searxng",
      tavilyApiKey: undefined,
      searxngUrl: parseHttpUrl(rawSearxngUrl, "SEARXNG_URL"),
      maxResults,
      timeoutMs,
    },
  };
}

function loadVoiceConfig(env: Env): VoiceConfig {
  const enabled = readBool(env, "VOICE_ENABLED", false);
  const silenceMs = readInt(env, "VOICE_SILENCE_MS", 1000, 200, 5000);
  const maxSegmentSec = readInt(env, "VOICE_MAX_SEGMENT_SEC", 30, 5, 120);
  const wakeWords = (env.VOICE_WAKE_WORDS ?? "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const rawAsr = (env.ASR_PROVIDER?.trim().toLowerCase() || "sherpa") as string;
  if (rawAsr === "gemini-live" && !env.GEMINI_API_KEY?.trim()) throw new ConfigError("gemini-live 需要 GEMINI_API_KEY");
  const vocabulary = [...new Set((env.GEMINI_ASR_CUSTOM_VOCABULARY ?? "大肥魚,Discord").split(/[,，]/).map(s => s.trim()).filter(Boolean))];
  if (rawAsr === "gemini-live" && vocabulary.length > 1000) throw new ConfigError("Gemini 自訂詞彙上限為 1000 個");
  if (rawAsr !== "gemini-live" && rawAsr !== "sherpa" && rawAsr !== "sherpa-qwen3" && rawAsr !== "openai" && rawAsr !== "none") {
    throw new ConfigError("ASR_PROVIDER 只支援 gemini-live、sherpa、sherpa-qwen3、openai 或 none");
  }
  // Qwen3-ASR 會自動偵測語言，未設定時不指定；其他來源維持預設 zh
  const asrLanguage = env.ASR_LANGUAGE?.trim() || (rawAsr === "sherpa-qwen3" ? "auto" : "zh");
  if (rawAsr === "sherpa-qwen3") {
    try {
      toQwen3AsrLanguage(asrLanguage);
    } catch (error) {
      throw new ConfigError(`ASR_LANGUAGE 設定錯誤：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const asrApiUrlRaw = env.ASR_API_URL?.trim();
  const asrModel = env.ASR_MODEL?.trim();
  if (enabled && rawAsr === "openai") {
    if (!asrApiUrlRaw) throw new ConfigError("ASR_PROVIDER=openai 時必須設定 ASR_API_URL");
    if (!asrModel) throw new ConfigError("ASR_PROVIDER=openai 時必須設定 ASR_MODEL");
  }
  const asrApiUrl = asrApiUrlRaw ? parseHttpUrl(asrApiUrlRaw, "ASR_API_URL") : undefined;

  const rawTts = (env.TTS_PROVIDER?.trim().toLowerCase() || "edge") as string;
  if (
    rawTts !== "edge" &&
    rawTts !== "openai" &&
    rawTts !== "fish-rvc" &&
    rawTts !== "gpt-sovits" &&
    rawTts !== "none"
  ) {
    throw new ConfigError("TTS_PROVIDER 只支援 edge、openai、fish-rvc、gpt-sovits 或 none");
  }
  const ttsApiUrlRaw = env.TTS_API_URL?.trim();
  const ttsModel = env.TTS_MODEL?.trim();
  if (enabled && rawTts === "openai") {
    if (!ttsApiUrlRaw) throw new ConfigError("TTS_PROVIDER=openai 時必須設定 TTS_API_URL");
    if (!ttsModel) throw new ConfigError("TTS_PROVIDER=openai 時必須設定 TTS_MODEL");
  }
  const ttsApiUrl = ttsApiUrlRaw ? parseHttpUrl(ttsApiUrlRaw, "TTS_API_URL") : undefined;

  let fishRvc: FishRvcTtsConfig | undefined;
  if (rawTts === "fish-rvc") {
    const fishPythonRaw = env.TTS_FISH_PYTHON?.trim();
    const fishRepoRaw = env.TTS_FISH_REPO?.trim();
    const fishCheckpointRaw = env.TTS_FISH_CHECKPOINT_DIR?.trim();
    const refAudioRaw = env.TTS_FISH_REF_AUDIO?.trim();
    const refTextRaw = env.TTS_FISH_REF_TEXT?.trim();
    const rvcEnabled = readBool(env, "TTS_FISH_RVC_ENABLED", true);
    const rvcPythonRaw = env.TTS_RVC_PYTHON?.trim();
    const rvcRepoRaw = env.TTS_RVC_REPO?.trim();
    const rvcModelRaw = env.TTS_RVC_MODEL?.trim();
    const rvcIndexRaw = env.TTS_RVC_INDEX?.trim();

    if (enabled) {
      if (!fishPythonRaw) throw new ConfigError("TTS_PROVIDER=fish-rvc 時必須設定 TTS_FISH_PYTHON");
      if (!fishRepoRaw) throw new ConfigError("TTS_PROVIDER=fish-rvc 時必須設定 TTS_FISH_REPO");
      if (!fishCheckpointRaw) {
        throw new ConfigError("TTS_PROVIDER=fish-rvc 時必須設定 TTS_FISH_CHECKPOINT_DIR");
      }
      if (!refAudioRaw) throw new ConfigError("TTS_PROVIDER=fish-rvc 時必須設定 TTS_FISH_REF_AUDIO");
      if (!refTextRaw) throw new ConfigError("TTS_PROVIDER=fish-rvc 時必須設定 TTS_FISH_REF_TEXT");
      if (rvcEnabled) {
        if (!rvcPythonRaw) throw new ConfigError("啟用 RVC 時必須設定 TTS_RVC_PYTHON");
        if (!rvcRepoRaw) throw new ConfigError("啟用 RVC 時必須設定 TTS_RVC_REPO");
        if (!rvcModelRaw) throw new ConfigError("啟用 RVC 時必須設定 TTS_RVC_MODEL");
      }
    }

    const rvcF0Method = env.TTS_RVC_F0_METHOD?.trim() || "rmvpe";
    const deviceRaw = (env.TTS_FISH_DEVICE?.trim().toLowerCase() || "cuda") as string;
    if (deviceRaw !== "cuda" && deviceRaw !== "cpu") {
      throw new ConfigError("TTS_FISH_DEVICE 只支援 cuda 或 cpu");
    }

    const langRefs: FishLangRefConfig[] = [];
    for (const lang of FISH_LANG_REF_LANGUAGES) {
      const suffix = lang.toUpperCase();
      const audioName = `TTS_FISH_REF_AUDIO_${suffix}`;
      const textName = `TTS_FISH_REF_TEXT_${suffix}`;
      const audioRaw = env[audioName]?.trim();
      const textRaw = env[textName]?.trim();
      if (!audioRaw && !textRaw) continue;
      if (!audioRaw || !textRaw) {
        throw new ConfigError(`${audioName} 與 ${textName} 必須成對設定（或同時留空）`);
      }
      langRefs.push({
        lang,
        audioPath: resolvePersonaPath(audioRaw),
        textPath: resolvePersonaPath(textRaw),
        pitchExplicit: Boolean(env[`TTS_FISH_PITCH_${suffix}`]?.trim()),
      });
    }

    const fishCompile = readBool(env, "TTS_FISH_COMPILE", false);
    // 首次編譯（無快取）可能需要一分鐘以上；未明確設定啟動逾時時改用上限值。
    const defaultStartupTimeoutMs = fishCompile ? 300000 : 120000;

    if (fishPythonRaw && fishRepoRaw && fishCheckpointRaw && refAudioRaw && refTextRaw) {
      fishRvc = {
        fishPython: resolvePersonaPath(fishPythonRaw),
        fishRepo: resolvePersonaPath(fishRepoRaw),
        fishCheckpointDir: resolvePersonaPath(fishCheckpointRaw),
        refAudioPath: resolvePersonaPath(refAudioRaw),
        refTextPath: resolvePersonaPath(refTextRaw),
        langRefs,
        twParticles: readBool(env, "TTS_FISH_TW_PARTICLES", false),
        rvcEnabled,
        rvcPython: rvcPythonRaw ? resolvePersonaPath(rvcPythonRaw) : "",
        rvcRepo: rvcRepoRaw ? resolvePersonaPath(rvcRepoRaw) : "",
        rvcModelPath: rvcModelRaw ? resolvePersonaPath(rvcModelRaw) : "",
        rvcIndexPath: rvcIndexRaw ? resolvePersonaPath(rvcIndexRaw) : undefined,
        rvcSpeakerId: readInt(env, "TTS_RVC_SPEAKER_ID", 0, 0, 100),
        rvcIndexRate: readFloat(env, "TTS_RVC_INDEX_RATE", 0.25, 0, 1),
        rvcF0Method,
        rvcRmsMixRate: readFloat(env, "TTS_RVC_RMS_MIX_RATE", 0.25, 0, 1),
        rvcProtect: readFloat(env, "TTS_RVC_PROTECT", 0.33, 0, 0.5),
        pitchZh: readInt(env, "TTS_FISH_PITCH_ZH", 0, -24, 24),
        pitchEn: readInt(env, "TTS_FISH_PITCH_EN", 4, -24, 24),
        pitchJa: readInt(env, "TTS_FISH_PITCH_JA", 6, -24, 24),
        seed: readInt(env, "TTS_FISH_SEED", 42, 0, 2147483647),
        device: deviceRaw,
        maxPending: readInt(env, "TTS_FISH_MAX_PENDING", 6, 1, 32),
        startupTimeoutMs: readInt(
          env,
          "TTS_FISH_STARTUP_TIMEOUT_MS",
          defaultStartupTimeoutMs,
          10000,
          300000,
        ),
        warmUpOnStart: readBool(env, "TTS_FISH_WARMUP", false),
        compile: fishCompile,
      };
    }
  }

  let gptSovits: GptSovitsTtsConfig | undefined;
  if (rawTts === "gpt-sovits") {
    const pythonRaw = env.TTS_GSV_PYTHON?.trim();
    const repoRaw = env.TTS_GSV_REPO?.trim();
    const refAudioRaw = env.TTS_GSV_REF_AUDIO?.trim();
    const refTextRaw = env.TTS_GSV_REF_TEXT?.trim();
    const readingsRaw = env.TTS_GSV_READINGS?.trim();

    if (enabled) {
      if (!pythonRaw) throw new ConfigError("TTS_PROVIDER=gpt-sovits 時必須設定 TTS_GSV_PYTHON");
      if (!repoRaw) throw new ConfigError("TTS_PROVIDER=gpt-sovits 時必須設定 TTS_GSV_REPO");
      if (!refAudioRaw) throw new ConfigError("TTS_PROVIDER=gpt-sovits 時必須設定 TTS_GSV_REF_AUDIO");
      if (!refTextRaw) throw new ConfigError("TTS_PROVIDER=gpt-sovits 時必須設定 TTS_GSV_REF_TEXT");
    }

    const versionRaw = env.TTS_GSV_VERSION?.trim() || "v2ProPlus";
    const version = GSV_VERSIONS.find((v) => v === versionRaw);
    if (!version) {
      throw new ConfigError(`TTS_GSV_VERSION 只支援 ${GSV_VERSIONS.join("、")}（大小寫須一致）`);
    }
    const refLangRaw = env.TTS_GSV_REF_LANG?.trim().toLowerCase() || "zh";
    const refLang = GSV_LANGUAGES.find((lang) => lang === refLangRaw);
    if (!refLang) {
      throw new ConfigError(`TTS_GSV_REF_LANG 只支援 ${GSV_LANGUAGES.join("、")}`);
    }
    const gsvDeviceRaw = (env.TTS_GSV_DEVICE?.trim().toLowerCase() || "cuda") as string;
    if (gsvDeviceRaw !== "cuda" && gsvDeviceRaw !== "cpu") {
      throw new ConfigError("TTS_GSV_DEVICE 只支援 cuda 或 cpu");
    }

    const emotionModeRaw = env.TTS_GSV_EMOTION_MODE?.trim().toLowerCase() || "self";
    const emotionMode = GSV_EMOTION_MODES.find((mode) => mode === emotionModeRaw);
    if (!emotionMode) {
      throw new ConfigError(`TTS_GSV_EMOTION_MODE 只支援 ${GSV_EMOTION_MODES.join("、")}`);
    }
    // 語音停用時只檢查寫法，不要求情緒參考音檔案已經存在（與上面的必填項相同）
    const emotions = parseGsvEmotions(env.TTS_GSV_EMOTIONS, emotionMode, undefined, { checkFiles: enabled });
    const splitEmotion = emotions.find((emotion) => emotion.mode !== "self");
    if (splitEmotion && !GSV_EMOTION_SPLIT_VERSIONS.includes(version)) {
      throw new ConfigError(
        `TTS_GSV_EMOTIONS 的情緒「${splitEmotion.name}」用了 mode=${splitEmotion.mode}，但 ${version} 只支援 mode=self（anchor、blend 僅支援 ${GSV_EMOTION_SPLIT_VERSIONS.join("、")}）`,
      );
    }

    const mixedLangRaw = env.TTS_GSV_MIXED_LANG?.trim().toLowerCase() || "single";
    const mixedLang = GSV_MIXED_LANG_MODES.find((mode) => mode === mixedLangRaw);
    if (!mixedLang) {
      throw new ConfigError(`TTS_GSV_MIXED_LANG 只支援 ${GSV_MIXED_LANG_MODES.join("、")}`);
    }

    if (pythonRaw && repoRaw && refAudioRaw && refTextRaw) {
      const topK = readInt(env, "TTS_GSV_TOP_K", 15, 1, 100);
      const topP = readFloat(env, "TTS_GSV_TOP_P", 1, 0.05, 1);
      const temperature = readFloat(env, "TTS_GSV_TEMPERATURE", 1, 0.05, 2);
      const repetitionPenalty = readFloat(env, "TTS_GSV_REPETITION_PENALTY", 1.35, 1, 2);
      const clarityEq = readFloat(env, "TTS_GSV_CLARITY_EQ", 0, 0, 1);
      const clarityEqProfileRaw = env.TTS_GSV_CLARITY_EQ_PROFILE?.trim().toLowerCase() || "v1";
      const clarityEqProfile = GSV_CLARITY_EQ_PROFILES.find((p) => p === clarityEqProfileRaw);
      if (!clarityEqProfile) {
        throw new ConfigError(
          `TTS_GSV_CLARITY_EQ_PROFILE 只支援 ${GSV_CLARITY_EQ_PROFILES.join("、")}`,
        );
      }

      gptSovits = {
        python: resolvePersonaPath(pythonRaw),
        repo: resolvePersonaPath(repoRaw),
        version,
        refAudioPath: resolvePersonaPath(refAudioRaw),
        refTextPath: resolvePersonaPath(refTextRaw),
        refLang,
        readingsPath: readingsRaw ? resolvePersonaPath(readingsRaw) : undefined,
        device: gsvDeviceRaw,
        seed: readInt(env, "TTS_GSV_SEED", 42, 0, 2147483647),
        speed: readFloat(env, "TTS_GSV_SPEED", 1.0, 0.5, 2),
        topK,
        topP,
        temperature,
        repetitionPenalty,
        clarityEq,
        clarityEqProfile,
        emotions,
        mixedLang,
        pauseRepair: readBool(env, "TTS_GSV_PAUSE_REPAIR", true),
        targetRms: readFloat(env, "TTS_GSV_TARGET_RMS", 0.1, 0, 0.5),
        maxPending: readInt(env, "TTS_GSV_MAX_PENDING", 6, 1, 32),
        startupTimeoutMs: readInt(env, "TTS_GSV_STARTUP_TIMEOUT_MS", 120000, 10000, 300000),
        warmUpOnStart: readBool(env, "TTS_GSV_WARMUP", false),
      };
    }
  }

  const defaultTtsTimeoutMs = rawTts === "fish-rvc" || rawTts === "gpt-sovits" ? 45000 : 15000;

  return {
    enabled,
    silenceMs,
    vadModel: readBool(env, "VOICE_DYNAMIC_ENDPOINT", false)
      ? env.VOICE_VAD_MODEL?.trim() || path.join(env.LOCALAPPDATA || "data/models", "Dafeiyu", "silero_vad.onnx")
      : undefined,
    maxSegmentSec,
    wakeWords,
    singingConfig: resolvePersonaPath(env.VOICE_SINGING_CONFIG?.trim() || "data/singing/config.json"),
    asr: {
      provider: rawAsr,
      modelDir: resolvePersonaPath(env.ASR_MODEL_DIR?.trim() || "data/models/sense-voice"),
      qwen3ModelDir: resolvePersonaPath(env.ASR_QWEN3_MODEL_DIR?.trim() || "data/models/qwen3-asr-0.6b"),
      qwen3Hotwords: toQwen3AsrHotwords(env.ASR_QWEN3_HOTWORDS),
      language: asrLanguage,
      threads: readInt(env, "ASR_THREADS", 4, 1, 16),
      apiUrl: asrApiUrl,
      model: asrModel || undefined,
      apiKey: rawAsr === "gemini-live" ? env.GEMINI_API_KEY?.trim() : env.ASR_API_KEY?.trim() || undefined,
      vocabulary,
      dynamicVocabulary: rawAsr === "gemini-live" && readBool(env, "GEMINI_ASR_DYNAMIC_VOCABULARY", true),
      timeoutMs: readInt(env, "ASR_TIMEOUT_MS", 15000, 1000, 60000),
    },
    tts: {
      provider: rawTts,
      voice: env.TTS_VOICE?.trim() || "zh-TW-HsiaoYuNeural",
      rate: env.TTS_RATE?.trim() || "+0%",
      pitch: env.TTS_PITCH?.trim() || "+0Hz",
      apiUrl: ttsApiUrl,
      model: ttsModel || undefined,
      apiKey: env.TTS_API_KEY?.trim() || undefined,
      timeoutMs: readInt(env, "TTS_TIMEOUT_MS", defaultTtsTimeoutMs, 1000, 180000),
      fishRvc,
      gptSovits,
    },
  };
}

function parseWsUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${name} 不是有效的 WebSocket URL`);
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new ConfigError(`${name} 只支援 ws 或 wss`);
  }
  return raw;
}

function loadVtsConfig(env: Env): VtsConfig {
  const enabled = readBool(env, "VTS_ENABLED", false);
  const wsUrl = parseWsUrl(env.VTS_WS_URL?.trim() || "ws://127.0.0.1:8001", "VTS_WS_URL");
  const tokenPath = resolvePersonaPath(env.VTS_TOKEN_PATH?.trim() || "data/vts-token.txt");
  const idleMotion = readBool(env, "VTS_IDLE_MOTION", true);
  const lipSyncGain = readFloat(env, "VTS_LIPSYNC_GAIN", 7.5, 0.5, 15);
  const expressionAutoResetMs = readInt(env, "VTS_EXPRESSION_AUTO_RESET_MS", 18000, 0, 300000);
  const autoDiscover = readBool(env, "VTS_AUTO_DISCOVER", true);
  const excludeActions = (env.VTS_EXCLUDE_ACTIONS ?? "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const expressions: Record<string, string> = {};
  for (const entry of (env.VTS_EXPRESSIONS ?? "").split(/[,，\n]+/)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) {
      throw new ConfigError(`VTS_EXPRESSIONS 格式錯誤（應為「名稱=檔名.exp3.json」）：${trimmed}`);
    }
    const alias = trimmed.slice(0, eq).trim();
    const file = trimmed.slice(eq + 1).trim();
    if (!alias || !file) {
      throw new ConfigError(`VTS_EXPRESSIONS 格式錯誤（名稱與檔名不可空白）：${trimmed}`);
    }
    expressions[alias] = file;
  }
  return {
    enabled,
    wsUrl,
    tokenPath,
    idleMotion,
    lipSyncGain,
    expressionAutoResetMs,
    autoDiscover,
    excludeActions,
    expressions,
  };
}

export function resolveDatabasePath(env: Env = process.env, root = PROJECT_ROOT): string {
  const raw = env.DB_PATH?.trim() || "data/dafeiyu.sqlite";
  return raw === ":memory:" ? raw : resolvePersonaPath(raw, root);
}

export function loadAppConfig(env: Env = process.env): AppConfig {
  const memoryEnabled = readBool(env, "MEMORY_ENABLED", true);
  const autoMemoryEnabled = readBool(env, "AUTO_MEMORY_ENABLED", true);
  const archiveEnabled = readBool(env, "ARCHIVE_ENABLED", true);
  const convertToTraditional = readBool(env, "CONVERT_TO_TRADITIONAL", true);
  const apiUrl = env.LLM_API_URL?.trim();
  if (!apiUrl) {
    throw new ConfigError("缺少 LLM_API_URL（模型服務的完整 Chat Completions 網址）");
  }
  parseHttpUrl(apiUrl, "LLM_API_URL");
  const model = env.LLM_MODEL?.trim();
  if (!model) {
    throw new ConfigError("缺少 LLM_MODEL（模型服務提供的模型 ID）");
  }

  const contextTokens = readInt(env, "LLM_CONTEXT_TOKENS", 4096, 512, 131072);
  const maxOutputTokens = readInt(env, "LLM_MAX_OUTPUT_TOKENS", 512, 16, 8192);
  if (maxOutputTokens * 2 > contextTokens) {
    throw new ConfigError("LLM_MAX_OUTPUT_TOKENS 不可超過 LLM_CONTEXT_TOKENS 的一半");
  }

  const budgetPercentages: BudgetPercentages = {
    userMax: readInt(env, "BUDGET_USER_MAX_PCT", DEFAULT_BUDGET_PERCENTAGES.userMax, 10, 80),
    memory: readInt(env, "BUDGET_MEMORY_PCT", DEFAULT_BUDGET_PERCENTAGES.memory, 0, 100),
    archive: readInt(env, "BUDGET_ARCHIVE_PCT", DEFAULT_BUDGET_PERCENTAGES.archive, 0, 100),
    history: readInt(env, "BUDGET_HISTORY_PCT", DEFAULT_BUDGET_PERCENTAGES.history, 0, 100),
  };
  const pctSum = budgetPercentages.memory + budgetPercentages.archive + budgetPercentages.history;
  if (pctSum !== 100) {
    throw new ConfigError(
      `BUDGET_MEMORY_PCT、BUDGET_ARCHIVE_PCT、BUDGET_HISTORY_PCT 總和必須為 100（目前為 ${pctSum}）`,
    );
  }

  const dbPath = resolveDatabasePath(env);
  const tools = loadToolsConfig(env);
  const vision: VisionConfig = {
    enabled: readBool(env, "VISION_ENABLED", false),
    maxImages: readInt(env, "VISION_MAX_IMAGES", 2, 1, 4),
    maxImageBytes: readInt(env, "VISION_MAX_IMAGE_MB", 5, 1, 20) * 1024 * 1024,
    downloadTimeoutMs: readInt(env, "VISION_DOWNLOAD_TIMEOUT_MS", 15000, 1000, 60000),
  };
  const voice = loadVoiceConfig(env);
  const vts = loadVtsConfig(env);
  const overlayHost = env.OVERLAY_HOST?.trim() || "127.0.0.1";
  const overlay: OverlayConfig = {
    enabled: readBool(env, "OVERLAY_ENABLED", false),
    host: overlayHost,
    port: readInt(env, "OVERLAY_PORT", 3030, 1024, 65535),
    fadeMs: readInt(env, "OVERLAY_FADE_MS", 6000, 1000, 60000),
  };

  const activityEnabled = readBool(env, "ACTIVITY_ENABLED", false);
  const activityClientId = env.DISCORD_CLIENT_ID?.trim() || "";
  const activityClientSecret = env.DISCORD_CLIENT_SECRET?.trim() || "";
  if (activityEnabled) {
    if (!activityClientId || !/^\d{17,20}$/.test(activityClientId)) {
      throw new ConfigError("ACTIVITY_ENABLED=true 時必須設定有效的 DISCORD_CLIENT_ID（應用程式 ID）");
    }
    if (!activityClientSecret) {
      throw new ConfigError("ACTIVITY_ENABLED=true 時必須設定 DISCORD_CLIENT_SECRET（OAuth2 Client Secret）");
    }
  }
  const activityHost = env.ACTIVITY_HOST?.trim() || "127.0.0.1";
  const activityAllowDevPreview = readBool(env, "ACTIVITY_DEV_PREVIEW", false);
  if (activityAllowDevPreview && !isLoopbackHost(activityHost)) {
    // 本機預覽憑證不經 Discord 驗證，僅允許綁定 loopback；對外綁定時直接拒絕啟動
    throw new ConfigError("ACTIVITY_DEV_PREVIEW=true 時 ACTIVITY_HOST 必須為 127.0.0.1、::1 或 localhost");
  }
  const activityModelDirRaw = env.ACTIVITY_MODEL_DIR?.trim();
  const activityVendorDirRaw = env.ACTIVITY_VENDOR_DIR?.trim() || "data/activity-vendor";
  const activity: ActivityConfig = {
    enabled: activityEnabled,
    host: activityHost,
    port: readInt(env, "ACTIVITY_PORT", 3031, 1024, 65535),
    fadeMs: readInt(env, "ACTIVITY_FADE_MS", 6000, 1000, 60000),
    clientId: activityClientId,
    clientSecret: activityClientSecret,
    modelDir: activityModelDirRaw ? resolvePersonaPath(activityModelDirRaw) : undefined,
    vendorDir: resolvePersonaPath(activityVendorDirRaw),
    strictVoiceCheck: readBool(env, "ACTIVITY_STRICT_VOICE_CHECK", true),
    allowDevPreview: activityAllowDevPreview,
  };

  const rawTriggerWords =
    env.NAME_TRIGGER_WORDS !== undefined ? env.NAME_TRIGGER_WORDS : "大肥魚,肥魚";
  const nameTriggerWords = rawTriggerWords
    .split(/[,，\n]+/)
    .map((w) => w.trim())
    .filter(Boolean);

  const liveness: LivenessConfig = {
    burstReply: readBool(env, "DISCORD_BURST_REPLY", true),
    reactionsEnabled: readBool(env, "DISCORD_REACTIONS_ENABLED", true),
    presenceEnabled: readBool(env, "DISCORD_PRESENCE_ENABLED", true),
    moodEnabled: readBool(env, "LIVENESS_MOOD_ENABLED", true),
    diaryEnabled: readBool(env, "DIARY_ENABLED", true),
    followupEnabled: readBool(env, "FOLLOWUP_ENABLED", true),
    followupCooldownMs: readInt(env, "FOLLOWUP_COOLDOWN_MS", 300000, 10000, 3600000),
    nameTriggerWords,
    nameTriggerCooldownMs: readInt(env, "NAME_TRIGGER_COOLDOWN_MS", 45000, 0, 3600000),
  };

  const parseReasoningEffort = (name: string): ReasoningEffort | undefined => {
    const raw = env[name]?.trim().toLowerCase() ?? "";
    if (!raw) return undefined;
    if (raw !== "none" && raw !== "low" && raw !== "medium" && raw !== "high") {
      throw new ConfigError(`${name} 只支援 none、low、medium 或 high（留空為預設）`);
    }
    return raw;
  };
  const reasoningEffort = parseReasoningEffort("LLM_REASONING_EFFORT");
  const auxReasoningEffort = parseReasoningEffort("LLM_AUX_REASONING_EFFORT");

  return {
    llm: {
      apiUrl,
      model,
      apiKey: env.LLM_API_KEY?.trim() || undefined,
      timeoutMs: readInt(env, "LLM_TIMEOUT_MS", 60000, 1000, 600000),
      keepAliveMs: readInt(env, "LLM_KEEPALIVE_MS", 600000, 1000, 3600000),
      maxOutputTokens,
      temperature: readFloat(env, "LLM_TEMPERATURE", 0.8, 0, 2),
      contextTokens,
      reasoningEffort,
      auxReasoningEffort,
    },
    personaPath: resolvePersonaPath(env.PERSONA_PATH?.trim() || DEFAULT_PERSONA_PATH),
    historyMaxMessages: readInt(env, "HISTORY_MAX_MESSAGES", 16, 1, 100),
    mastraWorkingMemory: readBool(env, "MASTRA_WORKING_MEMORY_ENABLED", true),
    mastraTraceContent: readBool(env, "MASTRA_TRACE_CONTENT", true),
    mastraBot: readBool(env, "MASTRA_BOT_ENABLED", true),
    promptCacheLayout: readBool(env, "PROMPT_CACHE_LAYOUT", true),
    queueMaxPending: readInt(env, "QUEUE_MAX_PENDING", 8, 1, 100),
    convertToTraditional,
    budgetPercentages,
    dbPath,
    memory: {
      enabled: memoryEnabled,
      autoExtract: autoMemoryEnabled,
      autoReplay: readBool(env, "MASTRA_MEMORY_AUTO_REPLAY", true),
      autoExtractConcurrency: readInt(env, "AUTO_MEMORY_CONCURRENCY", 1, 1, 8),
      ttlDays: readInt(env, "MEMORY_TTL_DAYS", 0, 0, 3650),
      maxFactsPerOwner: readInt(env, "MEMORY_MAX_FACTS_PER_USER", 50, 1, 500),
      maxKeyChars: readInt(env, "MEMORY_MAX_KEY_CHARS", 20, 5, 60),
      maxValueChars: readInt(env, "MEMORY_MAX_VALUE_CHARS", 160, 20, 1000),
    },
    archive: {
      enabled: archiveEnabled,
      maxBackfill: readInt(env, "ARCHIVE_MAX_BACKFILL", 2000, 0, 50000),
    },
    tools,
    vision,
    voice,
    vts,
    overlay,
    activity,
    liveness,
  };
}

export function parseChannelIds(
  raw: string | undefined,
  envName: string = "MEMORY_CHANNELS",
): Set<string> {
  const ids = new Set<string>();
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    if (!part) continue;
    if (!/^\d{17,20}$/.test(part)) {
      throw new ConfigError(`${envName} 含有無效的頻道 ID：${part}`);
    }
    ids.add(part);
  }
  return ids;
}

function readCommandChannelMode(env: Env): CommandChannelMode {
  const raw = env.COMMAND_CHANNEL_MODE?.trim().toLowerCase();
  if (!raw) return "blacklist";
  if (raw === "blacklist" || raw === "whitelist") return raw;
  throw new ConfigError("COMMAND_CHANNEL_MODE 必須是 blacklist 或 whitelist");
}

/** 只有在 Discord 模式才會呼叫；僅 DISCORD_TOKEN 必填，文字回覆由 Discord 頻道權限控制。 */
export function loadDiscordConfig(env: Env = process.env): DiscordConfig {
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) {
    throw new ConfigError("缺少 DISCORD_TOKEN（請在 .env 設定；終端機聊天不需要）");
  }

  let memoryChannels: Set<string>;
  let usedLegacyAllowedChannels = false;
  if (env.MEMORY_CHANNELS !== undefined) {
    memoryChannels = parseChannelIds(env.MEMORY_CHANNELS, "MEMORY_CHANNELS");
  } else if (env.ALLOWED_CHANNELS !== undefined && env.ALLOWED_CHANNELS.trim() !== "") {
    memoryChannels = parseChannelIds(env.ALLOWED_CHANNELS, "ALLOWED_CHANNELS");
    usedLegacyAllowedChannels = true;
  } else {
    memoryChannels = new Set<string>();
  }

  const commandMode = readCommandChannelMode(env);
  const commandChannelIds = parseChannelIds(env.COMMAND_CHANNELS, "COMMAND_CHANNELS");

  return {
    token,
    activityAwarenessEnabled: readBool(env, "DISCORD_ACTIVITY_AWARENESS_ENABLED", false),
    memoryChannels,
    usedLegacyAllowedChannels,
    commandChannels: {
      mode: commandMode,
      channels: commandChannelIds,
    },
    userCooldownMs: readInt(env, "USER_COOLDOWN_MS", 3000, 0, 60000),
  };
}

export async function loadPersona(personaPath: string): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(personaPath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`無法讀取人設檔 ${personaPath}：${reason}`);
  }
  const persona = raw.replace(/^\uFEFF/, "").trim();
  if (persona.length === 0) {
    throw new ConfigError(`人設檔 ${personaPath} 是空的`);
  }
  return persona;
}
