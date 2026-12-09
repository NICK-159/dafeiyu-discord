import { DEFAULT_BUDGET_PERCENTAGES, type BudgetPercentages } from "../config.js";
import { LlmError, type ChatCompleter, type ChatMessage, type LlmMessage } from "./llm.js";
import {
  MESSAGE_OVERHEAD_TOKENS,
  estimateMessageTokens,
  stripSpeechLanguageTags,
  truncateToTokens,
} from "./text.js";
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
  /** 本輪隨提問一起送出的圖片（不會把 base64 存進短期對話歷史）。 */
  images?: readonly ImageInput[];
  /**
   * 單次請求額外附加到 system prompt 尾端的動態脈絡（例如目前時間、心情、日記與 Discord 互動規則）。
   * 傳入陣列時每個元素各自獨立計算預算並依序附加，單一過長段落只會略過自己，不會連帶丟掉其他段落。
   */
  extraSystemPrompt?: string | readonly string[];
  /**
   * 多段使用者發言（例如語音頻道多人輪流發言）：非空時取代 `text` 與 `speaker`，
   * 每段各自成為一則依序排列的 `role:user` 訊息並原樣使用（呼叫端需自行加上「名字：」標示，不再自動加前綴）。
   * 圖片附在最後一段；超出本次訊息預算時先整段丟棄最舊的發言，僅最後一段單獨過長時才截斷；
   * 每段都會寫入短期歷史，之後才寫入助理回覆。
   */
  userTurns?: readonly string[];
  /** 單次請求專用的原始回覆前處理（於寫入歷史與繁體轉換前執行，例如擷取 [react:...] 與 [followup:...]）。 */
  onRawReply?: (rawReply: string) => string;
  /** 單次請求在繁體轉換後、剝除 [ja]/[en] 語音語系標記前呼叫（供多語 TTS 取得精準語系標記）。 */
  onFormattedReply?: (formattedReply: string) => void;
  /** 佇列優先權：語音提問使用 high 排在一般文字請求之前。 */
  priority?: QueuePriority;
  /** 本次請求略過 Live2D 提示詞注入與動作觸發（例如語音連線中讓文字純回覆，不搶 Live2D）。 */
  skipLive2d?: boolean;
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
  /** 每次組裝 prompt 時動態附加於 system prompt 尾端的補充段落（例如 Live2D 可用表情）。 */
  getSystemPromptAddon?: (channelId: string, opts?: { skipLive2d?: boolean }) => string | undefined;
  /** 在寫入歷史與繁體轉換前處理模型原始回覆（例如剝除內聯 Live2D 標籤並觸發動作）。 */
  transformReply?: (rawReply: string, channelId: string, opts?: { skipLive2d?: boolean }) => string;
  formatReply?: (text: string) => string;
  tools?: ToolRegistry;
  maxToolRounds?: number;
  onToolCall?: (name: string, args: string) => void;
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

export class ChatEngine implements Replier {
  private readonly persona: string;
  private readonly completer: ChatCompleter;
  private readonly queue: SerialQueue;
  private readonly histories: ChannelHistories;
  private readonly promptBudget: number;
  private readonly systemTokens: number;
  private readonly toolOverheadTokens: number;
  private readonly budgetPercentages: BudgetPercentages;
  private readonly getSystemPromptAddon:
    | ((channelId: string, opts?: { skipLive2d?: boolean }) => string | undefined)
    | undefined;
  private readonly transformReply:
    | ((rawReply: string, channelId: string, opts?: { skipLive2d?: boolean }) => string)
    | undefined;
  private readonly formatReply: ((text: string) => string) | undefined;
  private readonly tools: ToolRegistry | undefined;
  private readonly maxToolRounds: number;
  private readonly onToolCall: ((name: string, args: string) => void) | undefined;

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
    this.getSystemPromptAddon = options.getSystemPromptAddon;
    this.transformReply = options.transformReply;
    this.formatReply = options.formatReply;
    this.tools = options.tools && options.tools.size > 0 ? options.tools : undefined;
    this.maxToolRounds = options.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS;
    if (!Number.isInteger(this.maxToolRounds) || this.maxToolRounds < 1 || this.maxToolRounds > 5) {
      throw new RangeError("maxToolRounds 必須是介於 1 與 5 之間的整數");
    }
    this.onToolCall = options.onToolCall;
    this.promptBudget =
      options.contextTokens - options.maxOutputTokens - (options.safetyTokens ?? DEFAULT_SAFETY_TOKENS);
    this.systemTokens = estimateMessageTokens(options.persona);
    this.toolOverheadTokens =
      this.tools && this.completer.completeWithTools
        ? this.tools.estimateDefinitionsTokens() + TOOL_RESULT_RESERVE_TOKENS
        : 0;
    if (this.promptBudget - this.systemTokens - this.toolOverheadTokens < MIN_DYNAMIC_TOKENS) {
      throw new RangeError("人設檔過長、工具過多或輸出 token 設定過大，無法在上下文預算內容納對話");
    }
  }

  /** 所有請求（不分頻道）都經由同一個序列佇列；失敗時不寫入歷史。 */
  reply(channelId: string, text: string, speaker?: string, context?: ReplyContext): Promise<string> {
    const turns = context?.userTurns?.filter((turn) => turn.trim().length > 0) ?? [];
    // 多段 userTurns 時不使用 speaker，因此也不做發話者標籤剝除（label 為空字串）
    const label = turns.length === 0 && speaker ? sanitizeSpeaker(speaker) : "";
    const userContents = turns.length > 0 ? [...turns] : [label ? `${label}：${text}` : text];
    return this.queue.enqueue(async () => {
      const { messages, historyUserMessages } = this.buildPrompt(channelId, userContents, context);
      const rawAnswer = await this.completeTurn(messages);
      const afterContext = context?.onRawReply ? context.onRawReply(rawAnswer) : rawAnswer;
      const hookOpts = context?.skipLive2d ? { skipLive2d: true } : undefined;
      const transformed = this.transformReply
        ? this.transformReply(afterContext, channelId, hookOpts)
        : afterContext;
      const cleanedEcho = label ? stripLeakedSpeakerEcho(transformed, label) : transformed;
      const safeText = cleanedEcho.trim() || "……";
      const formatted = this.formatReply ? this.formatReply(safeText) : safeText;
      context?.onFormattedReply?.(formatted);
      const answer = stripSpeechLanguageTags(formatted).trim() || "……";
      for (const userMessage of historyUserMessages) {
        this.histories.append(channelId, userMessage);
      }
      this.histories.append(channelId, { role: "assistant", content: answer });
      return answer;
    }, context?.priority ?? "normal");
  }

  private async completeTurn(initialMessages: LlmMessage[]): Promise<string> {
    if (!this.tools || !this.completer.completeWithTools) {
      return this.completer.complete(initialMessages);
    }

    const definitions = this.tools.definitions;
    const turnMessages: LlmMessage[] = [...initialMessages];

    for (let round = 0; round < this.maxToolRounds; round++) {
      const turn = await this.completer.completeWithTools(turnMessages, definitions);
      if (turn.type === "text") return turn.content;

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
      for (const call of calls) {
        this.onToolCall?.(call.name, call.arguments);
        const result = await this.tools.execute(call, perCallMaxTokens);
        turnMessages.push({
          role: "tool",
          tool_call_id: call.id,
          content: result,
        });
      }
    }

    // 達工具輪數上限後，最後一次不附帶 tools，強制模型整理出最終回覆。
    const finalTurn = await this.completer.completeWithTools(turnMessages);
    if (finalTurn.type !== "text") {
      throw new LlmError("invalid_response", "模型在工具執行後未回傳最終回覆文字");
    }
    return finalTurn.content;
  }

  resetChannel(channelId: string): void {
    this.histories.clear(channelId);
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
    context?: ReplyContext,
  ): { messages: LlmMessage[]; historyUserMessages: ChatMessage[] } {
    const images = context?.images ?? [];
    const hookOpts = context?.skipLive2d ? { skipLive2d: true } : undefined;
    const extra = context?.extraSystemPrompt;
    const extraParts: readonly (string | undefined)[] =
      typeof extra === "string" ? [extra] : (extra ?? []);
    const addonParts = [
      this.getSystemPromptAddon?.(channelId, hookOpts),
      ...extraParts,
    ]
      .map((s) => s?.trim())
      .filter((s): s is string => Boolean(s));
    let systemContent = this.persona;
    let systemTokens = this.systemTokens;
    for (const part of addonParts) {
      const candidate = `${systemContent}\n\n${part}`;
      const candidateTokens = estimateMessageTokens(candidate);
      if (this.promptBudget - candidateTokens - this.toolOverheadTokens >= MIN_DYNAMIC_TOKENS) {
        systemContent = candidate;
        systemTokens = candidateTokens;
      }
    }
    const baseDynamicBudget = this.promptBudget - systemTokens - this.toolOverheadTokens;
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

    // 順序 1：system prompt（含動態補充段）→ 提問者個人記憶 → RAG 結果 → 近期頻道對話 → 使用者這次的訊息（多段發言依序排列）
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
