import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { toTraditionalTaiwan } from "../core/traditional.js";
import { BUILTIN_VTS_GESTURES } from "../live2d/vts.js";

export interface ActivityExpressionEntry {
  /** 顯示給模型與介面用的簡潔中文／原名（不含 .exp3.json）。 */
  name: string;
  /** 相對於模型根目錄（modelDir）的 POSIX 路徑，供前端載入與比對。 */
  file: string;
}

export interface ActivityModelCatalog {
  /** 模型根目錄的絕對路徑。 */
  rootDir: string;
  /** `.model3.json` 相對於模型根目錄的 POSIX 路徑。 */
  modelEntryFile: string;
  /** 模型顯示名稱（檔名去副檔名）。 */
  modelName: string;
  /** Cubism 顯示資訊內的嘴線部件，用來定位舞台立麥。 */
  mouthParts?: string[];
  /** 允許使用的表情清單（已套用排除關鍵字）。 */
  expressions: ActivityExpressionEntry[];
  /** 依繁簡正規化名稱解析對應的表情項目。 */
  resolveExpression(rawName: string): ActivityExpressionEntry | null;
  /** 產生與 VTS 一致的 `[live2d:名稱]` 系統提示詞段落（不開 VTube Studio 時也能驅動表情與肢體動作）。 */
  getPromptCapabilitySection(): string;
}

const MAX_SCAN_DEPTH = 3;
const MAX_PROMPT_EXPRESSIONS = 40;

const ALLOWED_ASSET_EXTENSIONS = new Set([
  ".json",
  ".moc3",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".js",
  ".mjs",
  ".css",
  ".wasm",
  ".svg",
]);

function toPosixRelative(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function stripExpSuffix(name: string): string {
  return name.replace(/\.exp3\.json$/i, "").trim();
}

function normalizeLabel(raw: string): string {
  return toTraditionalTaiwan(stripExpSuffix(raw)).trim().toLowerCase();
}

function isExcluded(label: string, excludeNormalized: readonly string[]): boolean {
  if (excludeNormalized.length === 0) return false;
  const norm = normalizeLabel(label);
  return excludeNormalized.some((kw) => kw.length > 0 && norm.includes(kw));
}

function walkFiles(dir: string, depth: number, out: string[]): void {
  if (depth > MAX_SCAN_DEPTH) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, depth + 1, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function mouthPartsFromDisplayInfo(root: string, modelDir: string, reference: unknown): string[] {
  if (typeof reference !== "string" || !reference.toLowerCase().endsWith(".cdi3.json")) return [];
  const file = resolveSafeAssetPath(root, toPosixRelative(root, path.resolve(modelDir, reference)));
  if (!file) return [];
  try {
    const parts = JSON.parse(readFileSync(file, "utf8")).Parts;
    if (!Array.isArray(parts)) return [];
    return parts.filter(p => typeof p?.Id === "string" && /^(嘴[線线]|唇[線线]|口線|mouth[ _-]?line)$/i.test(p.Name))
      .map(p => p.Id);
  } catch {
    return [];
  }
}

/**
 * 掃描本機 Live2D 模型目錄（Cubism 4 `.model3.json` + `.exp3.json`），
 * 建立表情對照表並套用排除關鍵字；目錄不存在或找不到 `.model3.json` 時回傳 null。
 */
export function loadActivityModelCatalog(
  modelDir: string,
  excludeActions: readonly string[] = [],
): ActivityModelCatalog | null {
  const rootDir = path.resolve(modelDir);
  try {
    if (!statSync(rootDir).isDirectory()) return null;
  } catch {
    return null;
  }

  const allFiles: string[] = [];
  walkFiles(rootDir, 0, allFiles);
  allFiles.sort((a, b) => a.localeCompare(b));

  const model3Path = allFiles.find((f) => f.toLowerCase().endsWith(".model3.json"));
  if (!model3Path) return null;

  const modelEntryFile = toPosixRelative(rootDir, model3Path);
  const modelBaseDir = path.dirname(model3Path);
  const modelName = path.basename(model3Path).replace(/\.model3\.json$/i, "") || "Live2D";

  const excludeNormalized = excludeActions.map((s) => normalizeLabel(s)).filter(Boolean);
  const byFile = new Map<string, ActivityExpressionEntry>();
  const excludedFiles = new Set<string>();

  let mouthParts: string[] = [];
  // 1. 先讀取 .model3.json 內宣告的 Expressions
  try {
    const parsed = JSON.parse(readFileSync(model3Path, "utf8")) as {
      FileReferences?: { DisplayInfo?: unknown; Expressions?: Array<{ Name?: unknown; File?: unknown }> };
    };
    mouthParts = mouthPartsFromDisplayInfo(rootDir, modelBaseDir, parsed.FileReferences?.DisplayInfo);
    const declared = parsed.FileReferences?.Expressions ?? [];
    for (const item of declared) {
      if (typeof item.File !== "string" || !item.File.trim()) continue;
      const absExp = path.resolve(modelBaseDir, item.File);
      const rel = toPosixRelative(rootDir, absExp);
      if (rel.startsWith("..")) continue;
      const rawName = typeof item.Name === "string" && item.Name.trim() ? item.Name : path.basename(item.File);
      const displayName = stripExpSuffix(rawName);
      if (!displayName) continue;
      if (isExcluded(displayName, excludeNormalized) || isExcluded(path.basename(item.File), excludeNormalized)) {
        excludedFiles.add(rel.toLowerCase());
        continue;
      }
      byFile.set(rel.toLowerCase(), { name: displayName, file: rel });
    }
  } catch {
    // 忽略 .model3.json 解析非致命欄位，仍嘗試掃描資料夾內的 .exp3.json
  }

  // 2. 補掃資料夾內所有 .exp3.json（比照 VTube Studio 自動探索行為，同時尊重步驟 1 已排除的檔案）
  for (const full of allFiles) {
    if (!full.toLowerCase().endsWith(".exp3.json")) continue;
    const rel = toPosixRelative(rootDir, full);
    const relKey = rel.toLowerCase();
    if (byFile.has(relKey) || excludedFiles.has(relKey)) continue;
    const displayName = stripExpSuffix(path.basename(full));
    if (!displayName || isExcluded(displayName, excludeNormalized)) continue;
    byFile.set(relKey, { name: displayName, file: rel });
  }

  const expressions = [...byFile.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-Hant"));
  const lookup = new Map<string, ActivityExpressionEntry>();
  for (const exp of expressions) {
    lookup.set(normalizeLabel(exp.name), exp);
    lookup.set(normalizeLabel(path.basename(exp.file)), exp);
  }

  const resolveExpression = (rawName: string): ActivityExpressionEntry | null => {
    const norm = normalizeLabel(rawName);
    if (!norm) return null;
    const exact = lookup.get(norm);
    if (exact) return exact;
    for (const [key, entry] of lookup) {
      if (key.includes(norm) || norm.includes(key)) {
        return entry;
      }
    }
    return null;
  };

  const getPromptCapabilitySection = (): string => {
    const expList = expressions.slice(0, MAX_PROMPT_EXPRESSIONS).map((e) => e.name);
    const lines = [
      "【Live2D 表情與肢體動作（僅在自然契合情緒時加在回覆開頭或句尾，系統會自動剝除標籤不顯示給對方）】",
      `- 內建肢體動作：${BUILTIN_VTS_GESTURES.join("、")}`,
    ];
    if (expList.length > 0) {
      lines.push(`- 可用表情：${expList.join("、")}`);
    }
    const sampleExp = expList[0];
    lines.push(
      sampleExp
        ? `- 格式：[live2d:動作或表情]（可用頓號組合，例如 [live2d:點頭、${sampleExp}]；沒特別情緒變化就不必加）`
        : "- 格式：[live2d:動作]（例如 [live2d:點頭]；沒特別情緒變化就不必加）",
    );
    return lines.join("\n");
  };

  return {
    rootDir,
    modelEntryFile,
    modelName,
    mouthParts,
    expressions,
    resolveExpression,
    getPromptCapabilitySection,
  };
}

/**
 * 驗證並解析靜態資產相對路徑，嚴格阻擋路徑穿越（..、空字元、含 ':' 的磁碟代號／NTFS 資料流、
 * 跳出 rootDir）與不允許副檔名；並以 realpath 解析 symlink／junction 後再次確認仍位於根目錄內。
 * 非法或不存在的路徑一律回傳 null。
 */
export function resolveSafeAssetPath(rootDir: string, rawSubPath: string): string | null {
  if (!rawSubPath || rawSubPath.includes("\0") || rawSubPath.includes("\\")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSubPath);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  const trimmed = decoded.replace(/^\/+/, "");
  if (!trimmed) return null;
  const segments = trimmed.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.includes(":"))) return null;

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, ...segments);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;

  const ext = path.extname(resolvedTarget).toLowerCase();
  if (!ALLOWED_ASSET_EXTENSIONS.has(ext)) return null;

  // 解析 symlink／junction 後的真實路徑必須仍在模型根目錄（同樣取真實路徑）之內
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(resolvedRoot);
    realTarget = realpathSync(resolvedTarget);
  } catch {
    return null;
  }
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) return null;
  if (!ALLOWED_ASSET_EXTENSIONS.has(path.extname(realTarget).toLowerCase())) return null;

  return realTarget;
}
