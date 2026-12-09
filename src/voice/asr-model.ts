/**
 * 本機 SenseVoice 模型來源與「是否需要重新下載」的純邏輯（不連網、不碰檔案系統，便於測試）。
 *
 * 使用通用版 sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17（中／英／日／韓／粵，支援標點與 ITN）。
 * 注意：csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09 雖然名稱相近，
 * 實際是粵語微調版——不論 language 設什麼都會判成粵語、日文轉不出假名、也不輸出標點，不可使用。
 */
export const ASR_MODEL_REPO = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17";

export const ASR_MODEL_BASE_URL = `https://huggingface.co/${ASR_MODEL_REPO}/resolve/main`;

export const ASR_MODEL_FILES = ["tokens.txt", "model.int8.onnx"] as const;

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
