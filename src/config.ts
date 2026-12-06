import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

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

export interface LlmConfig {
  apiUrl: string;
  model: string;
  /** 選填；設定時以 Bearer 認證送出。 */
  apiKey: string | undefined;
  timeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  contextTokens: number;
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
}

export interface VisionConfig {
  enabled: boolean;
  maxImages: number;
  maxImageBytes: number;
  downloadTimeoutMs: number;
}

export interface AppConfig {
  llm: LlmConfig;
  personaPath: string;
  historyMaxMessages: number;
  queueMaxPending: number;
  convertToTraditional: boolean;
  budgetPercentages: BudgetPercentages;
  dbPath: string;
  memory: { enabled: boolean; autoExtract: boolean; ttlDays: number };
  archive: { enabled: boolean; maxBackfill: number };
  tools: ToolsConfig;
  vision: VisionConfig;
}

export interface DiscordConfig {
  token: string;
  allowedChannels: ReadonlySet<string>;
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
  if (!rawProvider) {
    return { enabled, search: null };
  }
  if (rawProvider !== "tavily" && rawProvider !== "searxng") {
    throw new ConfigError("SEARCH_PROVIDER 只支援 tavily 或 searxng（留空可停用聯網搜尋）");
  }
  if (!enabled) {
    return { enabled: false, search: null };
  }

  const maxResults = readInt(env, "SEARCH_MAX_RESULTS", 4, 1, 8);
  const timeoutMs = readInt(env, "SEARCH_TIMEOUT_MS", 15000, 1000, 60000);

  if (rawProvider === "tavily") {
    const tavilyApiKey = env.TAVILY_API_KEY?.trim();
    if (!tavilyApiKey) {
      throw new ConfigError("SEARCH_PROVIDER=tavily 時必須設定 TAVILY_API_KEY");
    }
    return {
      enabled,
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
    enabled,
    search: {
      provider: "searxng",
      tavilyApiKey: undefined,
      searxngUrl: parseHttpUrl(rawSearxngUrl, "SEARXNG_URL"),
      maxResults,
      timeoutMs,
    },
  };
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

  const rawDbPath = env.DB_PATH?.trim() || "data/dafeiyu.sqlite";
  const dbPath = rawDbPath === ":memory:" ? ":memory:" : resolvePersonaPath(rawDbPath);
  const tools = loadToolsConfig(env);
  const vision: VisionConfig = {
    enabled: readBool(env, "VISION_ENABLED", false),
    maxImages: readInt(env, "VISION_MAX_IMAGES", 2, 1, 4),
    maxImageBytes: readInt(env, "VISION_MAX_IMAGE_MB", 5, 1, 20) * 1024 * 1024,
    downloadTimeoutMs: readInt(env, "VISION_DOWNLOAD_TIMEOUT_MS", 15000, 1000, 60000),
  };

  return {
    llm: {
      apiUrl,
      model,
      apiKey: env.LLM_API_KEY?.trim() || undefined,
      timeoutMs: readInt(env, "LLM_TIMEOUT_MS", 60000, 1000, 600000),
      maxOutputTokens,
      temperature: readFloat(env, "LLM_TEMPERATURE", 0.8, 0, 2),
      contextTokens,
    },
    personaPath: resolvePersonaPath(env.PERSONA_PATH?.trim() || DEFAULT_PERSONA_PATH),
    historyMaxMessages: readInt(env, "HISTORY_MAX_MESSAGES", 16, 1, 100),
    queueMaxPending: readInt(env, "QUEUE_MAX_PENDING", 8, 1, 100),
    convertToTraditional,
    budgetPercentages,
    dbPath,
    memory: {
      enabled: memoryEnabled,
      autoExtract: autoMemoryEnabled,
      ttlDays: readInt(env, "MEMORY_TTL_DAYS", 0, 0, 3650),
    },
    archive: {
      enabled: archiveEnabled,
      maxBackfill: readInt(env, "ARCHIVE_MAX_BACKFILL", 2000, 0, 50000),
    },
    tools,
    vision,
  };
}

export function parseChannelIds(raw: string | undefined): Set<string> {
  const ids = new Set<string>();
  for (const part of (raw ?? "").split(/[\s,]+/)) {
    if (!part) continue;
    if (!/^\d{17,20}$/.test(part)) {
      throw new ConfigError(`ALLOWED_CHANNELS 含有無效的頻道 ID：${part}`);
    }
    ids.add(part);
  }
  return ids;
}

/** 只有在 Discord 模式才會呼叫；Token 與頻道白名單都是必填。 */
export function loadDiscordConfig(env: Env = process.env): DiscordConfig {
  const allowedChannels = parseChannelIds(env.ALLOWED_CHANNELS);
  if (allowedChannels.size === 0) {
    throw new ConfigError("必須明確設定 ALLOWED_CHANNELS（以逗號分隔的頻道 ID），否則不會啟動 Discord 機器人");
  }
  const token = env.DISCORD_TOKEN?.trim();
  if (!token) {
    throw new ConfigError("缺少 DISCORD_TOKEN（請在 .env 設定；終端機聊天不需要）");
  }
  return {
    token,
    allowedChannels,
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
