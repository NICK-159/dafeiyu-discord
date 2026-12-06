import { DEFAULT_BUDGET_PERCENTAGES, type BudgetPercentages } from "./config.js";
import { LlmError, type ChatCompleter, type ChatMessage } from "./llm.js";
import { MESSAGE_OVERHEAD_TOKENS, estimateMessageTokens, truncateToTokens } from "./text.js";

const DEFAULT_SAFETY_TOKENS = 128;
const MIN_DYNAMIC_TOKENS = 256;
const MAX_SPEAKER_LENGTH = 32;

export class QueueFullError extends Error {
  constructor() {
    super("等待中的請求已達上限");
    this.name = "QueueFullError";
  }
}

const noop = (): void => undefined;

/** 全域序列佇列：一次只執行一個任務；任務失敗不會中斷後續任務。 */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  constructor(private readonly maxPending: number) {
    if (!Number.isInteger(maxPending) || maxPending < 1) {
      throw new RangeError("maxPending 必須是大於等於 1 的整數");
    }
  }

  get size(): number {
    return this.pending;
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending >= this.maxPending) return Promise.reject(new QueueFullError());
    this.pending += 1;
    const run = this.tail.then(() => task());
    this.tail = run.then(noop, noop);
    return run.finally(() => {
      this.pending -= 1;
    });
  }
}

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

export interface ReplyContext {
  /** 依百分比分配到的內容 token 上限動態組裝個人記憶區塊。 */
  formatMemory?: (maxContentTokens: number) => string | undefined;
  /** 依百分比分配到的內容 token 上限動態組裝 RAG 檢索區塊。 */
  formatArchive?: (maxContentTokens: number) => string | undefined;
  historyOverride?: ChatMessage[];
}

export interface Replier {
  reply(channelId: string, text: string, speaker?: string, context?: ReplyContext): Promise<string>;
  resetChannel(channelId: string): void | Promise<void>;
}

export interface ChatEngineOptions {
  persona: string;
  completer: ChatCompleter;
  contextTokens: number;
  maxOutputTokens: number;
  historyMaxMessages: number;
  queueMaxPending: number;
  safetyTokens?: number;
  maxChannels?: number;
  budgetPercentages?: BudgetPercentages;
  formatReply?: (text: string) => string;
}

function sanitizeSpeaker(speaker: string): string {
  const cleaned = speaker.replace(/[\r\n\t：:]+/g, " ").trim();
  return Array.from(cleaned).slice(0, MAX_SPEAKER_LENGTH).join("");
}

export class ChatEngine implements Replier {
  private readonly persona: string;
  private readonly completer: ChatCompleter;
  private readonly queue: SerialQueue;
  private readonly histories: ChannelHistories;
  private readonly promptBudget: number;
  private readonly systemTokens: number;
  private readonly budgetPercentages: BudgetPercentages;
  private readonly formatReply: ((text: string) => string) | undefined;

  constructor(options: ChatEngineOptions) {
    this.persona = options.persona;
    this.completer = options.completer;
    this.queue = new SerialQueue(options.queueMaxPending);
    this.histories = new ChannelHistories(options.historyMaxMessages, options.maxChannels);
    this.budgetPercentages = options.budgetPercentages ?? DEFAULT_BUDGET_PERCENTAGES;
    const sum =
      this.budgetPercentages.memory +
      this.budgetPercentages.archive +
      this.budgetPercentages.history;
    if (sum !== 100 || this.budgetPercentages.userMax < 10 || this.budgetPercentages.userMax > 80) {
      throw new RangeError("記憶／RAG／近期對話預算比例總和必須為 100，且本次訊息上限須介於 10%～80%");
    }
    this.formatReply = options.formatReply;
    this.promptBudget =
      options.contextTokens - options.maxOutputTokens - (options.safetyTokens ?? DEFAULT_SAFETY_TOKENS);
    this.systemTokens = estimateMessageTokens(options.persona);
    if (this.promptBudget - this.systemTokens < MIN_DYNAMIC_TOKENS) {
      throw new RangeError("人設檔過長或輸出 token 設定過大，無法在上下文預算內容納對話");
    }
  }

  /** 所有請求（不分頻道）都經由同一個序列佇列；失敗時不寫入歷史。 */
  reply(channelId: string, text: string, speaker?: string, context?: ReplyContext): Promise<string> {
    const label = speaker ? sanitizeSpeaker(speaker) : "";
    const userContent = label ? `${label}：${text}` : text;
    return this.queue.enqueue(async () => {
      const messages = this.buildPrompt(channelId, userContent, context);
      const rawAnswer = await this.completer.complete(messages);
      const answer = this.formatReply ? this.formatReply(rawAnswer) : rawAnswer;
      const sentUser = messages[messages.length - 1];
      if (sentUser) this.histories.append(channelId, sentUser);
      this.histories.append(channelId, { role: "assistant", content: answer });
      return answer;
    });
  }

  resetChannel(channelId: string): void {
    this.histories.clear(channelId);
  }

  /** 將任務排入共用序列佇列（例如 LLM RAG 查詢判斷）。 */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    return this.queue.enqueue(task);
  }

  /** 若目前佇列閒置，將背景任務排入共用序列佇列執行；若已有對話等待則直接略過。 */
  runWhenIdle<T>(task: () => Promise<T>): Promise<T | undefined> {
    if (this.queue.size > 0) return Promise.resolve(undefined);
    return this.queue.enqueue(task);
  }

  private buildPrompt(channelId: string, userContent: string, context?: ReplyContext): ChatMessage[] {
    const dynamicBudget = this.promptBudget - this.systemTokens;

    // 方案 B 第一步：本次提問採彈性上限（預設 40%），短問句只扣實際用量，長貼文不易被截斷。
    const userMaxTokens = Math.floor((dynamicBudget * this.budgetPercentages.userMax) / 100);
    const maxUserContentTokens = Math.max(1, userMaxTokens - MESSAGE_OVERHEAD_TOKENS);
    const content = truncateToTokens(userContent, maxUserContentTokens);
    const userUsed = estimateMessageTokens(content);

    // 方案 B 第二步：剩餘空間按 記憶 / RAG / 近期對話 百分比分配，未用完自動流給下一塊。
    const rest = Math.max(0, dynamicBudget - userUsed);
    const memoryBase = Math.floor((rest * this.budgetPercentages.memory) / 100);
    const archiveBase = Math.floor((rest * this.budgetPercentages.archive) / 100);
    const historyBase = rest - memoryBase - archiveBase;

    const memoryMessages: ChatMessage[] = [];
    let memoryUsed = 0;
    if (context?.formatMemory && memoryBase > MESSAGE_OVERHEAD_TOKENS) {
      const memText = context.formatMemory(memoryBase - MESSAGE_OVERHEAD_TOKENS);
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

    let historyRemaining = historyBase + rollover;
    const history = context?.historyOverride ?? this.histories.get(channelId);
    const selected: ChatMessage[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i];
      if (!message) continue;
      const cost = estimateMessageTokens(message.content);
      if (cost > historyRemaining) break;
      historyRemaining -= cost;
      selected.unshift(message);
    }
    while (selected[0]?.role === "assistant") selected.shift();

    // 順序 1：system prompt → 提問者個人記憶 → RAG 結果 → 近期頻道對話 → 使用者這次的訊息
    return [
      { role: "system", content: this.persona },
      ...memoryMessages,
      ...archiveMessages,
      ...selected,
      { role: "user", content },
    ];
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
