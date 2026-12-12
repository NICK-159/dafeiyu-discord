import type { ToolsConfig } from "../config.js";
import type { ToolCall, ToolDefinition } from "../core/llm.js";
import { estimateTokens, truncateToTokens } from "../core/text.js";
import { directThreadsPost, threadsInstructions, threadsTool, wantsThreads } from "./threads-skill.js";
import { readerTools } from "./threads-reader.js";
import { ThreadsSearchProvider } from "./threads-search.js";
import {
  SearxngSearchProvider,
  TavilySearchProvider,
  createWebSearchTool,
} from "./web-search.js";

export type ReceiveAlbum = (album: import("../threads-images.js").Album) => void;

export interface AgentTool {
  readonly name: string;
  readonly definition: ToolDefinition;
  execute(args: Record<string, unknown>, options?: { author?: string | undefined; refresh: boolean; receiveAlbum?: ReceiveAlbum | undefined }): Promise<string>;
}

/** 管理所有可供模型呼叫的工具；執行失敗時回傳安全提示而非中斷對話。 */
export class ToolRegistry {
  private readonly tools = new Map<string, AgentTool>();

  constructor(readonly instructions = "", readonly sharedLink = false, readonly postCode?: string) {}

  /** 向模型公開及執行時共用同一份本輪工具清單。 */
  forTurn(text: string): ToolRegistry {
    const scoped = [...this.tools.values()].filter(tool => tool.name.startsWith("threads_"));
    if (!scoped.length) return this;
    const active = wantsThreads(text);
    const sharedLink = active && /^\s*<?https?:\/\/(?:www\.)?threads\.(?:com|net)\/(?:@[\w.]+\/post|t|share)\/[\w-]+\/?(?:[?#][^\s>]*)?>?\s*$/iu.test(text);
    const turn = new ToolRegistry(active ? threadsInstructions() + (sharedLink
      ? "\n朋友只分享連結。讀貼文後只對分享者回一句，限30字，不加人名。近期群聊只作背景，相關時優先聊這篇對剛才話題的意義，禁止逐人答題。無關時只回應貼文本身。勿複述、猜動機或假裝聽過看過。"
      : "") : "", sharedLink, active && this.tools.has("threads_post") ? directThreadsPost(text) : undefined);
    for (const tool of this.tools.values()) {
      if (!tool.name.startsWith("threads_")) turn.register(tool);
    }
    if (active) turn.register(threadsTool(scoped, text));
    return turn;
  }

  register(tool: AgentTool): this {
    if (this.tools.has(tool.name)) {
      throw new Error(`工具名稱重複：${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  get size(): number {
    return this.tools.size;
  }

  get names(): string[] {
    return [...this.tools.keys()];
  }

  get definitions(): ToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  estimateDefinitionsTokens(): number {
    if (this.tools.size === 0) return 0;
    return estimateTokens(JSON.stringify(this.definitions)) + 32;
  }

  async execute(call: ToolCall, maxResultTokens: number, receiveAlbum?: ReceiveAlbum): Promise<string> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return `沒有名為「${call.name}」的可用工具，請直接依既有資訊誠實回覆。`;
    }
    const parsedArgs = parseToolArguments(call.arguments);
    if (!parsedArgs) {
      return `工具「${call.name}」的參數格式無效，無法執行。`;
    }
    try {
      const raw = await tool.execute(parsedArgs, receiveAlbum ? { refresh: false, receiveAlbum } : undefined);
      return truncateToTokens(raw.trim() || "工具未回傳內容。", Math.max(32, maxResultTokens));
    } catch {
      return `工具「${call.name}」執行失敗，請直接誠實告知目前無法完成這項操作。`;
    }
  }
}

function parseToolArguments(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

const WEEKDAYS_ZH = new Map<string, string>([
  ["Sun", "星期日"],
  ["Mon", "星期一"],
  ["Tue", "星期二"],
  ["Wed", "星期三"],
  ["Thu", "星期四"],
  ["Fri", "星期五"],
  ["Sat", "星期六"],
]);

function describeHourZh(hour24: number, minute: string): string {
  const period =
    hour24 < 5
      ? "凌晨"
      : hour24 < 12
        ? "上午"
        : hour24 === 12
          ? "中午"
          : hour24 < 18
            ? "下午"
            : "晚上";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${period} ${hour12}:${minute}`;
}

/** 格式化明確易讀的台灣時間，同時附上 12 小時制與 24 小時制避免小模型換算錯誤。 */
export function formatTaipeiDateTime(date: Date, timeZone = "Asia/Taipei"): string {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts = new Map(formatter.formatToParts(date).map((p) => [p.type, p.value]));
  const year = parts.get("year") ?? "";
  const month = Number(parts.get("month") ?? "0");
  const day = Number(parts.get("day") ?? "0");
  const weekday = WEEKDAYS_ZH.get(parts.get("weekday") ?? "") ?? "";
  const hourStr = parts.get("hour") ?? "00";
  const minute = parts.get("minute") ?? "00";
  const second = parts.get("second") ?? "00";
  const hour24 = Number(hourStr);
  const spoken = describeHourZh(hour24, minute);
  return `目前台灣時間（${timeZone}）：${year}年${month}月${day}日（${weekday}）${spoken}（24小時制 ${hourStr}:${minute}:${second}）`;
}

/** 內建時間工具；忽略模型額外傳入的無關參數。 */
export function createCurrentTimeTool(
  now: () => Date = () => new Date(),
  timeZone = "Asia/Taipei",
): AgentTool {
  return {
    name: "get_current_time",
    definition: {
      type: "function",
      function: {
        name: "get_current_time",
        description:
          "取得目前台灣日期、星期與時間。當對方問現在幾點、今天幾號、星期幾，或查詢最新時事不確定目前年份日期時呼叫。",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
      },
    },
    async execute(): Promise<string> {
      return formatTaipeiDateTime(now(), timeZone);
    },
  };
}

export interface CreateToolsOptions {
  describeVideo?: import("./threads-vision.js").ThreadsDescriber;
  now?: () => Date;
  onSearchError?: (message: string) => void;
}

/** 依應用程式設定組裝工具註冊表；若 TOOLS_ENABLED=false 回傳 null。 */
export function createToolsFromConfig(
  config: ToolsConfig,
  options: CreateToolsOptions = {},
): ToolRegistry | null {
  if (!config.enabled) return null;
  const registry = new ToolRegistry();
  registry.register(createCurrentTimeTool(options.now));

  if (config.reader) {
    for (const tool of readerTools(config.reader, fetch, options.describeVideo)) registry.register(tool);
  } else if (config.threads) {
    registry.register(
      createWebSearchTool(new ThreadsSearchProvider(config.threads), {
        tool: {
          name: "threads_search",
          description: "僅在使用者要求查 Threads（脆）時搜尋最新公開貼文。只傳必要關鍵字，不傳私人資料。回答附原文連結，區分個人意見與事實。",
        },
        maxResults: config.threads.maxResults,
        ...(options.onSearchError ? { onError: options.onSearchError } : {}),
      }),
    );
  }

  if (config.search) {
    const provider =
      config.search.provider === "tavily"
        ? new TavilySearchProvider({
            apiKey: config.search.tavilyApiKey!,
            timeoutMs: config.search.timeoutMs,
          })
        : new SearxngSearchProvider({
            baseUrl: config.search.searxngUrl!,
            timeoutMs: config.search.timeoutMs,
          });
    registry.register(
      createWebSearchTool(provider, {
        maxResults: config.search.maxResults,
        ...(options.onSearchError ? { onError: options.onSearchError } : {}),
      }),
    );
  }
  return registry;
}
