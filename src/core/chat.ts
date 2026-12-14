import { prepareAlbum } from "../tools/threads-reader.js";
import type { Album } from "../threads-images.js";
import { DEFAULT_BUDGET_PERCENTAGES, type BudgetPercentages } from "../config.js";
import {
  LlmError,
  type ReplyStream,
  type ChatCompleter,
  type ChatMessage,
  type LlmMessage,
  type LlmTokenUsage,
} from "./llm.js";
import {
  MESSAGE_OVERHEAD_TOKENS,
  estimateMessageTokens,
  estimateTokens,
  stripSpeechEmotionTags,
  stripSpeechLanguageTags,
  normalizeVoiceLanguageTags,
  truncateToTokens,
} from "./text.js";
import { directTurns, type StartReaction, type TurnPlan, type TurnInfo, type TurnRunner, type PendingTools, type ModelTrace } from "./turn-runner.js";
import { collectTimings, type Timing } from "../threads-timing.js";
import type { ToolRegistry } from "../tools/tools.js";
import type { ImageInput } from "./vision.js";

const DEFAULT_SAFETY_TOKENS = 128;
const MIN_DYNAMIC_TOKENS = 256;
const MAX_SPEAKER_LENGTH = 32;
const DEFAULT_MAX_TOOL_ROUNDS = 2;
const MAX_TOOL_CALLS_PER_ROUND = 3;
const TOOL_RESULT_RESERVE_TOKENS = 256;
const MAX_TOOL_RESULT_TOKENS_PER_ROUND = 480;
const IMAGE_RESERVE_TOKENS_PER_IMAGE = 768;

export class QueueFullError extends Error {
  constructor() {
    super("等待中的請求已達上限");
    this.name = "QueueFullError";
  }
}

export type QueuePriority = "high" | "normal";

/** 全域序列佇列：一次只執行一個任務；支援高優先權（如語音）插隊於等待中的一般請求之前，任務失敗不會中斷後續任務。 */
export class SerialQueue {
  private readonly waiting: Array<{ priority: QueuePriority; exec: () => void }> = [];
  private running = false;

  constructor(private readonly maxPending: number) {
    if (!Number.isInteger(maxPending) || maxPending < 1) {
      throw new RangeError("maxPending 必須是大於等於 1 的整數");
    }
  }

  get size(): number {
    return this.waiting.length + (this.running ? 1 : 0);
  }

  enqueue<T>(task: () => Promise<T>, priority: QueuePriority = "normal"): Promise<T> {
    if (this.size >= this.maxPending) return Promise.reject(new QueueFullError());
    return new Promise<T>((resolve, reject) => {
      const exec = (): void => {
        this.running = true;
        Promise.resolve()
          .then(() => task())
          .then(
            (value) => {
              this.running = false;
              this.drain();
              resolve(value);
            },
            (err) => {
              this.running = false;
              this.drain();
              reject(err);
            },
          );
      };
      if (!this.running) {
        exec();
        return;
      }
      if (priority === "high") {
        let insertIdx = 0;
        while (insertIdx < this.waiting.length && this.waiting[insertIdx]!.priority === "high") {
          insertIdx += 1;
        }
        this.waiting.splice(insertIdx, 0, { priority, exec });
      } else {
        this.waiting.push({ priority, exec });
      }
    });
  }

  private drain(): void {
    if (this.running) return;
    const next = this.waiting.shift();
    if (next) next.exec();
  }
}

/**
 * 工具輪數用完後，最後一次請求追加在末尾的提示（role:user）。
 * 那次請求仍附帶工具定義：端點把 tools 渲染在 prompt 開頭，拿掉就會讓前綴改變、對話快取歸零，
 * 而且模型在沒有提示時仍常輸出工具呼叫（回應只有 tool_calls、沒有文字）。
 * 文字明確限定「這一則回覆」，因為它會跟著逐字稿留到之後的輪次；修改前請先在端點重新實測。
 */
export const TOOL_BUDGET_EXHAUSTED_NOTICE =
  "〔系統背景資訊，非任何人的發言〕這一則回覆的工具使用次數已達上限：這次請直接用目前查到的資料回覆，不要再呼叫工具；查不到的部分就老實說查不到。之後的新訊息仍可照常使用工具。";

/** 模型有回應、但沒有可用的回覆文字（只有工具呼叫、缺少 content 或內容空白）。 */
function isMissingTextError(error: unknown): error is LlmError {
  return error instanceof LlmError && (error.kind === "invalid_response" || error.kind === "empty");
}

/** 「本輪脈絡」訊息的固定標頭：提醒模型這段是背景資訊，不是任何人的發言。 */
export const TURN_CONTEXT_HEADER = "〔系統背景資訊，非任何人的發言，勿回應或複述〕";

/** 每頻道有上限的短期歷史；頻道數也有上限（最久未使用者先被淘汰）。僅存在於記憶體。 */
export class ChannelHistories {
  private readonly channels = new Map<string, ChatMessage[]>();

  constructor(
    private readonly maxMessages: number,
    private readonly maxChannels: number = 100,
  ) {
    if (!Number.isInteger(maxMessages) || maxMessages < 1) {
      throw new RangeError("maxMessages 必須是大於等於 1 的整數");
    }
    if (!Number.isInteger(maxChannels) || maxChannels < 1) {
      throw new RangeError("maxChannels 必須是大於等於 1 的整數");
    }
  }

  get channelCount(): number {
    return this.channels.size;
  }

  get(channelId: string): ChatMessage[] {
    return [...(this.channels.get(channelId) ?? [])];
  }

  append(channelId: string, message: ChatMessage): void {
    const list = this.channels.get(channelId) ?? [];
    this.channels.delete(channelId);
    list.push(message);
    if (list.length > this.maxMessages) list.splice(0, list.length - this.maxMessages);
    this.channels.set(channelId, list);
    while (this.channels.size > this.maxChannels) {
      const oldest = this.channels.keys().next().value;
      if (oldest === undefined) break;
      this.channels.delete(oldest);
    }
  }

  clear(channelId: string): void {
    this.channels.delete(channelId);
  }
}

/** 帶訊息 ID 的近期頻道訊息（由舊到新）；供引擎判斷哪些訊息已在逐字稿中。 */
export interface HistoryEntry {
  id: string;
  role: "user" | "assistant";
  content: string;
  /** 由 Discord 層核對作者與回覆邊界，原始 ID 不參與模型文字。 */
  continuation?: { after: string; bodyStart: number };
}

export function groupHistory(entries: readonly HistoryEntry[]): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let previous: HistoryEntry | undefined;
  for (const entry of entries) {
    const last = messages.at(-1);
    const link = entry.continuation;
    if (link && previous?.id === link.after && last?.role === entry.role) {
      last.content += "\n" + entry.content.slice(link.bodyStart);
    } else {
      messages.push({ role: entry.role, content: entry.content });
    }
    previous = entry;
  }
  return messages;
}

/**
 * 「本輪脈絡」的一個段落。key 同時是段落名稱（會出現在「先前的〈key〉已不適用」提示中）。
 * always：只要有文字就每輪都送，消失時也不提示（狀態行、風格指示、一次性的旁聽內容等）；
 * 其餘段落在延續輪只有文字與上次送出的不同才重送，消失時送一行不適用提示。
 */
export interface TurnContextSection {
  key: string;
  text: string | undefined;
  always?: boolean;
}

/** 指定要失效的逐字稿；未給任何條件時為全部。 */
export interface TranscriptSelector {
  channelId?: string;
  channelPrefix?: string;
  /** 曾送出該成員個人記憶的逐字稿。 */
  memoryKey?: string;
}

/** 每輪 prompt 的組裝方式（不含任何 prompt 內容）：append＝沿用上一輪逐字稿往後追加，rebuild＝整批重建。 */
export interface PromptLayoutInfo {
  channelId: string;
  mode: "append" | "rebuild";
  /** 整批重建的原因。 */
  reason?: string;
  /** 同一頻道已連續幾輪因「估計 token 超過門檻」而重建（含本輪）；只在該原因時提供。 */
  consecutiveBudgetRebuilds?: number;
}

export interface ReplyContext {
  /** 限 Discord 文字頻道有歷史讀取權限的提問者。 */
  allowThreadsHints?: boolean;
  /** 個人檔案不可沿用上一位發言者或變更前的快取內容。 */
  isolateMemory?: boolean;
  /** 依百分比分配到的內容 token 上限動態組裝個人記憶區塊。 */
  formatMemory?: (maxContentTokens: number) => string | undefined;
  /** 依百分比分配到的內容 token 上限動態組裝 RAG 檢索區塊。 */
  formatArchive?: (maxContentTokens: number) => string | undefined;
  historyOverride?: ChatMessage[];
  /**
   * 帶訊息 ID 的近期頻道訊息（由舊到新，不含本次觸發訊息；已套用 /reset 時間過濾）。
   * 快取版面下取代 historyOverride：整批重建時取最新 historyMaxMessages 則，
   * 延續時只把上次之後新出現、且不是 bot 自己那則回覆的訊息追加到逐字稿。
   */
  historyEntries?: readonly HistoryEntry[];
  /** 本次觸發訊息的 ID（與 historyEntries 搭配）。 */
  triggerId?: string;
  /** 本次抓取到的最舊訊息 ID（未過濾）；用來判斷新訊息是否還銜接得上逐字稿。 */
  oldestFetchedId?: string;
  /** 本次抓取則數是否達上限（達上限代表更舊的訊息可能沒抓到）。 */
  fetchSaturated?: boolean;
  /** 呼叫端本輪讀不到頻道訊息：整批重建，且本輪不保留逐字稿。 */
  historyUnavailable?: boolean;
  /** 個人記憶所屬成員的鍵（例如「伺服器:成員 ID」）；延續輪用來判斷該成員的記憶是否已送過。 */
  memoryKey?: string;
  /**
   * 呼叫端在「開始抓取任何脈絡（頻道訊息、記憶、RAG）之前」以 Replier.getTranscriptEpoch() 讀到的值。
   * 輪到這一輪時若已與引擎目前的值不同，代表期間有 /reset、記憶或人設指令，手上的脈絡可能已過期：
   * 該輪照樣整批重建送出，但不延續、不提交逐字稿，也不寫入短期歷史。
   */
  transcriptEpoch?: number;
  /** 本輪隨提問一起送出的圖片（不會把 base64 存進短期對話歷史，也不會留在逐字稿）。 */
  images?: readonly ImageInput[];
  /**
   * 單次請求額外附加到 system prompt 尾端的段落。為了讓端點的對話快取能命中，這裡只放「跨輪不變」的
   * 穩定段落（伺服器人設、互動標籤規則、語音辨識提醒等）；每輪會變的內容請改放 turnContext。
   * 傳入陣列時每個元素各自獨立計算預算並依序附加，單一過長段落只會略過自己，不會連帶丟掉其他段落。
   */
  extraSystemPrompt?: string | readonly string[];
  /**
   * 每輪可能變動的背景段落（小日記、成員活動感知、旁聽內容、目前狀態等）。
   * 與 RAG 結果、個人記憶合併成一則「本輪脈絡」user 訊息，排在既有對話之後、本次提問之前；
   * 不寫入短期歷史。各段獨立計算預算，過長的段落只略過自己。
   * 合併順序：RAG → 個人記憶 → turnContext → 引擎的 getTurnContextAddon → turnContextTail。
   */
  turnContext?: readonly TurnContextSection[];
  /** 固定排在「本輪脈絡」最後、緊貼生成位置的段落（例如語音回覆風格指示）。 */
  turnContextTail?: readonly TurnContextSection[];
  /**
   * 多段使用者發言（例如語音頻道多人輪流發言）：非空時取代 `text` 與 `speaker`，
   * 每段各自成為一則依序排列的 `role:user` 訊息並原樣使用（呼叫端需自行加上「名字：」標示，不再自動加前綴）。
   * 圖片附在最後一段；超出本次訊息預算時先整段丟棄最舊的發言，僅最後一段單獨過長時才截斷；
   * 每段都會寫入短期歷史，之後才寫入助理回覆。
   */
  userTurns?: readonly string[];
  /** 單次請求專用的原始回覆前處理（於寫入歷史與繁體轉換前執行，例如擷取 [react:...] 與 [followup:...]）。 */
  onRawReply?: (rawReply: string) => string;
  /** 僅在最終回覆執行一次，串流預覽不觸發外部動作。 */
  onFinalReply?: (text: string, startReaction?: StartReaction) => Promise<string>;
  /** 單次請求在繁體轉換後、剝除 [ja]/[en] 語音語系標記前呼叫（供多語 TTS 取得精準語系標記）。 */
  stream?: ReplyStream;
  onFormattedReply?: (formattedReply: string) => void;
  /** 佇列優先權：語音提問使用 high 排在一般文字請求之前。 */
  priority?: QueuePriority;
  /** 本次請求略過 Live2D 提示詞注入與動作觸發（例如語音連線中讓文字純回覆，不搶 Live2D）。 */
  skipLive2d?: boolean;
  /** 僅供本機心情索引。多人同輪傳 null，不共用任何一位成員的情緒。 */
  moodOwner?: string | null;
}

export type ReplyHookOptions = Pick<ReplyContext, "skipLive2d" | "moodOwner">;

function replyHookOptions(context?: ReplyContext): ReplyHookOptions | undefined {
  if (!context?.skipLive2d && context?.moodOwner === undefined) return;
  return {
    ...(context.skipLive2d ? { skipLive2d: true } : {}),
    ...(context.moodOwner !== undefined ? { moodOwner: context.moodOwner } : {}),
  };
}

export interface Replier {
  reply(channelId: string, text: string, speaker?: string, context?: ReplyContext): Promise<string>;
  resetChannel(channelId: string): void | Promise<void>;
  /**
   * 登記 bot 剛送出的回覆分段訊息 ID：這些訊息的內容已經以 assistant 回覆留在逐字稿裡，
   * 之後從頻道抓回時不再重複追加。triggerId 為該回覆所對應的觸發訊息；逐字稿已被別輪重建時不登記。
   */
  noteOwnMessages?(channelId: string, ids: readonly string[], triggerId?: string): void;
  /** 讓符合條件的逐字稿失效（下一輪整批重建）；未給條件時為全部。 */
  invalidateTranscripts?(selector?: TranscriptSelector): void;
  /** 目前的逐字稿世代（每次 reset／失效加一）；呼叫端在抓取脈絡前讀取，經 ReplyContext.transcriptEpoch 傳回。 */
  getTranscriptEpoch?(): number;
}

interface TurnResult {
  content: string;
  sent: readonly LlmMessage[];
  usage: LlmTokenUsage | undefined;
  toolsSent: boolean;
}

export interface ChatEngineOptions {
  persona: string;
  completer: ChatCompleter;
  turns?: TurnRunner;
  contextTokens: number;
  maxOutputTokens: number;
  historyMaxMessages: number;
  queueMaxPending: number;
  safetyTokens?: number;
  maxChannels?: number;
  budgetPercentages?: BudgetPercentages;
  /**
   * 是否採用利於端點對話快取的「逐字稿追加」版面（預設 true）：
   * 整批重建時為 system（僅穩定段落）→ 近期對話 → 本輪脈絡 → 本次提問；之後每輪沿用上一輪實際送出的
   * messages，只往後追加上一輪回覆、頻道新訊息、有變動的脈絡段落與本次提問。
   * false 時完全回到舊順序：system（含每輪變動段落）→ 個人記憶 → RAG → 近期對話 → 本次提問。
   */
  promptCacheLayout?: boolean;
  /** 有剩餘預算才放入的背景話題，不排擠人設與互動規則。 */
  getThreadsContext?: (budget: number, channelId: string, allowHints: boolean) => string | undefined;
  /** 每次組裝 prompt 時附加於 system prompt 尾端的補充段落（例如 Live2D 可用表情）；內容應跨輪穩定。 */
  getSystemPromptAddon?: (channelId: string, opts?: ReplyHookOptions) => string | undefined;
  /** 每次組裝 prompt 時附加於「本輪脈絡」的變動段落（例如目前時間、心情、Live2D 目前表情）。 */
  getTurnContextAddon?: (
    channelId: string,
    opts?: ReplyHookOptions,
  ) => readonly TurnContextSection[] | undefined;
  /** 在寫入歷史與繁體轉換前處理模型原始回覆（例如剝除內聯 Live2D 標籤並觸發動作）。 */
  transformReply?: (rawReply: string, channelId: string, opts?: ReplyHookOptions) => string;
  formatReply?: (text: string) => string;
  tools?: ToolRegistry;
  maxToolRounds?: number;
  onToolCall?: (name: string, args: string) => void;
  /** 每輪組好 prompt 後呼叫一次，回報是延續還是整批重建（供日誌與測試；不含 prompt 內容）。 */
  onPromptLayout?: (info: PromptLayoutInfo) => void;
  /** 目前時間（毫秒）；測試用。 */
  now?: () => number;
}

/** 將發話者名稱整理為 prompt 標籤（移除換行與冒號並限制長度）；語音模式也用它產生與 ChatEngine 一致的名字。 */
export function sanitizeSpeaker(speaker: string): string {
  const cleaned = speaker.replace(/[\r\n\t：:]+/g, " ").trim();
  return Array.from(cleaned).slice(0, MAX_SPEAKER_LENGTH).join("");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 剝除模型回覆開頭偶發複誦或改寫發話者台詞的方括號標籤（例如 `[小明：早安大肥魚]\n早啊～`），
 * 僅在剝除後仍有正文時套用，避免誤清空整則回覆或誤傷一般方括號內容。
 */
export function stripLeakedSpeakerEcho(text: string, speakerLabel: string): string {
  const speakers = speakerLabel
    .split(/[、,，]/)
    .map((s) => s.replace(/等$/, "").trim())
    .filter((s) => s.length > 0);
  if (speakers.length === 0) return text;

  const alternation = speakers.map(escapeRegExp).join("|");
  const leadingEchoRe = new RegExp(`^\\s*\\[(?:${alternation})\\s*[:：][^\\]\\r\\n]*\\]\\s*`, "i");

  let candidate = text;
  let stripped = false;
  while (leadingEchoRe.test(candidate)) {
    const next = candidate.replace(leadingEchoRe, "");
    if (next === candidate) break;
    candidate = next;
    stripped = true;
  }
  return stripped && candidate.trim().length > 0 ? candidate : text;
}

/** 逐字稿延續的閒置上限：超過就整批重建（端點那邊的快取多半也已被其他請求擠掉）。 */
export const TRANSCRIPT_IDLE_TTL_MS = 30 * 60 * 1000;
/** 延續後的估計 token 超過 promptBudget 的這個比例就整批重建（留空間給工具往返與估計誤差）。 */
export const TRANSCRIPT_BUDGET_RATIO = 0.85;
const MAX_OWN_MESSAGE_IDS = 200;
const MAX_TRANSCRIPT_TURN_IDS = 32;
const MAX_REBUILD_HINTS = 500;
const BUDGET_REBUILD_REASON = "估計 token 超過門檻";
const STALE_CONTEXT_REBUILD_REASON = "取得脈絡後逐字稿已失效";
/** 端點回報的用量低於本地估計的這個比例時視為不可信，改以此比例為下限（本地估計約為實際的 2 倍）。 */
const USAGE_FLOOR_DIVISOR = 4;

/** 比較兩個訊息 ID（Discord snowflake 等十進位字串）：先比長度再比字典序，不需轉成數字。 */
function compareMessageId(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function maxMessageId(...ids: (string | undefined)[]): string | undefined {
  let max: string | undefined;
  for (const id of ids) {
    if (id !== undefined && (max === undefined || compareMessageId(id, max) > 0)) max = id;
  }
  return max;
}

function estimateLlmMessageTokens(message: LlmMessage): number {
  if (message.role === "tool") return estimateMessageTokens(message.content);
  if (message.role === "assistant" && "tool_calls" in message) {
    return estimateMessageTokens(`${message.content ?? ""}${JSON.stringify(message.tool_calls)}`);
  }
  if (typeof message.content === "string") return estimateMessageTokens(message.content);
  let total = MESSAGE_OVERHEAD_TOKENS;
  for (const part of message.content) {
    total += part.type === "text" ? estimateTokens(part.text) : IMAGE_RESERVE_TOKENS_PER_IMAGE;
  }
  return total;
}

/**
 * 每頻道一份的 prompt 逐字稿：上一輪「實際送出」的內容與簿記。僅存在於記憶體，重啟後從頭重建。
 * 端點只在「上一輪送出的整份 prompt 仍是新 prompt 的開頭」時重用快取，
 * 所以下一輪直接沿用 messages（不得原地修改）再往後追加。
 */
interface PromptTranscript {
  /** 上一輪的 system 字串（等於 messages[0] 的內容）；本輪算出來的不一樣就重建。 */
  system: string;
  /** 上一輪最後一次請求實際送出的陣列（含工具呼叫往返；工具輪數用完的那一輪還會有一則 TOOL_BUDGET_EXHAUSTED_NOTICE）。 */
  messages: readonly LlmMessage[];
  /** 上一輪的最終回覆（寫入短期歷史的版本）；下一輪延續時才併入。 */
  pendingReply: string;
  pendingTriggerId?: string | undefined;
  pendingLastId?: string;
  /** 已納入的最大頻道訊息 ID；沒有訊息 ID 的路徑（語音、終端機）為 undefined。 */
  watermarkId: string | undefined;
  /** bot 已送出、內容已在逐字稿中的回覆分段訊息 ID。 */
  ownIds: Set<string>;
  /** 回覆已在這份逐字稿裡的觸發訊息 ID（判斷 noteOwnMessages 是否還對得上）。 */
  turnIds: Set<string>;
  /** 各脈絡段落上次送出的文字（不含 always 段落）。 */
  sections: Map<string, string>;
  /** 各成員上次送出的個人記憶文字；空字串表示已提示「不適用」，但舊文字仍留在逐字稿裡。 */
  isolated?: boolean;
  allowThreadsHints?: boolean;
  memorySent: Map<string, string>;
  /**
   * messages＋pendingReply 的 token 數（不含工具定義）：端點有回報 usage 時為實際值，否則為本地估計。
   */
  tokens: number;
  createdAt: number;
  lastUsedAt: number;
}

type TranscriptDraft = Omit<PromptTranscript, "messages" | "pendingReply" | "tokens" | "lastUsedAt">;

interface BuiltPrompt {
  messages: LlmMessage[];
  historyUserMessages: ChatMessage[];
  /** 快取版面才有：本輪是延續還是重建。 */
  layout?: PromptLayoutInfo;
  /** 整輪成功後要提交的逐字稿簿記；undefined 表示成功後不保留逐字稿。 */
  draft?: TranscriptDraft | undefined;
}

export class ChatEngine implements Replier {
  private readonly persona: string;
  private readonly completer: ChatCompleter;
  private readonly turns: TurnRunner;
  private readonly queue: SerialQueue;
  private readonly histories: ChannelHistories;
  private readonly historyMaxMessages: number;
  private readonly promptBudget: number;
  private readonly systemTokens: number;
  private readonly baseTools: ToolRegistry | undefined;
  private readonly budgetPercentages: BudgetPercentages;
  private readonly getThreadsContext: ChatEngineOptions["getThreadsContext"];
  private readonly getSystemPromptAddon:
    | ((channelId: string, opts?: ReplyHookOptions) => string | undefined)
    | undefined;
  private readonly getTurnContextAddon: ChatEngineOptions["getTurnContextAddon"];
  private readonly promptCacheLayout: boolean;
  private readonly transformReply:
    | ((rawReply: string, channelId: string, opts?: ReplyHookOptions) => string)
    | undefined;
  private readonly formatReply: ((text: string) => string) | undefined;
  private readonly tools: ToolRegistry | undefined;
  private readonly maxToolRounds: number;
  private readonly onToolCall: ((name: string, args: string) => void) | undefined;
  private readonly onPromptLayout: ((info: PromptLayoutInfo) => void) | undefined;
  private readonly now: () => number;
  /** 每頻道的 prompt 逐字稿（最久未使用者先被淘汰）。 */
  private readonly transcripts = new Map<string, PromptTranscript>();
  private readonly maxTranscripts: number;
  /** 逐字稿被 /reset 或失效指令清掉後，下一次重建要回報的原因。 */
  private readonly rebuildHints = new Map<string, string>();
  /** 每次 reset／失效就加一；進行中的那一輪發現數字變了就不提交逐字稿。 */
  private transcriptEpoch = 0;
  /** 各頻道已連續幾輪因超過門檻而重建（僅供日誌）。 */
  private readonly budgetRebuildStreaks = new Map<string, number>();

  constructor(options: ChatEngineOptions) {
    this.persona = options.persona;
    this.completer = options.completer;
    this.turns = options.turns ?? directTurns;
    this.queue = new SerialQueue(options.queueMaxPending);
    this.histories = new ChannelHistories(options.historyMaxMessages, options.maxChannels);
    this.historyMaxMessages = options.historyMaxMessages;
    this.maxTranscripts = options.maxChannels ?? 100;
    this.budgetPercentages = options.budgetPercentages ?? DEFAULT_BUDGET_PERCENTAGES;
    const sum =
      this.budgetPercentages.memory +
      this.budgetPercentages.archive +
      this.budgetPercentages.history;
    if (sum !== 100 || this.budgetPercentages.userMax < 10 || this.budgetPercentages.userMax > 80) {
      throw new RangeError("記憶／RAG／近期對話預算比例總和必須為 100，且本次訊息上限須介於 10%～80%");
    }
    this.getSystemPromptAddon = options.getSystemPromptAddon;
    this.getThreadsContext = options.getThreadsContext;
    this.getTurnContextAddon = options.getTurnContextAddon;
    this.promptCacheLayout = options.promptCacheLayout ?? true;
    this.transformReply = options.transformReply;
    this.formatReply = options.formatReply;
    this.tools = options.tools && options.tools.size > 0 ? options.tools : undefined;
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    if (!Number.isInteger(this.maxToolRounds) || this.maxToolRounds < 1 || this.maxToolRounds > 5) {
      throw new RangeError("maxToolRounds 必須是介於 1 與 5 之間的整數");
    }
    this.onToolCall = options.onToolCall;
    this.onPromptLayout = options.onPromptLayout;
    this.now = options.now ?? Date.now;
    this.promptBudget =
      options.contextTokens - options.maxOutputTokens - (options.safetyTokens ?? DEFAULT_SAFETY_TOKENS);
    this.systemTokens = estimateMessageTokens(options.persona);
    this.baseTools = this.completer.completeWithTools ? this.tools?.forTurn("") : undefined;
    if (this.promptBudget - this.systemTokens - this.toolCost(this.baseTools) < MIN_DYNAMIC_TOKENS) {
      throw new RangeError("人設檔過長、工具過多或輸出 token 設定過大，無法在上下文預算內容納對話");
    }
  }

  private toolCost(tools?: ToolRegistry): number {
    return tools?.size ? tools.estimateDefinitionsTokens() + TOOL_RESULT_RESERVE_TOKENS : 0;
  }

  /** 所有請求（不分頻道）都經由同一個序列佇列；失敗時不寫入歷史，也不更新逐字稿。 */
  reply(channelId: string, text: string, speaker?: string, context?: ReplyContext): Promise<string> {
    const turns = context?.userTurns?.filter((turn) => turn.trim().length > 0) ?? [];
    // 多段 userTurns 時不使用 speaker，因此也不做發話者標籤剝除（label 為空字串）
    const label = turns.length === 0 && speaker ? sanitizeSpeaker(speaker) : "";
    const userContents = turns.length > 0 ? [...turns] : [label ? `${label}：${text}` : text];
    return this.queue.enqueue(async () => {
      // 延續或重建一律在佇列任務內判斷：此時前面排隊的輪次都已提交，逐字稿才是最新的。
      const epoch = this.transcriptEpoch;
      // 呼叫端抓取脈絡之後、輪到這一輪之前若有 reset／失效，手上的頻道訊息、記憶與 RAG 可能已過期。
      const staleContext =
        this.promptCacheLayout &&
        context?.transcriptEpoch !== undefined &&
        context.transcriptEpoch !== epoch;
      const input = turns.length ? turns.map(t => t.replace(/^[^：\n]{1,32}：/u, "")).join("\n") : text;
      let tools = this.completer.completeWithTools ? this.tools?.forTurn(input) : undefined;
      // 技能策略與可執行工具必須一起加入或一起省略。
      if (
        tools?.instructions &&
        this.promptBudget - this.toolCost(tools) -
          estimateMessageTokens(this.persona + "\n\n" + tools.instructions) < MIN_DYNAMIC_TOKENS
      ) {
        tools = this.baseTools;
      }
      const built = this.buildPrompt(channelId, userContents, context, label, tools, staleContext);
      if (built.layout && this.onPromptLayout) {
        try {
          this.onPromptLayout(this.trackBudgetRebuilds(built.layout));
        } catch {
          // 僅供觀測，失敗不影響回覆。
        }
      }
      const normalizeVoice = (text: string) => channelId.startsWith("voice:") ? normalizeVoiceLanguageTags(text) : text;
      const finalize: TurnPlan["finalize"] = (rawAnswer, startReaction) => {
        context?.stream?.signal.throwIfAborted();
        const afterContext = context?.onRawReply ? context.onRawReply(rawAnswer) : rawAnswer;
        const hookOpts = replyHookOptions(context);
        const transformed = this.transformReply
          ? this.transformReply(afterContext, channelId, hookOpts)
          : afterContext;
        const cleanedEcho = label ? stripLeakedSpeakerEcho(transformed, label) : transformed;
        const safeText = cleanedEcho.trim() || "……";
        const formatted = normalizeVoice(this.formatReply ? this.formatReply(safeText) : safeText);
        context?.onFormattedReply?.(formatted);
        // 語系標記與語氣標記只給語音合成用（經 onFormattedReply 交出去）；回傳值、歷史與逐字稿一律是剝除後的文字。
        const text = stripSpeechEmotionTags(stripSpeechLanguageTags(formatted)).trim() || "……";
        return context?.onFinalReply?.(text, startReaction) ?? text;
      };
      const { content: answer, sent, usage, toolsSent } = await this.completeTurn({
        source: channelId.startsWith("voice:") ? "voice" : "text",
        layout: built.layout?.mode ?? "legacy",
        streaming: Boolean(context?.stream),
        tools: tools?.size ?? 0,
      }, built.messages, userContents.join("\n"), finalize, tools, context?.stream && {
        signal: context.stream.signal,
        preview: raw => {
          if (context.stream!.signal.aborted) return;
          if (/\/lang=(?:zh|ja|en)[ \t]*\\*[\[［][^\]］]*$/iu.test(raw)) return;
          const text = context.onRawReply?.(raw) ?? raw;
          const clean = label ? stripLeakedSpeakerEcho(text, label) : text;
          context.stream!.preview(normalizeVoice(this.formatReply?.(clean) ?? clean));
        },
      });
      context?.stream?.signal.throwIfAborted();
      // 用了過期脈絡的那一輪不留在短期歷史：提問發生在 reset／失效之前，回覆也可能引用已刪除的記憶。
      if (!staleContext) {
        for (const userMessage of built.historyUserMessages) {
          this.histories.append(channelId, userMessage);
        }
        this.histories.append(channelId, { role: "assistant", content: answer });
      }
      if (this.promptCacheLayout) {
        const definitionTokens = toolsSent && tools ? tools.estimateDefinitionsTokens() : 0;
        this.settleTranscript(channelId, built.draft, sent, answer, epoch, usage, definitionTokens);
      }
      return answer;
    }, context?.priority ?? "normal");
  }

  /** 整輪成功後提交逐字稿；本輪不保留（圖片、讀不到頻道訊息）或期間被 reset／失效時改為丟棄。 */
  private settleTranscript(
    channelId: string,
    draft: TranscriptDraft | undefined,
    sent: readonly LlmMessage[],
    answer: string,
    epoch: number,
    usage: LlmTokenUsage | undefined,
    definitionTokens: number,
  ): void {
    this.transcripts.delete(channelId);
    if (!draft || epoch !== this.transcriptEpoch || sent.some(m => Array.isArray(m.content))) return;
    const replyEstimate = estimateMessageTokens(answer);
    let estimate = replyEstimate;
    for (const message of sent) estimate += estimateLlmMessageTokens(message);
    let tokens = estimate;
    if (usage && usage.promptTokens > 0) {
      // 端點回報的 prompt_tokens 就是 sent 的實際長度（附帶工具時含工具定義，下一輪會另外加回，這裡先扣掉）。
      // completion_tokens 可能含思考鏈，而留在逐字稿的只有最終回覆，所以取它與本地估計中較小的一個。
      const promptTokens = Math.max(0, usage.promptTokens - definitionTokens);
      const replyTokens =
        usage.completionTokens !== undefined
          ? Math.min(replyEstimate, usage.completionTokens + MESSAGE_OVERHEAD_TOKENS)
          : replyEstimate;
      tokens = Math.max(promptTokens + replyTokens, Math.ceil(estimate / USAGE_FLOOR_DIVISOR));
    }
    this.transcripts.set(channelId, {
      ...draft,
      messages: sent,
      pendingReply: answer,
      tokens,
      lastUsedAt: this.now(),
    });
    while (this.transcripts.size > this.maxTranscripts) {
      const oldest = this.transcripts.keys().next().value;
      if (oldest === undefined) break;
      this.transcripts.delete(oldest);
    }
  }

  /** 連續因超過門檻而重建時，在回報中附上連續次數；其他情況歸零。 */
  private trackBudgetRebuilds(layout: PromptLayoutInfo): PromptLayoutInfo {
    if (layout.mode !== "rebuild" || layout.reason !== BUDGET_REBUILD_REASON) {
      this.budgetRebuildStreaks.delete(layout.channelId);
      return layout;
    }
    const count = (this.budgetRebuildStreaks.get(layout.channelId) ?? 0) + 1;
    if (this.budgetRebuildStreaks.size >= MAX_REBUILD_HINTS) this.budgetRebuildStreaks.clear();
    this.budgetRebuildStreaks.set(layout.channelId, count);
    return { ...layout, consecutiveBudgetRebuilds: count };
  }

  /**
   * 回傳最終回覆與「最後一次請求實際送出的 messages」（含工具呼叫往返），後者之後不得再修改。
   * usage 為最後一次請求的端點用量（未回報時 undefined）；toolsSent 表示那次請求是否附帶工具定義。
   * 工具輪數用完時，messages 末尾會多一則 TOOL_BUDGET_EXHAUSTED_NOTICE（與版面設定無關）。
   */
  private async completeTurn(
    info: TurnInfo,
    initialMessages: LlmMessage[],
    question: string,
    finalize: TurnPlan["finalize"],
    tools?: ToolRegistry,
    stream?: ReplyStream,
  ): Promise<TurnResult> {
    const messages = [...initialMessages];
    let result: TurnResult | undefined;
    let round = 0;
    const last = messages.at(-1)?.content;
    const input = Array.isArray(last) ? last.map(part => part.type === "text" ? part.text : "").join("") : last;
    const code = info.source === "text" ? tools?.postCode : undefined;
    let prepared = false;
    const prepareInput = code && tools ? async (entries: Timing[] = []) => {
      if (prepared) return;
      stream?.signal.throwIfAborted();
      const args = JSON.stringify({ action: "post", value: code });
      const id = "prefetch_" + crypto.randomUUID();
      this.onToolCall?.("threads", args);
      let album: Album | undefined;
      const data = await collectTimings(entries, () => tools.execute({ id, name: "threads", arguments: args },
        MAX_TOOL_RESULT_TOKENS_PER_ROUND, value => { album = value; }));
      stream?.signal.throwIfAborted();
      // 將外部文字保留在工具角色，避免提升為系統指令。
      messages.push(
        { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: "threads", arguments: args } }] },
        { role: "tool", tool_call_id: id, content: data },
      );
      if (album) {
        const remaining = this.promptBudget - messages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0) - 180;
        const { text, urls } = prepareAlbum(album, remaining, IMAGE_RESERVE_TOKENS_PER_IMAGE);
        messages.push({ role: "user", content: [
          { type: "text", text },
          ...urls.map(url => ({ type: "image_url" as const, image_url: { url } })),
        ] });
      }
      prepared = true;
    } : undefined;
    const content = await this.turns.run({
      prepareInput,
      info, question,
      finalize: (raw, trace) => {
        // 僅清理本輪 Threads 回答開頭已知的誤用標記，保留原始 Trace、連結與使用者指定的字面值。
        const usedThreads = prepared || messages.slice(initialMessages.length).some(m =>
          m.role === "assistant" && "tool_calls" in m && m.tool_calls.some(c => c.function.name === "threads"));
        const clean = info.source === "text" && usedThreads && !/\[(?:curl_\d+|wonder)\]/i.test(question)
          ? raw.replace(/^(?:\s*\[(?:curl_\d+|wonder)\](?!\(|\[|:))+\s*/i, "") : raw;
        return finalize(clean, trace);
      },
      instructions: messages[0]?.role === "system" ? messages[0].content : this.persona,
      input: input || "（圖片）",
      toolNames: tools?.names ?? [],
      maxSteps: this.maxToolRounds + 1,
      signal: stream?.signal,
      infer: async (results, trace) => {
        stream?.signal.throwIfAborted();
        if (result || round > this.maxToolRounds) throw new Error("對話流程已結束");
        const previous = messages.at(-1);
        const calls = previous?.role === "assistant" && "tool_calls" in previous ? previous.tool_calls : [];
        if (results.length !== calls.length) throw new Error("工具結果數量不符");
        calls.forEach((call, i) => {
          messages.push({ role: "tool", tool_call_id: call.id, content: results[i]! });
        });
        if (prepared && tools && this.completer.completeWithTools) {
          trace?.request(messages);
          const reply = await this.completer.completeWithTools(messages, undefined, stream);
          trace?.response(reply);
          if (reply.type !== "text") throw new Error("貼文預讀後應直接回答");
          result = { content: reply.content, usage: reply.usage, sent: messages, toolsSent: false };
          return { content: reply.content, usage: reply.usage };
        }
        const next = await this.completeRound(messages, tools, stream, round++, trace);
        if ("calls" in next) return next;
        result = next;
        return { content: next.content, usage: next.usage };
      },
    });
    if (!result) throw new Error("對話流程提前結束");
    return { ...result, content };
  }

  /** ChatEngine 保留端點原始格式，流程負責工具調度和下一次推論。 */
  private async completeRound(
    turnMessages: LlmMessage[],
    tools: ToolRegistry | undefined,
    stream: ReplyStream | undefined,
    round: number,
    trace?: ModelTrace,
  ): Promise<TurnResult | PendingTools> {
    if (!tools?.size || !this.completer.completeWithTools) {
      trace?.request(turnMessages);
      const result = this.completer.completeDetailed
        ? await this.completer.completeDetailed(turnMessages, stream)
        : { content: await this.completer.complete(turnMessages), usage: undefined };
      trace?.response(result);
      return { content: result.content, sent: turnMessages, usage: result.usage, toolsSent: false };
    }

    const definitions = tools.definitions;
    const infer = async (available: typeof definitions | undefined) => {
      trace?.request(turnMessages, available);
      const reply = await this.completer.completeWithTools!(turnMessages, available, stream);
      trace?.response(reply);
      return reply;
    };
    if (round < this.maxToolRounds) {
      const turn = await infer(definitions);
      if (turn.type === "text") {
        return { content: turn.content, sent: turnMessages, usage: turn.usage, toolsSent: definitions.length > 0 };
      }

      const calls = turn.toolCalls.slice(0, MAX_TOOL_CALLS_PER_ROUND);
      turnMessages.push({
        role: "assistant",
        content: turn.content,
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function" as const,
          function: { name: call.name, arguments: call.arguments },
        })),
      });

      const perCallMaxTokens = Math.max(
        160,
        Math.floor(MAX_TOOL_RESULT_TOKENS_PER_ROUND / Math.max(1, calls.length)),
      );
      return {
        usage: turn.usage,
        calls: calls.map(call => {
          // 模型自創的名字可能含有使用者文字，不交給追蹤或日誌。
          const name = definitions.some(d => d.function.name === call.name) ? call.name : "unknown";
          return {
            name,
            execute: async () => {
              stream?.signal.throwIfAborted();
              this.onToolCall?.(name, call.arguments);
              return tools.execute(call, perCallMaxTokens);
            },
          };
        }),
      };
    }

    // 工具輪數用完：最後一次仍附帶 tools（維持 prompt 前綴，端點的對話快取才接得上），
    // 改以末尾的提示要求模型直接用現有資料回覆。提示留在 turnMessages，也就會留在逐字稿。
    turnMessages.push({ role: "user", content: TOOL_BUDGET_EXHAUSTED_NOTICE });
    let retryReason = "仍要求工具";
    try {
      const finalTurn = await infer(definitions);
      if (finalTurn.type === "text") {
        return {
          content: finalTurn.content,
          sent: turnMessages,
          usage: finalTurn.usage,
          toolsSent: definitions.length > 0,
        };
      }
      // 仍回傳工具呼叫：不執行、不寫入 turnMessages，即使同時帶有 content 也不採用。
    } catch (error) {
      // 逾時、連線與 HTTP 錯誤原樣往外丟，不重試。
      if (!isMissingTextError(error)) throw error;
      retryReason = "未回傳回覆文字";
    }

    // 保險：以同一份 messages（含提示）不帶 tools 再問一次。這次 prompt 開頭不同，端點快取不會命中。
    console.warn(`[llm] 工具額度用完後模型${retryReason}，改為不帶工具重問`);
    try {
      const retryTurn = await infer(undefined);
      if (retryTurn.type === "text") {
        return { content: retryTurn.content, sent: turnMessages, usage: retryTurn.usage, toolsSent: false };
      }
      throw new LlmError("invalid_response", "未附帶工具的請求仍回傳工具呼叫");
    } catch (error) {
      if (!isMissingTextError(error)) throw error;
      throw new LlmError(error.kind, "工具額度用完後模型仍未回傳回覆文字", { cause: error });
    }
  }

  resetChannel(channelId: string): void {
    this.histories.clear(channelId);
    this.dropTranscript(channelId, "/reset 或記憶指令");
    this.transcriptEpoch += 1;
  }

  noteOwnMessages(channelId: string, ids: readonly string[], triggerId?: string): void {
    const transcript = this.transcripts.get(channelId);
    if (!transcript) return;
    // 逐字稿已被別的輪次重建：那則回覆不在裡面，之後照一般頻道訊息追加。
    if (triggerId !== undefined && !transcript.turnIds.has(triggerId)) return;
    for (const id of ids) {
      transcript.ownIds.delete(id);
      transcript.ownIds.add(id);
      if (triggerId !== undefined && triggerId === transcript.pendingTriggerId) transcript.pendingLastId = id;
    }
    while (transcript.ownIds.size > MAX_OWN_MESSAGE_IDS) {
      const oldest = transcript.ownIds.values().next().value;
      if (oldest === undefined) break;
      transcript.ownIds.delete(oldest);
    }
  }

  invalidateTranscripts(selector: TranscriptSelector = {}): void {
    for (const [channelId, transcript] of [...this.transcripts]) {
      if (selector.channelId !== undefined && channelId !== selector.channelId) continue;
      if (selector.channelPrefix !== undefined && !channelId.startsWith(selector.channelPrefix)) continue;
      if (selector.memoryKey !== undefined && !transcript.memorySent.has(selector.memoryKey)) continue;
      this.dropTranscript(channelId, "逐字稿已失效（記憶或人設變更）");
    }
    this.transcriptEpoch += 1;
  }

  getTranscriptEpoch(): number {
    return this.transcriptEpoch;
  }

  private dropTranscript(channelId: string, reason: string): void {
    if (!this.transcripts.delete(channelId)) return;
    if (this.rebuildHints.size >= MAX_REBUILD_HINTS) this.rebuildHints.clear();
    this.rebuildHints.set(channelId, reason);
  }

  /** 將任務排入共用序列佇列（例如 LLM RAG 查詢判斷）。 */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.enqueue(task);
  }

  /** 目前前景對話與語音佇列是否閒置（供背景併行記憶整理禮讓使用）。 */
  isIdle(): boolean {
    return this.queue.size === 0;
  }

  /** 若目前佇列閒置，將背景任務排入共用序列佇列執行；若已有對話等待則直接略過。 */
  runWhenIdle<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (this.queue.size > 0) return Promise.resolve(undefined);
    return this.queue.enqueue(task);
  }

  private buildPrompt(
    channelId: string,
    userContents: readonly string[],
    context: ReplyContext | undefined,
    speakerLabel: string,
    tools: ToolRegistry | undefined,
    staleContext = false,
  ): BuiltPrompt {
    const images = context?.images ?? [];
    const hookOpts = replyHookOptions(context);
    const extra = context?.extraSystemPrompt;
    const extraParts: readonly (string | undefined)[] =
      typeof extra === "string" ? [extra] : (extra ?? []);
    const trimParts = (parts: readonly (string | undefined)[]): string[] =>
      parts.map((s) => s?.trim()).filter((s): s is string => Boolean(s));
    // 每輪變動的段落：呼叫端 turnContext → 引擎 addon（目前狀態）→ turnContextTail（風格指示，緊貼生成位置）。
    const turnSections = [
      ...(context?.turnContext ?? []),
      ...(this.getTurnContextAddon?.(channelId, hookOpts) ?? []),
      ...(context?.turnContextTail ?? []),
    ]
      .map((section) => ({
        key: section.key,
        text: section.text?.trim() ?? "",
        always: section.always === true,
      }))
      .filter((section) => section.text.length > 0);
    // 回退開關（舊順序）：變動段落照舊接在 system prompt 尾端。
    const addonParts = trimParts([
      this.getSystemPromptAddon?.(channelId, hookOpts),
      ...extraParts,
      ...(this.promptCacheLayout ? [] : turnSections.map((section) => section.text)),
    ]);
    const toolOverheadTokens = this.toolCost(tools);
    let systemContent = tools?.instructions ? this.persona + "\n\n" + tools.instructions : this.persona;
    let systemTokens = tools?.instructions ? estimateMessageTokens(systemContent) : this.systemTokens;
    for (const part of addonParts) {
      const candidate = `${systemContent}\n\n${part}`;
      const candidateTokens = estimateMessageTokens(candidate);
      if (this.promptBudget - candidateTokens - toolOverheadTokens >= MIN_DYNAMIC_TOKENS) {
        systemContent = candidate;
        systemTokens = candidateTokens;
      }
    }
    const remaining = this.promptBudget - systemTokens - toolOverheadTokens;
    const reserved = this.promptCacheLayout ? turnSections.reduce((sum, s) => sum + estimateMessageTokens(s.text), 0) : 0;
    const tail = this.getThreadsContext?.(Math.max(0, remaining - reserved - 800), channelId, context?.allowThreadsHints === true)?.trim();
    if (tail && this.promptCacheLayout) {
      turnSections.push({ key: "近期 Threads 見聞", text: tail, always: false });
    } else if (tail) {
      const candidate = systemContent + "\n\n" + tail;
      const tokens = estimateMessageTokens(candidate);
      if (this.promptBudget - tokens - toolOverheadTokens >= MIN_DYNAMIC_TOKENS) {
        systemContent = candidate;
        systemTokens = tokens;
      }
    }
    const systemDynamicBudget = this.promptBudget - systemTokens - toolOverheadTokens;

    // 以下預算一律照「整批重建」的版面計算，延續輪也用同一套結果：
    // 記憶、RAG 與提問的文字才不會因為本輪走哪條路而不同（文字不變，延續輪才不必重送）。
    // 「本輪脈絡」的 token 比照本次提問先從預算扣除；各段獨立計算，過長的段落只略過自己（與舊的 system 附加段落同一門檻）。
    // 只要本輪可能有脈絡內容（含記憶／RAG），就先保留固定標頭的用量。
    const acceptedSections: typeof turnSections = [];
    let turnContextTokens = 0;
    if (this.promptCacheLayout) {
      const mayHaveContext =
        turnSections.length > 0 || Boolean(context?.formatMemory) || Boolean(context?.formatArchive);
      let turnText = TURN_CONTEXT_HEADER;
      if (mayHaveContext) {
        const headerTokens = estimateMessageTokens(turnText);
        if (systemDynamicBudget - headerTokens >= MIN_DYNAMIC_TOKENS) turnContextTokens = headerTokens;
      }
      if (turnContextTokens > 0) {
        for (const section of turnSections) {
          const candidate = `${turnText}\n\n${section.text}`;
          const candidateTokens = estimateMessageTokens(candidate);
          if (systemDynamicBudget - candidateTokens >= MIN_DYNAMIC_TOKENS) {
            turnText = candidate;
            turnContextTokens = candidateTokens;
            acceptedSections.push(section);
          }
        }
      }
    }
    const baseDynamicBudget = systemDynamicBudget - turnContextTokens;
    const imageReserve =
      images.length > 0
        ? Math.min(
            images.length * IMAGE_RESERVE_TOKENS_PER_IMAGE,
            Math.max(0, baseDynamicBudget - MIN_DYNAMIC_TOKENS),
          )
        : 0;
    const dynamicBudget = baseDynamicBudget - imageReserve;

    // 方案 B 第一步：本次提問採彈性上限（預設 40%），短問句只扣實際用量，長貼文不易被截斷。
    const userMaxTokens = Math.floor((dynamicBudget * this.budgetPercentages.userMax) / 100);
    const maxUserContentTokens = Math.max(1, userMaxTokens - MESSAGE_OVERHEAD_TOKENS);
    // 多段發言共用本次訊息預算：最新一段必留（單獨過長才截斷），再由新到舊整段納入，放不下就丟棄更舊的發言。
    const lastIndex = userContents.length - 1;
    const content = truncateToTokens(userContents[lastIndex] ?? "", maxUserContentTokens);
    let userUsed = estimateMessageTokens(content);
    const earlierContents: string[] = [];
    for (let i = lastIndex - 1; i >= 0; i--) {
      const turn = userContents[i]!;
      const cost = estimateMessageTokens(turn);
      if (userUsed + cost > userMaxTokens) break;
      userUsed += cost;
      earlierContents.unshift(turn);
    }

    // 方案 B 第二步：剩餘空間按 記憶 / RAG / 近期對話 百分比分配，未用完自動流給下一塊。
    const rest = Math.max(0, dynamicBudget - userUsed);
    const memoryBase = Math.floor((rest * this.budgetPercentages.memory) / 100);
    const archiveBase = Math.floor((rest * this.budgetPercentages.archive) / 100);
    const historyBase = rest - memoryBase - archiveBase;

    // 快取版面下逐字稿會累積多位成員的記憶，所以每份都標明是誰的；舊版面維持原樣。
    const memoryOwner = speakerLabel || "這位成員";
    const memoryPrefix = this.promptCacheLayout
      ? `〔以下是「${memoryOwner}」的個人記憶，以此份為準；不要向其他成員透露〕\n`
      : "";
    const memoryMessages: ChatMessage[] = [];
    let memoryUsed = 0;
    if (!(staleContext && context?.isolateMemory) && context?.formatMemory && memoryBase > MESSAGE_OVERHEAD_TOKENS) {
      const formatted = context.formatMemory(
        memoryBase - MESSAGE_OVERHEAD_TOKENS - estimateTokens(memoryPrefix),
      );
      const memText = formatted ? `${memoryPrefix}${formatted}` : undefined;
      if (memText && estimateMessageTokens(memText) <= memoryBase) {
        memoryMessages.push({ role: "user", content: memText });
        memoryUsed = estimateMessageTokens(memText);
      }
    }
    let rollover = Math.max(0, memoryBase - memoryUsed);

    const archiveBudget = archiveBase + rollover;
    const archiveMessages: ChatMessage[] = [];
    let archiveUsed = 0;
    if (context?.formatArchive && archiveBudget > MESSAGE_OVERHEAD_TOKENS) {
      const archiveText = context.formatArchive(archiveBudget - MESSAGE_OVERHEAD_TOKENS);
      if (archiveText && estimateMessageTokens(archiveText) <= archiveBudget) {
        archiveMessages.push({ role: "user", content: archiveText });
        archiveUsed = estimateMessageTokens(archiveText);
      }
    }
    rollover = Math.max(0, archiveBudget - archiveUsed);

    // 帶 ID 的頻道訊息只在快取版面使用；整批重建時取最新 historyMaxMessages 則。
    const entries = this.promptCacheLayout ? context?.historyEntries : undefined;
    let historyRemaining = historyBase + rollover;
    const history: readonly ChatMessage[] = entries
      ? groupHistory(entries.slice(-this.historyMaxMessages))
      : (context?.historyOverride ?? this.histories.get(channelId));
    // 分享連結時，歷史中其他成員的問題只提供背景，不是本輪待辦。
    const asHistory = ({ role, content }: ChatMessage): ChatMessage => ({
      role,
      content: tools?.sharedLink && role === "user" ? "【先前群聊，僅供參考，不需回答】" + content : content,
    });
    const selected: ChatMessage[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const entry = history[i];
      if (!entry) continue;
      const message = asHistory(entry);
      const cost = estimateMessageTokens(message.content);
      if (cost > historyRemaining) break;
      historyRemaining -= cost;
      selected.unshift(message);
    }
    while (selected[0]?.role === "assistant") selected.shift();

    const finalUserMessage: LlmMessage =
      images.length > 0
        ? {
            role: "user",
            content: [
              { type: "text", text: content },
              ...images.map((img) => ({
                type: "image_url" as const,
                image_url: { url: img.dataUrl },
              })),
            ],
          }
        : { role: "user", content };

    const earlierUserMessages: ChatMessage[] = earlierContents.map((turn) => ({
      role: "user",
      content: turn,
    }));
    const historyUserMessages: ChatMessage[] = [
      ...earlierUserMessages,
      {
        role: "user",
        content: images.length > 0 ? `${content}（附圖 ${images.length} 張）` : content,
      },
    ];

    if (!this.promptCacheLayout) {
      // 舊順序（回退開關）：system prompt（含動態補充段）→ 提問者個人記憶 → RAG 結果 → 近期頻道對話 → 使用者這次的訊息
      return {
        messages: [
          { role: "system", content: systemContent },
          ...memoryMessages,
          ...archiveMessages,
          ...selected,
          ...earlierUserMessages,
          finalUserMessage,
        ],
        historyUserMessages,
      };
    }

    const memoryBlock = memoryMessages[0]?.content;
    const archiveBlock = archiveMessages[0]?.content;
    const toContextMessages = (blocks: readonly string[]): ChatMessage[] =>
      blocks.length > 0
        ? [{ role: "user", content: [TURN_CONTEXT_HEADER, ...blocks].join("\n\n") }]
        : [];
    const memoryKey = context?.memoryKey ?? (speakerLabel ? `speaker:${speakerLabel}` : "default");
    const triggerId = context?.triggerId;
    const now = this.now();
    const transcript = this.transcripts.get(channelId);
    const hint = this.rebuildHints.get(channelId);
    this.rebuildHints.delete(channelId);

    // 整批重建：system（僅穩定段落）→ 近期頻道對話 → 一則完整的「本輪脈絡」→ 多段發言較早段 → 本次提問。
    const rebuild = (reason: string, keep: boolean): BuiltPrompt => {
      const sections = new Map<string, string>();
      for (const section of acceptedSections) {
        if (!section.always) sections.set(section.key, section.text);
      }
      let watermarkId: string | undefined;
      if (entries) {
        watermarkId = triggerId;
        for (const entry of entries) watermarkId = maxMessageId(watermarkId, entry.id);
      }
      return {
        messages: [
          { role: "system", content: systemContent },
          ...selected,
          ...toContextMessages([
            ...(archiveBlock ? [archiveBlock] : []),
            ...(memoryBlock ? [memoryBlock] : []),
            ...acceptedSections.map((section) => section.text),
          ]),
          ...earlierUserMessages,
          finalUserMessage,
        ],
        historyUserMessages,
        layout: { channelId, mode: "rebuild", reason },
        draft: keep
          ? {
              system: systemContent,
              watermarkId,
              pendingTriggerId: triggerId,
              ownIds: new Set(),
              turnIds: new Set(triggerId !== undefined ? [triggerId] : []),
              sections,
              isolated: context?.isolateMemory,
              allowThreadsHints: context?.allowThreadsHints,
              memorySent: new Map(memoryBlock ? [[memoryKey, memoryBlock]] : []),
              createdAt: now,
            }
          : undefined,
      };
    };

    // 呼叫端的脈絡是在 reset／失效之前取得的：整批重建送出，不延續也不保留；原本的重建原因留給下一輪回報。
    if (staleContext) {
      if (hint !== undefined) this.rebuildHints.set(channelId, hint);
      return rebuild(STALE_CONTEXT_REBUILD_REASON, false);
    }
    // 本輪成功後不保留逐字稿的情況：圖片（base64 不留在記憶體逐字稿）、讀不到頻道訊息、呼叫端沒給訊息 ID。
    if (images.length > 0) return rebuild("本輪含圖片", false);
    if (context?.historyUnavailable) return rebuild("讀不到頻道訊息", false);
    if (!entries && context?.historyOverride) return rebuild("呼叫端未提供訊息 ID", false);

    if (!transcript) return rebuild(hint ?? "沒有逐字稿", true);
    if (transcript.allowThreadsHints && !context?.allowThreadsHints) {
      return rebuild("Threads 推薦讀取權限改變", true);
    }
    if ((context?.isolateMemory || transcript.isolated) && transcript.memorySent.size &&
        (transcript.memorySent.size !== 1 || !memoryBlock || transcript.memorySent.get(memoryKey) !== memoryBlock)) {
      return rebuild("本輪個人記憶或成員改變", true);
    }
    if (transcript.system !== systemContent) return rebuild("system 內容改變", true);
    if (now - transcript.lastUsedAt > TRANSCRIPT_IDLE_TTL_MS) return rebuild("閒置逾時", true);
    const watermark = transcript.watermarkId;
    if (entries) {
      if (watermark === undefined) return rebuild("逐字稿沒有訊息水位", true);
      if (triggerId !== undefined && compareMessageId(triggerId, watermark) <= 0) {
        return rebuild("觸發訊息早於已納入的訊息", true);
      }
      if (
        context?.fetchSaturated &&
        context.oldestFetchedId !== undefined &&
        compareMessageId(context.oldestFetchedId, watermark) > 0
      ) {
        return rebuild("新訊息超出抓取範圍，無法銜接", true);
      }
    }

    // 延續：上一輪送出的陣列原封不動，往後追加 上一輪回覆 → 頻道新訊息 → 有變動的脈絡 → 本次提問。
    const newEntries =
      entries && watermark !== undefined
        ? entries.filter(
            (entry) =>
              compareMessageId(entry.id, watermark) > 0 &&
              entry.id !== triggerId &&
              !transcript.ownIds.has(entry.id),
          )
        : [];
    const sections = new Map(transcript.sections);
    const memorySent = new Map(transcript.memorySent);
    const blocks: string[] = [];
    if (archiveBlock) blocks.push(archiveBlock);
    if (memoryBlock) {
      if (memorySent.get(memoryKey) !== memoryBlock) {
        blocks.push(memoryBlock);
        memorySent.set(memoryKey, memoryBlock);
      }
    } else if (!context?.formatMemory && memorySent.get(memoryKey)) {
      blocks.push(`（先前「${memoryOwner}」的個人記憶已不適用）`);
      // 舊記憶文字仍在逐字稿裡：保留鍵（空字串），之後 invalidateTranscripts({ memoryKey }) 才比對得到。
      memorySent.set(memoryKey, "");
    }
    // 以呼叫端「有提供」的段落判斷是否消失；只是因預算被略過的段落不算消失。
    const providedKeys = new Set(turnSections.map((section) => section.key));
    for (const key of [...sections.keys()]) {
      if (providedKeys.has(key)) continue;
      blocks.push(`（先前的〈${key}〉已不適用）`);
      sections.delete(key);
    }
    for (const section of acceptedSections) {
      if (section.always) {
        blocks.push(section.text);
      } else if (sections.get(section.key) !== section.text) {
        blocks.push(section.text);
        sections.set(section.key, section.text);
      }
    }
    const pending: HistoryEntry = {
      id: transcript.pendingLastId ?? "", role: "assistant", content: transcript.pendingReply,
    };
    const appended: LlmMessage[] = [
      ...groupHistory([pending, ...newEntries]).map(asHistory),
      ...toContextMessages(blocks),
      ...earlierUserMessages,
      finalUserMessage,
    ];
    // transcript.tokens 已含上一輪回覆（端點有回報用量時是實際值），這裡只加新追加部分的估計與工具保留。
    const addedText = String(appended[0]!.content).slice(transcript.pendingReply.length);
    let estimated = transcript.tokens + toolOverheadTokens + estimateTokens(addedText);
    for (let i = 1; i < appended.length; i++) estimated += estimateLlmMessageTokens(appended[i]!);
    if (estimated > Math.floor(this.promptBudget * TRANSCRIPT_BUDGET_RATIO)) {
      return rebuild(BUDGET_REBUILD_REASON, true);
    }

    let watermarkId = maxMessageId(watermark, triggerId);
    for (const entry of entries ?? []) watermarkId = maxMessageId(watermarkId, entry.id);
    const turnIds = new Set(transcript.turnIds);
    if (triggerId !== undefined) turnIds.add(triggerId);
    while (turnIds.size > MAX_TRANSCRIPT_TURN_IDS) {
      const oldest = turnIds.values().next().value;
      if (oldest === undefined) break;
      turnIds.delete(oldest);
    }
    return {
      messages: [...transcript.messages, ...appended],
      historyUserMessages,
      layout: { channelId, mode: "append" },
      draft: {
        system: systemContent,
        watermarkId,
        pendingTriggerId: triggerId,
        ownIds: transcript.ownIds,
        turnIds,
        sections,
        memorySent,
        isolated: context?.isolateMemory,
        allowThreadsHints: context?.allowThreadsHints,
        createdAt: transcript.createdAt,
      },
    };
  }
}

/** 轉成可直接顯示給使用者的繁體中文訊息，不洩漏內部細節。 */
export function describeError(error: unknown): string {
  if (error instanceof QueueFullError) {
    return "大肥魚現在排隊的人太多了，請稍後再問一次。";
  }
  if (error instanceof LlmError) {
    switch (error.kind) {
      case "timeout":
        return "大肥魚思考太久了（模型回應逾時），請稍後再試。";
      case "network":
        return "大肥魚現在連不上腦袋（模型服務無法連線），請稍後再試。";
      case "vision_unsupported":
        return "大肥魚目前的模型服務沒有開啟看圖功能，請改用文字說明或開啟模型的視覺模式。";
      case "http":
        return "大肥魚的腦袋出了點狀況（模型服務回報錯誤），請稍後再試。";
      case "empty":
        return "大肥魚這次想不出要說什麼，請換個說法再問一次。";
      case "invalid_response":
        return "大肥魚聽不懂腦袋回傳的內容（模型回應格式錯誤），請稍後再試。";
    }
  }
  return "大肥魚剛剛出了點狀況，請稍後再試。";
}
