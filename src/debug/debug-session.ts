import type { ChatLoopOutput } from "../cli.js";
import type { BudgetPercentages, LivenessConfig } from "../config.js";
import {
  ChatEngine,
  describeError,
  sanitizeSpeaker,
  type HistoryEntry,
  type PromptLayoutInfo,
} from "../core/chat.js";
import type { ChatCompleter, ChatMessage } from "../core/llm.js";
import { sanitizeMentions } from "../core/text.js";
import { LivenessTracker, parseAndStripLivenessTags } from "../discord/liveness.js";
import {
  buildTextReplyContext,
  resolveHistoryFetchLimit,
  type TextReplyContext,
} from "../discord/reply-context.js";
import type { SequencedArchivedMessage } from "../memory/archive.js";
import { createRagPlanner, ragPlannerTokenLimit, type RagPlanner } from "../memory/rag.js";
import type { ToolRegistry } from "../tools/tools.js";
import {
  createRecordingCompleter,
  formatRecordedCalls,
  type RecordedLlmCall,
} from "./prompt-recorder.js";
import type { ReadOnlyDebugSources } from "./readonly-sources.js";

/** 未選定頻道時使用的模擬頻道 ID（不會出現在資料庫中）。 */
export const DEBUG_LOCAL_CHANNEL = "debug:local";
/** 陌生人使用的假成員 ID：非數字，不可能與 Discord snowflake 或資料庫既有成員相同。 */
export const DEBUG_STRANGER_ID = "debug-stranger";
export const DEFAULT_STRANGER_NAME = "路人";

const WHO_MEMBER_LIMIT = 50;
const WHO_AUTHOR_LIMIT = 30;
const STRANGER_KEYWORDS = new Set(["陌生人", "stranger"]);

export interface DebugIdentity {
  id: string;
  name: string;
  kind: "member" | "stranger";
}

export interface DebugSessionOptions {
  persona: string;
  /** 主對話模型；會被包上一層紀錄用 decorator。 */
  completer: ChatCompleter;
  /** 輔助模型（RAG 查詢規劃）；同樣會被包上一層紀錄用 decorator。 */
  auxCompleter: ChatCompleter;
  sources: ReadOnlyDebugSources;
  contextTokens: number;
  maxOutputTokens: number;
  historyMaxMessages: number;
  queueMaxPending: number;
  budgetPercentages?: BudgetPercentages;
  /** 是否採用利於端點對話快取的「逐字稿追加」版面（預設 true，同 PROMPT_CACHE_LAYOUT）。 */
  promptCacheLayout?: boolean;
  memoryEnabled: boolean;
  archiveEnabled: boolean;
  liveness: LivenessConfig;
  formatText?: (text: string) => string;
  tools?: ToolRegistry | null;
  /** 大肥魚的 Discord 使用者 ID，用來在歸檔歷史中分辨 assistant；未提供時全部視為 user。 */
  botId?: string;
  now?: () => number;
}

export interface DebugTurnResult {
  identity: DebugIdentity;
  guildId: string | null;
  channelId: string | null;
  /** 本輪送出時帶入的近期對話則數（裁切前）。 */
  historyCount: number;
  context: TextReplyContext;
  /** 成功時為最終回覆文字；失敗時為給使用者看的錯誤說明。 */
  answer: string;
  ok: boolean;
  /** 失敗時的原始錯誤訊息（僅供本機除錯）。 */
  errorDetail?: string;
  reaction?: string;
  followup?: string;
  /** 補話是否通過冷卻檢查（真實環境下才會送出）。 */
  followupAllowed: boolean;
  mood: string;
  llmCalls: RecordedLlmCall[];
  toolCalls: string[];
  /** 快取版面下本輪 prompt 的組裝方式（延續上一輪逐字稿或整批重建與原因）。 */
  promptLayout?: PromptLayoutInfo;
}

function formatTaipeiTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).slice(0, 16);
}

/**
 * 本機唯讀模擬的工作階段：持有目前的伺服器／頻道／發話身分與模擬對話歷史，
 * 以與 Discord 文字路徑相同的 buildTextReplyContext 組裝上下文後呼叫 ChatEngine。
 * 全程只讀資料庫：不寫頻道歷史、不抽取記憶、不寫小日記；心情與冷卻只存在本次執行的記憶體中。
 */
export class DebugChatSession {
  readonly tracker: LivenessTracker;
  private readonly engine: ChatEngine;
  private readonly auxCompleter: ChatCompleter;
  private readonly ragPlanner: RagPlanner;
  private readonly sources: ReadOnlyDebugSources;
  private readonly options: DebugSessionOptions;
  private calls: RecordedLlmCall[] = [];
  private toolCalls: string[] = [];
  private guild: string | null = null;
  private channel: string | null = null;
  private currentIdentity: DebugIdentity = {
    id: DEBUG_STRANGER_ID,
    name: DEFAULT_STRANGER_NAME,
    kind: "stranger",
  };
  /** 模擬的頻道訊息（歸檔種子帶歸檔訊息 ID，模擬輪帶遞增的合成 ID），比照 Discord 路徑交給引擎判斷差集。 */
  private history: HistoryEntry[] = [];
  /** 目前頻道歸檔種子訊息的 ID（對應 Discord 即時讀取的近期訊息，RAG 檢索時排除）。 */
  private seedIds = new Set<string>();
  /** 下一個合成訊息 ID：恆大於歸檔種子與先前模擬輪的 ID。 */
  private nextSyntheticId = 1n;
  private lastLayout: PromptLayoutInfo | undefined;
  showDebug = false;
  showPrompt = false;

  constructor(options: DebugSessionOptions) {
    this.options = options;
    this.sources = options.sources;
    const record = (call: RecordedLlmCall): void => {
      this.calls.push(call);
    };
    this.auxCompleter = createRecordingCompleter(options.auxCompleter, "RAG 規劃（輔助模型）", record);
    this.tracker = new LivenessTracker({
      followupCooldownMs: options.liveness.followupCooldownMs,
      nameTriggerCooldownMs: options.liveness.nameTriggerCooldownMs,
      ...(options.now ? { now: options.now } : {}),
    });
    const tools = options.tools ?? undefined;
    // 直接使用 ChatEngine：不經 RememberingChat（會寫入記憶並排程自動抽取），
    // 也不設定 getSystemPromptAddon（互動節奏段落已由 buildTextReplyContext 帶入，避免重複注入）。
    this.engine = new ChatEngine({
      persona: options.persona,
      completer: createRecordingCompleter(options.completer, "主模型", record),
      contextTokens: options.contextTokens,
      maxOutputTokens: options.maxOutputTokens,
      historyMaxMessages: options.historyMaxMessages,
      queueMaxPending: options.queueMaxPending,
      ...(options.budgetPercentages ? { budgetPercentages: options.budgetPercentages } : {}),
      ...(options.promptCacheLayout !== undefined ? { promptCacheLayout: options.promptCacheLayout } : {}),
      // 比照 Discord 文字路徑的 transformReply：兜底剝除殘留的 [react/mood/followup] 標籤。
      transformReply: (raw, channelId, opts) => {
        const parsed = parseAndStripLivenessTags(raw);
        if (parsed.mood && options.liveness.moodEnabled) {
          this.tracker.setMood(channelId, parsed.mood, opts?.moodOwner);
        }
        return parsed.text;
      },
      ...(options.formatText ? { formatReply: options.formatText } : {}),
      ...(tools ? { tools, onToolCall: (name: string) => void this.toolCalls.push(name) } : {}),
      onPromptLayout: (info) => {
        this.lastLayout = info;
      },
      ...(options.now ? { now: options.now } : {}),
    });
    // 比照正式流程：RAG 查詢規劃走輔助模型並排入同一條序列佇列；快取版面下延續上一輪的判斷請求。
    this.ragPlanner = createRagPlanner({
      completer: this.auxCompleter,
      enabled: options.promptCacheLayout ?? true,
      runInQueue: (task) => this.engine.enqueue(task),
      getEpoch: () => this.engine.getTranscriptEpoch(),
      maxTokens: ragPlannerTokenLimit(options.contextTokens, options.maxOutputTokens),
      ...(options.now ? { now: options.now } : {}),
    });

    const guilds = this.sources.listGuilds();
    if (guilds.length === 1) this.guild = guilds[0]!.guildId;
  }

  get guildId(): string | null {
    return this.guild;
  }

  get channelId(): string | null {
    return this.channel;
  }

  get identity(): DebugIdentity {
    return { ...this.currentIdentity };
  }

  /** 目前模擬對話歷史的副本（歸檔種子＋本次模擬輪）。 */
  getHistory(): ChatMessage[] {
    return this.history.map(({ role, content }) => ({ role, content }));
  }

  private allocateMessageId(): string {
    const id = this.nextSyntheticId;
    this.nextSyntheticId += 1n;
    return id.toString();
  }

  /** 近期對話則數上限：與 Discord 文字路徑每次讀取頻道訊息的則數採同一個計算。 */
  private get historyLimit(): number {
    return resolveHistoryFetchLimit(this.options.historyMaxMessages);
  }

  private get engineChannelId(): string {
    return this.channel ?? DEBUG_LOCAL_CHANNEL;
  }

  private describeIdentity(): string {
    const who = this.currentIdentity;
    return who.kind === "stranger" ? `${who.name}（陌生人）` : `${who.name}（成員 ${who.id}）`;
  }

  describeStatus(): string {
    return `目前：伺服器 ${this.guild ?? "未選"}｜頻道 ${this.channel ?? "未選"}｜身分 ${this.describeIdentity()}｜模擬歷史 ${this.history.length} 則\n`;
  }

  /** /who：唯讀列出伺服器、成員與頻道。 */
  describeWho(): string {
    const lines: string[] = [this.describeStatus().trimEnd()];
    const guilds = this.sources.listGuilds();
    lines.push(`伺服器（${guilds.length}）：`);
    if (guilds.length === 0) lines.push("  （資料庫中沒有任何伺服器的記憶或人設）");
    for (const guild of guilds) {
      const mark = guild.guildId === this.guild ? "*" : " ";
      lines.push(
        `  ${mark} ${guild.guildId}（${guild.hasPersona ? "有" : "無"}人設｜有記憶的成員 ${guild.memberCount} 人｜記憶 ${guild.factCount} 筆）`,
      );
    }

    const memberIds = new Set<string>();
    if (this.guild) {
      const members = this.sources.listGuildMembers(this.guild);
      lines.push(`伺服器 ${this.guild} 有記憶的成員（${members.length}）：`);
      if (members.length === 0) lines.push("  （沒有任何成員記憶）");
      for (const member of members.slice(0, WHO_MEMBER_LIMIT)) {
        lines.push(`    ${member.id}  ${member.name}  記憶 ${member.factCount} 筆`);
      }
      if (members.length > WHO_MEMBER_LIMIT) {
        lines.push(`    …另有 ${members.length - WHO_MEMBER_LIMIT} 人未列出`);
      }
      for (const member of members) memberIds.add(member.id);
    } else if (guilds.length > 1) {
      lines.push("（有多個伺服器，請先用 /guild 伺服器ID 選定後再看成員）");
    }

    const channels = this.sources.listChannels();
    lines.push(`頻道（${channels.length}；資料庫未記錄頻道名稱與所屬伺服器，以下為全部歸檔頻道）：`);
    if (channels.length === 0) lines.push("  （沒有任何頻道歸檔）");
    for (const channel of channels) {
      const mark = channel.channelId === this.channel ? "*" : " ";
      const last = channel.lastMessageAt === null ? "無訊息" : `最後訊息 ${formatTaipeiTime(channel.lastMessageAt)}`;
      lines.push(
        `  ${mark} ${channel.channelId}  ${channel.messageCount} 則｜${last}｜${channel.hasDiary ? "有" : "無"}小日記`,
      );
    }

    if (this.channel) {
      const others = this.sources.listAuthors(this.channel).filter((author) => !memberIds.has(author.id));
      if (others.length > 0) {
        lines.push(`頻道 ${this.channel} 中沒有個人記憶的發話者（${others.length}）：`);
        for (const author of others.slice(0, WHO_AUTHOR_LIMIT)) {
          const botMark = author.id === this.options.botId ? "（大肥魚本人）" : "";
          lines.push(`    ${author.id}  ${author.name}  ${author.messageCount} 則${botMark}`);
        }
        if (others.length > WHO_AUTHOR_LIMIT) {
          lines.push(`    …另有 ${others.length - WHO_AUTHOR_LIMIT} 人未列出`);
        }
      }
    }
    return lines.join("\n") + "\n";
  }

  /** /guild [伺服器ID]：無參數時列出，有參數時切換。 */
  selectGuild(arg: string): string {
    const guilds = this.sources.listGuilds();
    if (!arg) {
      if (guilds.length === 0) return "資料庫中沒有任何伺服器的記憶或人設。\n";
      const list = guilds
        .map((g) => `  ${g.guildId === this.guild ? "*" : " "} ${g.guildId}（${g.hasPersona ? "有" : "無"}人設｜記憶 ${g.factCount} 筆）`)
        .join("\n");
      return `伺服器清單（* 為目前選定；用 /guild 伺服器ID 切換）：\n${list}\n`;
    }
    if (!guilds.some((g) => g.guildId === arg)) {
      return `找不到伺服器 ${arg}；請用 /guild 查看可用的伺服器 ID。\n`;
    }
    this.guild = arg;
    return `已切換到伺服器 ${arg}。身分維持 ${this.describeIdentity()}，個人記憶與人設改以此伺服器查詢。\n`;
  }

  private toHistory(messages: readonly SequencedArchivedMessage[]): HistoryEntry[] {
    const botId = this.options.botId;
    const history: HistoryEntry[] = [];
    for (const message of messages) {
      const content = message.content.trim();
      if (!content) continue;
      if (botId && message.authorId === botId) {
        history.push({ id: message.messageId, role: "assistant", content });
        continue;
      }
      const label = sanitizeSpeaker(message.speaker);
      history.push({
        id: message.messageId,
        role: "user",
        content: label ? `${label}：${content}` : content,
      });
    }
    return history;
  }

  /** /channel [頻道ID|off]：選定即視為記憶頻道，並以歸檔最後 N 則作為起始歷史。 */
  selectChannel(arg: string): string {
    if (!arg || arg.toLowerCase() === "off") {
      const had = this.channel !== null;
      this.channel = null;
      this.history = [];
      this.seedIds = new Set();
      this.engine.resetChannel(DEBUG_LOCAL_CHANNEL);
      return had
        ? "已取消頻道：之後只帶個人記憶、伺服器人設與成員公開記憶，不帶頻道歷史、小日記與歷史檢索；模擬歷史已清空。\n"
        : "目前沒有選定頻道（等同非記憶頻道）。用 /channel 頻道ID 選定，/who 可查看頻道清單。\n";
    }
    const seed = this.sources.listRecentMessages(arg, this.historyLimit);
    this.channel = arg;
    this.seedIds = new Set(seed.map((message) => message.messageId));
    this.history = this.toHistory(seed);
    // 合成 ID 接在歸檔訊息 ID 之後，引擎才能用 ID 大小判斷新舊。
    for (const message of seed) {
      if (/^\d+$/.test(message.messageId) && BigInt(message.messageId) >= this.nextSyntheticId) {
        this.nextSyntheticId = BigInt(message.messageId) + 1n;
      }
    }
    this.engine.resetChannel(arg);
    const notes: string[] = [];
    if (seed.length === 0) {
      notes.push("歸檔中沒有這個頻道的訊息，將以空歷史開始（仍視為記憶頻道）。");
    } else if (!this.options.botId) {
      notes.push("未提供大肥魚的 bot ID（--bot-id 或 DISCORD_CLIENT_ID），歸檔中大肥魚自己的發言會被當成一般成員訊息。");
    }
    return `已選定頻道 ${arg}（視為記憶頻道），載入歸檔最後 ${seed.length} 則作為起始歷史。${notes.length > 0 ? `\n（${notes.join("；")}）` : ""}\n`;
  }

  /** /as 成員名或ID｜/as 陌生人 [顯示名稱]。切換身分不清除模擬歷史（同頻道換人發言）。 */
  switchIdentity(arg: string): string {
    if (!arg) {
      return `目前身分：${this.describeIdentity()}。用法：/as 成員名或ID、/as 陌生人 [顯示名稱]。\n`;
    }
    const [first, ...restParts] = arg.split(/\s+/);
    if (first && STRANGER_KEYWORDS.has(first.toLowerCase())) {
      const name = sanitizeSpeaker(restParts.join(" ")) || DEFAULT_STRANGER_NAME;
      this.currentIdentity = { id: DEBUG_STRANGER_ID, name, kind: "stranger" };
      return `已切換為陌生人「${name}」（資料庫中不存在的假成員，沒有個人記憶）。\n`;
    }

    // 候選：目前伺服器有記憶的成員優先，其次是只出現在頻道歷史的發話者。
    const candidates = new Map<string, { id: string; name: string; note: string }>();
    if (this.guild) {
      for (const member of this.sources.listGuildMembers(this.guild)) {
        candidates.set(member.id, { id: member.id, name: member.name, note: `記憶 ${member.factCount} 筆` });
      }
    }
    for (const author of this.sources.listAuthors()) {
      if (author.id === this.options.botId) continue;
      if (!candidates.has(author.id)) {
        candidates.set(author.id, { id: author.id, name: author.name, note: "僅出現在頻道歷史，無個人記憶" });
      }
    }

    const needle = arg.toLowerCase();
    const byId = candidates.get(arg);
    let matches = byId ? [byId] : [...candidates.values()].filter((c) => c.name.toLowerCase() === needle);
    if (matches.length === 0) {
      matches = [...candidates.values()].filter((c) => c.name.toLowerCase().includes(needle));
    }
    if (matches.length === 0) {
      return `找不到成員「${arg}」。用 /who 查看可用成員，或用 /as 陌生人 [顯示名稱] 模擬不在資料庫中的人。\n`;
    }
    if (matches.length > 1) {
      const list = matches
        .slice(0, 20)
        .map((c) => `    ${c.id}  ${c.name}（${c.note}）`)
        .join("\n");
      return `有 ${matches.length} 位成員符合「${arg}」，請改用 ID 指定：\n${list}\n`;
    }
    const chosen = matches[0]!;
    this.currentIdentity = { id: chosen.id, name: chosen.name, kind: "member" };
    return `已切換為成員 ${chosen.name}（${chosen.id}；${chosen.note}）。模擬歷史保留不變。\n`;
  }

  /** /reset：清空模擬輪並捨棄歸檔種子歷史（對應真實 /reset 之後不再帶入先前訊息）。 */
  reset(): string {
    this.history = [];
    this.engine.resetChannel(this.engineChannelId);
    return this.channel
      ? "（已清除模擬短期對話與歸檔起始歷史；資料庫未變更。重新 /channel 頻道ID 可再次載入起始歷史）\n"
      : "（已清除模擬短期對話；資料庫未變更）\n";
  }

  /** 以目前身分送出一句話，回傳本輪的上下文與回覆；任何情況都不寫入資料庫。 */
  async turn(text: string): Promise<DebugTurnResult> {
    const { liveness } = this.options;
    const identity = this.identity;
    const channelId = this.engineChannelId;
    // 比照 Discord 文字路徑：取得任何脈絡之前先記下逐字稿世代。
    const transcriptEpoch = this.engine.getTranscriptEpoch();
    const historyOverride = this.getHistory();
    // 比照 Discord 文字路徑：把帶 ID 的頻道訊息、本次觸發訊息 ID 與抓取範圍交給引擎，
    // 由引擎在佇列內決定延續上一輪逐字稿或整批重建（PROMPT_CACHE_LAYOUT=false 時引擎只用 historyOverride）。
    const historyEntries = this.history.map((entry) => ({ ...entry }));
    const triggerId = this.allocateMessageId();
    const oldestFetchedId = historyEntries[0]?.id;
    this.calls = [];
    this.toolCalls = [];
    this.lastLayout = undefined;

    const context = await buildTextReplyContext(
      {
        memoryStore: this.options.memoryEnabled ? this.sources.memoryStore : null,
        archiveStore: this.options.archiveEnabled ? this.sources.archiveStore : null,
        diaryStore: liveness.diaryEnabled ? this.sources.diaryStore : null,
        guildPersonaStore: this.sources.guildPersonaStore,
        livenessTracker: this.tracker,
        liveness,
        promptCacheLayout: this.options.promptCacheLayout,
        planRag: (speaker, userText, recentHistory, meta) =>
          this.ragPlanner.plan(speaker, userText, recentHistory, meta),
      },
      {
        guildId: this.guild,
        channelId,
        authorId: identity.id,
        speaker: identity.name,
        baseText: text,
        isMemoryChannel: this.channel !== null,
        historyOverride,
        historyEntries,
        triggerId,
        transcriptEpoch,
        excludeIds: this.seedIds,
      },
    );

    let reaction: string | undefined;
    let followup: string | undefined;
    let answer: string;
    let ok = false;
    let errorDetail: string | undefined;
    try {
      answer = await this.engine.reply(channelId, text, identity.name, {
        ...context.replyOptions,
        historyEntries,
        transcriptEpoch,
        triggerId,
        ...(oldestFetchedId !== undefined ? { oldestFetchedId } : {}),
        fetchSaturated: historyEntries.length >= this.historyLimit,
        // 與 Discord 文字路徑的 onRawReply 相同：擷取反應表情、心情與補話，但只顯示、不實際送出。
        onRawReply: (rawReply) => {
          const parsed = parseAndStripLivenessTags(rawReply);
          if (parsed.reactionEmoji && liveness.reactionsEnabled) reaction = parsed.reactionEmoji;
          if (parsed.mood && liveness.moodEnabled !== false) this.tracker.setMood(channelId, parsed.mood, identity.id);
          if (parsed.followup && liveness.followupEnabled) followup = parsed.followup;
          return parsed.text;
        },
      });
      ok = true;
      this.tracker.recordInteraction(channelId);
    } catch (error) {
      answer = describeError(error);
      errorDetail = error instanceof Error ? error.message : String(error);
    }

    let followupAllowed = false;
    if (ok) {
      const label = sanitizeSpeaker(identity.name);
      // 提問沿用觸發訊息 ID、回覆另給一個合成 ID 並登記為 bot 自己的訊息：
      // 兩者的內容都已在引擎的逐字稿裡，下一輪不會被當成頻道新訊息重複送出。
      const replyId = this.allocateMessageId();
      this.history.push(
        { id: triggerId, role: "user", content: label ? `${label}：${text}` : text },
        { id: replyId, role: "assistant", content: answer },
      );
      this.engine.noteOwnMessages(channelId, [replyId], triggerId);
      const overflow = this.history.length - this.historyLimit;
      if (overflow > 0) this.history.splice(0, overflow);
      if (followup) {
        followup = sanitizeMentions(
          this.options.formatText ? this.options.formatText(followup) : followup,
        ).trim();
        followupAllowed = followup.length > 0 && this.tracker.consumeFollowupSlot(channelId);
      }
    }

    return {
      identity,
      guildId: this.guild,
      channelId: this.channel,
      historyCount: historyOverride.length,
      context,
      answer: ok ? sanitizeMentions(answer) : answer,
      ok,
      ...(errorDetail !== undefined ? { errorDetail } : {}),
      ...(ok && reaction ? { reaction } : {}),
      ...(ok && followup ? { followup } : {}),
      followupAllowed,
      mood: this.tracker.getMood(channelId, identity.id),
      llmCalls: [...this.calls],
      toolCalls: [...this.toolCalls],
      ...(this.lastLayout ? { promptLayout: this.lastLayout } : {}),
    };
  }

  /** 將一輪結果整理成終端機輸出：摘要一行、（選用）明細與完整 prompt、回覆與互動標籤。 */
  formatTurn(result: DebugTurnResult): string {
    const { context } = result;
    const out: string[] = [];
    const who =
      result.identity.kind === "stranger"
        ? `${result.identity.name}（陌生人）`
        : `${result.identity.name}（${result.identity.id}）`;
    const plan = context.ragPlan;
    const ragLabel = plan
      ? `RAG 查詢 ${plan.queries.length > 0 ? plan.queries.join("、") : "（無）"} → 命中 ${context.archiveSnippets.length} 段`
      : "RAG 未規劃";
    const memberLabel = plan && plan.members.length > 0
      ? `點名 ${plan.members.join("、")} → 命中 ${context.memberMemories.length} 人`
      : "點名（無）";
    out.push(
      [
        `[脈絡] ${who}`,
        `個人記憶 ${context.personalFacts.length} 筆`,
        ragLabel,
        memberLabel,
        `人設 ${context.guildPersonaSection ? "有" : "無"}`,
        `小日記 ${context.recentDiaries.length} 篇`,
        `近期對話 ${result.historyCount} 則`,
      ].join("｜"),
    );

    if (this.showDebug) {
      out.push(`[明細] 伺服器 ${result.guildId ?? "未選"}｜頻道 ${result.channelId ?? "未選（非記憶頻道）"}｜回覆後心情：${result.mood}`);
      out.push(`[明細] 個人記憶（${context.personalFacts.length}）：`);
      for (const fact of context.personalFacts) out.push(`    ${fact.key}＝${fact.value}`);
      out.push(
        plan
          ? `[明細] RAG 規劃結果：queries=${JSON.stringify(plan.queries)} members=${JSON.stringify(plan.members)}`
          : "[明細] RAG 規劃：未執行（沒有可檢索的來源）",
      );
      context.archiveSnippets.forEach((snippet, index) => {
        out.push(`[明細] 歷史片段 ${index + 1}（${snippet.messages.length} 則）：`);
        for (const message of snippet.messages) {
          out.push(`    ${message.speaker}：${message.content.replace(/\s+/g, " ")}`);
        }
      });
      for (const member of context.memberMemories) {
        out.push(
          `[明細] 成員公開記憶 ${member.speaker}（${member.ownerId}）：${member.facts.map((f) => `${f.key}＝${f.value}`).join("；")}`,
        );
      }
      out.push(`[明細] 伺服器人設段落：${context.guildPersonaSection ? `\n${context.guildPersonaSection}` : "（無）"}`);
      out.push(`[明細] 互動節奏與情緒提示段落：${context.livenessSection ? `\n${context.livenessSection}` : "（無）"}`);
      if (context.turnContext.length > 0) {
        out.push(
          `[明細] 本輪脈絡段落（延續輪只送有變動的段落）：\n${context.turnContext.map((section) => section.text).join("\n\n")}`,
        );
      }
      if (result.promptLayout) {
        out.push(
          result.promptLayout.mode === "append"
            ? "[明細] prompt 組裝：延續上一輪逐字稿（只往後追加）"
            : `[明細] prompt 組裝：整批重建（${result.promptLayout.reason ?? "未知原因"}）`,
        );
      }
      const callSummary = result.llmCalls.map((call) => call.label).join(" → ") || "（無）";
      out.push(
        `[明細] LLM 請求 ${result.llmCalls.length} 次：${callSummary}${result.toolCalls.length > 0 ? `｜工具呼叫：${result.toolCalls.join("、")}` : ""}`,
      );
      out.push("[明細] 個人記憶與 RAG 區塊可能因 token 預算被裁切或略過；實際送出的內容以 /prompt 為準。");
    }

    if (this.showPrompt) {
      out.push("[prompt] 本輪實際送給模型的內容：");
      out.push(formatRecordedCalls(result.llmCalls).trimEnd());
    }

    if (result.ok) {
      out.push(`大肥魚> ${result.answer}`);
      if (result.reaction) out.push(`[反應] ${result.reaction}`);
      if (result.followup) {
        out.push(
          result.followupAllowed
            ? `[補話] ${result.followup}`
            : `[補話｜冷卻中，真實環境不會送出] ${result.followup}`,
        );
      }
    } else {
      out.push(`[錯誤] ${result.answer}${result.errorDetail ? `（${result.errorDetail}）` : ""}`);
    }
    return out.join("\n") + "\n";
  }
}

export function formatDebugHelp(): string {
  return [
    "可用指令（本工具全程唯讀，不會寫入資料庫，也不會連線 Discord）：",
    "/who                    列出伺服器、成員（含記憶筆數）與頻道",
    "/as 成員名或ID          切換成指定成員發言（名稱不分大小寫；多人符合時請改用 ID）",
    "/as 陌生人 [顯示名稱]   切換成資料庫中不存在的陌生人（預設名稱「路人」）",
    "/guild [伺服器ID]       查看或切換伺服器（只有一個伺服器時自動選定）",
    "/channel 頻道ID         選定頻道（視為記憶頻道），以歸檔最後幾則訊息作為起始歷史",
    "/channel off            取消頻道（等同非記憶頻道，只帶個人記憶、人設與成員公開記憶）",
    "/debug                  切換每輪明細（記憶內容、RAG 規劃與片段、人設與情緒提示）",
    "/prompt                 切換印出完整送給模型的 messages（含 RAG 規劃與工具往返）",
    "/reset                  清除模擬短期對話與歸檔起始歷史（不影響資料庫）",
    "/help                   查看指令說明",
    "/exit                   離開",
    "備註：切換 /as 不會清除模擬歷史（如同同一頻道換人發言）；想從乾淨的對話開始請先 /reset。",
    "不模擬：圖片附件、回覆引用、Discord 活動狀態、實際送出訊息／表情反應／補話。",
  ].join("\n") + "\n";
}

/** 執行一個斜線指令並回傳要顯示的文字。 */
export function executeDebugCommand(session: DebugChatSession, line: string): string {
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(line);
  const command = match?.[1]?.toLowerCase() ?? "";
  const arg = match?.[2]?.trim() ?? "";
  switch (command) {
    case "help":
      return formatDebugHelp();
    case "who":
      return session.describeWho();
    case "as":
      return session.switchIdentity(arg);
    case "guild":
      return session.selectGuild(arg);
    case "channel":
      return session.selectChannel(arg);
    case "reset":
      return session.reset();
    case "debug":
      session.showDebug = !session.showDebug;
      return `（每輪明細已${session.showDebug ? "開啟" : "關閉"}）\n`;
    case "prompt":
      session.showPrompt = !session.showPrompt;
      return `（完整 prompt 輸出已${session.showPrompt ? "開啟" : "關閉"}）\n`;
    default:
      return `未知指令 /${command}；輸入 /help 查看可用指令（指令不會送給模型）。\n`;
  }
}

/** 本機唯讀 Debug 聊天迴圈：不連 Discord、不寫資料庫。 */
export async function runDebugChatLoop(
  session: DebugChatSession,
  lines: AsyncIterable<string>,
  out: ChatLoopOutput,
): Promise<void> {
  out.write("大肥魚本機唯讀 Debug 模式：模擬不同成員或陌生人的對話，不連 Discord、不寫資料庫。輸入 /help 查看指令。\n");
  out.write("常用：/who 列出成員與頻道、/as 成員名或ID 切換身分、/channel 頻道ID 帶入頻道歷史。\n");
  out.write(session.describeStatus());
  out.prompt?.();

  for await (const raw of lines) {
    const line = raw.trim();
    if (line === "/exit" || line === "/quit") break;
    if (line.length > 0) {
      try {
        out.write(
          line.startsWith("/")
            ? executeDebugCommand(session, line)
            : session.formatTurn(await session.turn(line)),
        );
      } catch (error) {
        out.write(`[錯誤] ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    out.prompt?.();
  }
}
