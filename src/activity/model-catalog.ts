import { createHash, randomUUID } from "node:crypto";
import { analyzeRig, isRecord, type ModelProfile, type SingingSlots } from "../live2d/profile.js";
import { mkdirSync, renameSync, writeFileSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { toTraditionalTaiwan } from "../core/traditional.js";
import { BUILTIN_VTS_GESTURES } from "../live2d/behavior.js";
import { actionKey } from "../live2d/actions.js";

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
  motions: string[];
  profile: ModelProfile;
  cacheHit: boolean;
  /** 本機試配頁面顯示的校正檔名。 */
  settingsFile: string;
  /** 資產或綁定更新時，讓已開啟的舞台在重連時重建渲染器。 */
  revision: string;
  /** 僅限選定模型的資產，私有設定永遠不在清單。 */
  assets: ReadonlySet<string>;
  /** 依繁簡正規化名稱解析對應的表情項目。 */
  resolveExpression(rawName: string): ActivityExpressionEntry | null;
  /** 產生與 VTS 一致的 `[live2d:名稱]` 系統提示詞段落（不開 VTube Studio 時也能驅動表情與肢體動作）。 */
  getPromptCapabilitySection(): string;
}

const MAX_SCAN_DEPTH = 16;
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

function json(file: string | null): Record<string, unknown> {
  if (!file) return {};
  const value: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!isRecord(value)) throw new Error("模型資料格式錯誤");
  return value;
}

interface ImportedModel {
  profile: ModelProfile;
  mouthParts: string[];
  expressions: ActivityExpressionEntry[];
  motions: string[];
}

const MODEL_ASSET = /\.(?:(?:model3|physics3|cdi3|pose3|exp3|motion3|userdata3)\.json|moc3|png|jpe?g|webp)$/i;
const PROFILE_FORMAT = 6;

/** 同層有多套模型時，只採用入口或該模型校正檔明列的資源。 */
function modelFiles(root: string, entry: string, settings: string, files: string[]): string[] {
  const assets = files.filter(f => MODEL_ASSET.test(f) || f === settings);
  if (!assets.some(f => f !== entry && /\.model3\.json$/i.test(f))) return assets;
  const allowed = new Set([entry, settings]);
  const add = (name: unknown) => {
    if (typeof name === "string") allowed.add(toPosixRelative(root, path.resolve(root, name)));
  };
  const refs = json(path.join(root, entry)).FileReferences;
  if (isRecord(refs)) {
    for (const key of ["Moc", "DisplayInfo", "Physics", "Pose", "UserData"]) add(refs[key]);
    if (Array.isArray(refs.Textures)) refs.Textures.forEach(add);
    const motions = isRecord(refs.Motions) ? Object.values(refs.Motions) : [];
    for (const list of [refs.Expressions, ...motions]) {
      if (Array.isArray(list)) for (const item of list) add(item?.File);
    }
  }
  if (assets.includes(settings)) {
    const overrides = json(path.join(root, settings));
    for (const group of [overrides.motions, overrides.expressions]) {
      if (isRecord(group)) Object.values(group).forEach(add);
    }
    const singing = isRecord(overrides.singing) ? overrides.singing : {};
    for (const slot of [singing.chorus, singing.interlude]) {
      if (isRecord(slot)) Object.values(slot).forEach(add);
    }
    [singing.cheer].flat().forEach(add);
  }
  return assets.filter(f => allowed.has(f) && (f === entry || !/\.model3\.json$/i.test(f)));
}

/** 編排槽位要嘛整組有效，要嘛不做：只有進場沒有出場，手會收不回來。 */
function singingSlots(raw: unknown, motions: string[], expressions: string[], warnings: string[]): SingingSlots | undefined {
  if (raw === undefined) return;
  if (!isRecord(raw)) { warnings.push("singing 必須是物件，已略過"); return; }
  const find = (target: unknown, available: string[]) => {
    const matching = typeof target !== "string" ? [] : available.includes(target) ? [target]
      : available.filter(f => path.basename(f) === target);
    return matching.length === 1 ? matching[0]! : null;
  };
  const slots: SingingSlots = {};
  for (const [key, value] of Object.entries(raw)) {
    if ((key === "chorus" || key === "interlude") && isRecord(value) &&
        Object.keys(value).every(k => k === "enter" || k === "exit")) {
      const enter = find(value.enter, motions), exit = find(value.exit, motions);
      if (enter && exit) { slots[key] = { enter, exit }; continue; }
    } else if (key === "cheer") {
      const files = [value].flat().map(v => find(v, expressions));
      if (files.length >= 1 && files.length <= 4 && files.every(f => f !== null)) { slots.cheer = files as string[]; continue; }
    }
    warnings.push("singing." + (["chorus", "interlude", "cheer"].includes(key) ? key + " 格式錯誤或找不到唯一對應檔案" : "有無法辨識的槽位") + "，已略過");
  }
  return Object.keys(slots).length ? slots : undefined;
}

function revisionFor(root: string, entry: string, files: string[], excluded: string[]) {
  const hash = createHash("sha256").update(JSON.stringify([PROFILE_FORMAT, root, entry, excluded]));
  for (const file of files) {
    const full = path.join(root, file);
    const info = statSync(full);
    hash.update(JSON.stringify([file, info.size, info.mtimeMs, info.ctimeMs]));
    // 入口、校正與動畫可能被原地覆蓋並保留時間戳。大型貼圖、moc3 僅查檔案資訊。
    if (file.toLowerCase().endsWith(".json")) hash.update(readFileSync(full));
  }
  return hash.digest("hex");
}

function cacheDigest(revision: string, value: unknown) {
  return createHash("sha256").update(revision).update(JSON.stringify(value)).digest("hex");
}

function importModel(root: string, entry: string, settingsFile: string, files: string[], excluded: string[]): ImportedModel {
  const relative = (name: string) => toPosixRelative(root, path.resolve(root, name));
  const asset = (ref: unknown, suffix: string) => {
    if (typeof ref !== "string" || !ref.toLowerCase().endsWith(suffix)) return null;
    const rel = relative(ref);
    if (!files.includes(rel)) return null;
    return resolveSafeAssetPath(root, rel.split("/").map(encodeURIComponent).join("/"));
  };
  const source = asset(entry, ".model3.json");
  if (!source) throw new Error("找不到入口檔");
  const model = json(source);
  const refs = isRecord(model.FileReferences) ? model.FileReferences : {};
  const settings = json(asset(settingsFile, ".model.json"));
  if (Object.keys(settings).length && settings.version !== 1) throw new Error("不支援的模型設定版本");
  const display = json(asset(refs.DisplayInfo, ".cdi3.json"));
  const physics = json(asset(refs.Physics, ".physics3.json"));
  const profile = analyzeRig(model, display, physics, settings);
  if (refs.Physics && !physics.PhysicsSettings) profile.warnings.push("找不到物理設定，請確認輸入軸");
  if (!asset(refs.Moc, ".moc3")) profile.warnings.push("找不到 .moc3，請檢查模型入口");
  if (!Array.isArray(refs.Textures) || !refs.Textures.length ||
      refs.Textures.some(t => typeof t !== "string" || !files.includes(relative(t)))) {
    profile.warnings.push("請檢查模型貼圖是否齊全");
  }
  const mouthParts = Array.isArray(display.Parts) ? display.Parts.filter(p =>
    typeof p?.Id === "string" && /^(嘴[線线]|唇[線线]|口線|mouth[ _-]?line)$/i.test(p.Name)).map(p => p.Id) : [];
  const declared = new Map<string, string>();
  if (Array.isArray(refs.Expressions)) {
    for (const item of refs.Expressions) {
      if (typeof item?.File !== "string" || typeof item.Name !== "string") continue;
      declared.set(relative(item.File), stripExpSuffix(item.Name));
    }
  }
  const allowed = (s: string) => !isExcluded(s, excluded);
  const expressions = files.filter(f => /\.exp3\.json$/i.test(f) && allowed(path.basename(f)))
    .map(file => ({ file, name: declared.get(file) || stripExpSuffix(path.basename(file)) }))
    .filter(e => allowed(e.name)).sort((a,b) => a.name.localeCompare(b.name, "zh-Hant"));
  const motions = files.filter(f => /\.motion3\.json$/i.test(f) && allowed(path.basename(f)));
  // 原生動畫與特殊表情僅能掛到已知檔案，禁止用設定繞過排除名單。
  for (const kind of ["expressions", "motions"] as const) {
    const entries = settings[kind];
    if (!isRecord(entries)) continue;
    const available = kind === "motions" ? motions : expressions.map(e => e.file);
    for (const [label, target] of Object.entries(entries)) {
      if (!allowed(label) || typeof target !== "string") continue;
      const matching = available.includes(target) ? [target] : available.filter(f => path.basename(f) === target);
      if (matching.length === 1 && !Object.hasOwn(Object.prototype, actionKey(label))) {
        profile[kind][actionKey(label)] = matching[0]!;
      } else profile.warnings.push("一項動作或表情找不到唯一對應檔案，已略過");
    }
  }
  profile.singing = singingSlots(settings.singing, motions, expressions.map(e => e.file), profile.warnings);
  return { profile, mouthParts, expressions, motions };
}

/** 入口可為單一模型資料夾或指定的 .model3.json。快取只存相對路徑，與公開資產分開。 */
export function loadActivityModelCatalog(
  modelDir: string, excludeActions: readonly string[] = [], cacheDir?: string,
): ActivityModelCatalog | null {
  const selection = path.resolve(modelDir);
  const entries: string[] = [];
  try {
    if (statSync(selection).isDirectory()) walkFiles(selection, 0, entries);
    else entries.push(realpathSync(selection));
  } catch { return null; }
  const models = entries.filter(f => /\.model3\.json$/i.test(f));
  if (models.length !== 1) return null;
  let rootDir: string;
  try { rootDir = realpathSync(path.dirname(models[0]!)); } catch { return null; }
  const modelEntryFile = path.basename(models[0]!);
  const modelName = modelEntryFile.replace(/\.model3\.json$/i, "");
  const files: string[] = [];
  walkFiles(rootDir, 0, files);
  // 同目錄的不同入口只載入明確選定的那一個。忽略子模型的資源。
  const nested = files.filter(f => /\.model3\.json$/i.test(f) && path.dirname(f) !== rootDir)
    .map(f => path.dirname(f) + path.sep);
  const local = files.filter(f => !nested.some(dir => f.startsWith(dir)))
    .map(f => toPosixRelative(rootDir, f)).sort();
  if (!local.includes(modelEntryFile)) return null;
  const excluded = excludeActions.map(normalizeLabel);
  const specific = modelName + ".dafeiyu.model.json";
  const multiple = local.some(f => f !== modelEntryFile && /\.model3\.json$/i.test(f));
  const settingsFile = local.includes(specific) || (multiple && !local.includes("dafeiyu.model.json"))
    ? specific : "dafeiyu.model.json";
  let selected: string[], revision: string;
  try {
    selected = modelFiles(rootDir, modelEntryFile, settingsFile, local);
    revision = revisionFor(rootDir, modelEntryFile, selected, excluded);
  } catch { return null; }

  let imported: ImportedModel | undefined;
  const cacheFile = cacheDir && path.join(cacheDir, revision + ".profile.json");
  if (cacheFile) {
    try {
      const cached = json(cacheFile);
      if (isRecord(cached.model) && cached.digest === cacheDigest(revision, cached.model)) {
        imported = cached.model as unknown as ImportedModel;
      }
    } catch { /* 快取不存在或損毀，重新匯入。 */ }
  }
  const cacheHit = imported !== undefined;
  if (!imported) {
    try { imported = importModel(rootDir, modelEntryFile, settingsFile, selected, excluded); }
    catch { return null; }
    if (cacheDir && cacheFile) {
      try {
        mkdirSync(cacheDir, { recursive: true });
        const temp = cacheFile + "." + randomUUID() + ".tmp";
        writeFileSync(temp, JSON.stringify({ model: imported, digest: cacheDigest(revision, imported) }));
        renameSync(temp, cacheFile);
      } catch { /* 唯讀環境可直接使用記憶體中的描述檔。 */ }
    }
  }
  const { profile, expressions, motions, mouthParts } = imported;
  const lookup = new Map<string, ActivityExpressionEntry | null>();
  for (const exp of expressions) {
    for (const key of new Set([normalizeLabel(exp.name), normalizeLabel(path.basename(exp.file))])) {
      lookup.set(key, lookup.has(key) ? null : exp);
    }
  }
  for (const [label, file] of Object.entries(profile.expressions)) {
    lookup.set(label, expressions.find(e => e.file === file) ?? null);
  }
  const resolveExpression = (rawName: string) => lookup.get(normalizeLabel(rawName)) ?? null;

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
    profile, motions, cacheHit, revision, settingsFile,
    assets: new Set(selected.filter(f => MODEL_ASSET.test(f))),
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
