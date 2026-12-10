/**
 * 本機語音辨識模型（SenseVoice、Qwen3-ASR）來源與「是否需要重新下載」的純邏輯（不連網、不碰檔案系統，便於測試）。
 *
 * 使用通用版 sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17（中／英／日／韓／粵，支援標點與 ITN）。
 * 注意：csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09 雖然名稱相近，
 * 實際是粵語微調版——不論 language 設什麼都會判成粵語、日文轉不出假名、也不輸出標點，不可使用。
 */
export const ASR_MODEL_REPO = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";

export const ASR_MODEL_BASE_URL = `https://huggingface.co/${ASR_MODEL_REPO}/resolve/main`;

export const ASR_MODEL_FILES = ["tokens.txt", "model.int8.onnx"] as const;

/**
 * Qwen3-ASR 0.6B INT8（sherpa-onnx 官方匯出版，約 940 MB）。
 * 與 GitHub releases asr-models 的 sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2 內容相同，
 * 這裡改用可逐檔下載的 Hugging Face 鏡像，免去解壓 tar.bz2。
 */
export const QWEN3_ASR_MODEL_REPO = "csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25";

export const QWEN3_ASR_MODEL_BASE_URL = `https://huggingface.co/${QWEN3_ASR_MODEL_REPO}/resolve/main`;

/** 路徑相對於模型目錄；tokenizer 為子目錄。 */
export const QWEN3_ASR_MODEL_FILES = [
  "tokenizer/merges.txt",
  "tokenizer/tokenizer_config.json",
  "tokenizer/vocab.json",
  "conv_frontend.onnx",
  "encoder.int8.onnx",
  "decoder.int8.onnx",
] as const;

export type AsrModelId = "sensevoice" | "qwen3";

export interface AsrModelSpec {
  id: AsrModelId;
  label: string;
  repo: string;
  baseUrl: string;
  files: readonly string[];
  /** 指定模型目錄的環境變數名稱與其預設值。 */
  dirEnv: string;
  defaultDir: string;
  /** 重新下載此模型的指令（用於錯誤訊息）。 */
  downloadCommand: string;
}

export const ASR_MODEL_SPECS: Readonly<Record<AsrModelId, AsrModelSpec>> = {
  sensevoice: {
    id: "sensevoice",
    label: "SenseVoice Small（通用版 INT8）",
    repo: ASR_MODEL_REPO,
    baseUrl: ASR_MODEL_BASE_URL,
    files: ASR_MODEL_FILES,
    dirEnv: "ASR_MODEL_DIR",
    defaultDir: "data/models/sense-voice",
    downloadCommand: "npm run download:asr",
  },
  qwen3: {
    id: "qwen3",
    label: "Qwen3-ASR 0.6B（INT8）",
    repo: QWEN3_ASR_MODEL_REPO,
    baseUrl: QWEN3_ASR_MODEL_BASE_URL,
    files: QWEN3_ASR_MODEL_FILES,
    dirEnv: "ASR_QWEN3_MODEL_DIR",
    defaultDir: "data/models/qwen3-asr-0.6b",
    downloadCommand: "npm run download:asr:qwen3",
  },
};

/**
 * 決定下載腳本要抓哪個模型：命令列參數（sensevoice／qwen3）優先，
 * 否則依 ASR_PROVIDER（sherpa-qwen3 → qwen3，其餘 → sensevoice）。
 */
export function selectAsrModelSpec(arg: string | undefined, provider: string | undefined): AsrModelSpec {
  const wanted = arg?.trim().toLowerCase();
  if (wanted) {
    if (wanted === "sensevoice" || wanted === "sense-voice" || wanted === "sherpa") return ASR_MODEL_SPECS.sensevoice;
    if (wanted === "qwen3" || wanted === "sherpa-qwen3") return ASR_MODEL_SPECS.qwen3;
    throw new Error(`未知的模型名稱「${arg}」，可用：sensevoice、qwen3`);
  }
  return provider?.trim().toLowerCase() === "sherpa-qwen3" ? ASR_MODEL_SPECS.qwen3 : ASR_MODEL_SPECS.sensevoice;
}

/** Qwen3-ASR 的語言提示要用英文全名（官方 prompt 格式為「language Chinese」）；此表把常用代碼對映過去。 */
const QWEN3_ASR_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  zh: "Chinese",
  en: "English",
  yue: "Cantonese",
  ja: "Japanese",
  ko: "Korean",
  ar: "Arabic",
  de: "German",
  fr: "French",
  es: "Spanish",
  pt: "Portuguese",
  id: "Indonesian",
  it: "Italian",
  ru: "Russian",
  th: "Thai",
  vi: "Vietnamese",
  tr: "Turkish",
  hi: "Hindi",
  ms: "Malay",
  nl: "Dutch",
  sv: "Swedish",
  da: "Danish",
  fi: "Finnish",
  pl: "Polish",
  cs: "Czech",
  fil: "Filipino",
  fa: "Persian",
  el: "Greek",
  hu: "Hungarian",
  mk: "Macedonian",
  ro: "Romanian",
};

/**
 * 把 ASR_QWEN3_HOTWORDS 整理成 sherpa-onnx Qwen3-ASR 的 hotwords 字串：
 * 以半形逗號分隔的 UTF-8 詞彙（sherpa-onnx 的 OfflineQwen3ASRModelConfig::hotwords，
 * 內部會切開、去頭尾空白後放進 system prompt）。
 * 這裡額外接受全形逗號與換行，並去掉空項與重複項；未設定時回傳空字串（等同不使用熱詞）。
 */
export function toQwen3AsrHotwords(raw: string | undefined): string {
  const words = (raw ?? "")
    .split(/[,，\n]+/)
    .map((word) => word.trim())
    .filter(Boolean);
  return [...new Set(words)].join(",");
}

/**
 * 把 ASR_LANGUAGE 轉成 Qwen3-ASR 的語言名稱。
 * 回傳 undefined 表示自動偵測（空字串或 auto，不送語言提示）；接受代碼（zh）或英文全名（Chinese，不分大小寫）；
 * 無法辨識時丟出錯誤，避免打錯字卻被靜默當成別的語言。
 */
export function toQwen3AsrLanguage(language: string | undefined): string | undefined {
  const raw = language?.trim() ?? "";
  if (!raw || raw.toLowerCase() === "auto") return undefined;
  const lower = raw.toLowerCase();
  const byCode = QWEN3_ASR_LANGUAGE_NAMES[lower];
  if (byCode) return byCode;
  const byName = Object.values(QWEN3_ASR_LANGUAGE_NAMES).find((name) => name.toLowerCase() === lower);
  if (byName) return byName;
  throw new Error(`Qwen3-ASR 不支援語言「${raw}」，請用 auto 或 ${Object.keys(QWEN3_ASR_LANGUAGE_NAMES).join("、")}`);
}

/** 模型目錄內的來源標記檔；內容為下載來源的 repo id，用來辨識目錄中是否仍是舊模型。 */
export const ASR_MODEL_SOURCE_MARKER = ".model-source";

export interface AsrModelDirState {
  /** 來源標記檔內容；檔案不存在時為 null。 */
  marker: string | null;
  /** 目錄中已存在的模型檔名。 */
  existingFiles: readonly string[];
}

export interface AsrModelDownloadPlan {
  upToDate: boolean;
  reason: "up-to-date" | "missing-marker" | "source-mismatch" | "missing-files";
}

/**
 * 判斷模型目錄是否需要（重新）下載：只有來源標記相符且所有檔案都在才略過。
 * 標記不存在或不符一律視為舊模型並整組重新下載；不以檔案大小判斷。
 */
export function planAsrModelDownload(
  state: AsrModelDirState,
  expectedSource: string = ASR_MODEL_REPO,
  requiredFiles: readonly string[] = ASR_MODEL_FILES,
): AsrModelDownloadPlan {
  const marker = state.marker?.trim() ?? "";
  if (!marker) return { upToDate: false, reason: "missing-marker" };
  if (marker !== expectedSource) return { upToDate: false, reason: "source-mismatch" };
  if (!requiredFiles.every((name) => state.existingFiles.includes(name))) {
    return { upToDate: false, reason: "missing-files" };
  }
  return { upToDate: true, reason: "up-to-date" };
}
