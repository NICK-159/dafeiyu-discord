import { LlmError, type ChatCompleter, type ChatMessage } from "./llm.js";
import { MESSAGE_OVERHEAD_TOKENS, estimateMessageTokens, truncateToTokens } from "./text.js";

const DEFAULT_SAFETY_TOKENS = 128;
const DEFAULT_MAX_INPUT_TOKENS = 1000;
const MIN_USER_TOKENS = 256;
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

export interface Replier {
  reply(channelId: string, text: string, speaker?: string): Promise<string>;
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
  maxInputTokens?: number;
  maxChannels?: number;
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
  private readonly maxInputTokens: number;
  private readonly formatReply: ((text: string) => string) | undefined;

  constructor(options: ChatEngineOptions) {
    this.persona = options.persona;
    this.completer = options.completer;
    this.queue = new SerialQueue(options.queueMaxPending);
    this.histories = new ChannelHistories(options.historyMaxMessages, options.maxChannels);
    this.maxInputTokens = options.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
    this.formatReply = options.formatReply;
    this.promptBudget =
      options.contextTokens - options.maxOutputTokens - (options.safetyTokens ?? DEFAULT_SAFETY_TOKENS);
    this.systemTokens = estimateMessageTokens(options.persona);
    if (this.promptBudget - this.systemTokens < MIN_USER_TOKENS) {
      throw new RangeError("人設檔過長或輸出 token 設定過大，無法在上下文預算內容納對話");
    }
  }

  /** 所有請求（不分頻道）都經由同一個序列佇列；失敗時不寫入歷史。 */
  reply(channelId: string, text: string, speaker?: string, referenceData?: string): Promise<string> {
    const label = speaker ? sanitizeSpeaker(speaker) : "";
    const userContent = label ? `${label}：${text}` : text;
    return this.queue.enqueue(async () => {
      const messages = this.buildPrompt(channelId, userContent, referenceData);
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

  private buildPrompt(channelId: string, userContent: string, referenceData?: string): ChatMessage[] {
    const room = this.promptBudget - this.systemTokens;
    const maxUserTokens = Math.min(this.maxInputTokens, room - MESSAGE_OVERHEAD_TOKENS);
    const content = truncateToTokens(userContent, maxUserTokens);
    let remaining = room - estimateMessageTokens(content);
    const referenceMessages: ChatMessage[] = [];
    if (referenceData && estimateMessageTokens(referenceData) <= remaining) {
      referenceMessages.push({ role: "user", content: referenceData });
      remaining -= estimateMessageTokens(referenceData);
    }

    const history = this.histories.get(channelId);
    const selected: ChatMessage[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const message = history[i];
      if (!message) continue;
      const cost = estimateMessageTokens(message.content);
      if (cost > remaining) break;
      remaining -= cost;
      selected.unshift(message);
    }
    while (selected[0]?.role === "assistant") selected.shift();

    return [
      { role: "system", content: this.persona },
      ...selected,
      ...referenceMessages,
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
