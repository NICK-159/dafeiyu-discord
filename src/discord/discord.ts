import { PendingQuestions, workingFacts, type WorkingMemory } from "../memory/working.js";
import {
  ActivityType,
  Client,
  Events,
  escapeMarkdown,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
  Routes,
  SlashCommandBuilder,
  cleanContent,
  type Message,
  type MessageMentionOptions,
  type VoiceBasedChannel,
} from "discord.js";
import type { ArchivedMessage, ChannelArchiveStore } from "../memory/archive.js";
import type { AutoMemoryExtractor } from "../memory/auto-memory.js";
import { describeError, groupHistory, type HistoryEntry, type Replier, type ReplyContext } from "../core/chat.js";
import type { CommandChannelPolicy, LivenessConfig, VisionConfig } from "../config.js";
import { GuildPersonaError, type GuildPersonaStore } from "./guild-persona.js";
import type { ChatMessage } from "../core/llm.js";
import {
  type ChannelDiaryStore,
  type ChannelDiaryWriter,
  type LivenessTracker,
  type RecentGuildTextBridge,
  computeBurstDelayMs,
  getTaipeiSchedule,
  matchesNameTrigger,
  parseAndStripLivenessTags,
  splitBurstMessages,
} from "./liveness.js";
import { filterGuildEmojis } from "./guild-emoji.js";
import type { EmojiCatalog } from "./emoji-catalog.js";
import { deliverReaction } from "./reaction.js";
import { MemoryError } from "../memory/memory-errors.js";
import type { MemoryStore } from "../memory/memory.js";
import type { PlanRagFn } from "../memory/rag.js";
import { formatPersonalMemoryReference, sanitizeMentions, splitMessage } from "../core/text.js";
import {
  collectDiscordImages,
  isImageLikeAttachment,
  type AttachmentCandidate,
  type ImageInput,
} from "../core/vision.js";
import type { VoiceChatPipeline } from "../voice/voice-chat.js";
import { handlePlayerComponent, privatePanel } from "./song-player.js";
import { maxSongsPerUser, type SongPanel } from "../voice/song-queue.js";
import { confirmSong, mentionedSong, songInputError } from "./song-request.js";
import type { VoiceController } from "../voice/voice.js";
import type { VtsAdapter } from "../live2d/vts.js";
import { activityIntents, getChannelActivityContext } from "./activity.js";
import {
  PROMPT_CACHE_FETCH_LIMIT,
  buildTextReplyContext,
  guildMemoryScope,
  memoryTranscriptKey,
  resolveHistoryFetchLimit,
} from "./reply-context.js";

const TYPING_REFRESH_MS = 8000;
const DEFAULT_USER_COOLDOWN_MS = 3000;
const DEFAULT_ARCHIVE_BACKFILL_LIMIT = 2000;
const BACKFILL_PAGE_SIZE = 100;
const BACKFILL_DELAY_MS = 300;
const MAX_REFERENCED_SNIPPET = 120;
const EMPTY_MENTION_TEXT = "（對方只標記了你，沒有說任何內容）";
const IMAGE_ONLY_PROMPT = "（對方傳了圖片，請根據實際圖片內容自然回應）";

/** 任何情況下都不允許機器人回覆造成標記通知。 */
export const NO_PINGS: MessageMentionOptions = { parse: [], repliedUser: false };

const RESET_COMMAND = new SlashCommandBuilder()
  .setName("reset")
  .setDescription("清除這個頻道的近期對話")
  .toJSON();

const THREADS_COMMAND = new SlashCommandBuilder()
  .setName("threads")
  .setDescription("看看大肥魚剛滑到哪些 Threads 貼文（僅本人可見）")
  .toJSON();

const MEMORY_COMMANDS = [
  new SlashCommandBuilder()
    .setName("remember")
    .setDescription("儲存或更新你的個人記憶（僅本人可見）")
    .addStringOption((opt) =>
      opt.setName("名稱").setDescription("記憶名稱（例如：暱稱、飲料）").setRequired(true),
    )
    .addStringOption((opt) =>
      opt.setName("內容").setDescription("要記住的內容").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("memories")
    .setDescription("查看你已儲存的個人記憶（僅本人可見）")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("forget")
    .setDescription("刪除指定名稱的個人記憶（僅本人可見）")
    .addStringOption((opt) =>
      opt.setName("名稱").setDescription("要刪除的記憶名稱").setRequired(true),
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("forget-all")
    .setDescription("刪除你在這個伺服器的全部個人記憶（僅本人可見）")
    .toJSON(),
];

const PROFILE_COMMANDS = [
  new SlashCommandBuilder().setName("memory-dismiss").setDescription("略過這個欄位的待確認記憶")
    .addStringOption(opt => opt.setName("名稱").setDescription("欄位名稱").setRequired(true)).toJSON(),
  new SlashCommandBuilder().setName("memory-undo").setDescription("還原最近一次自動更新的個人記憶").toJSON(),
];

const VOICE_COMMANDS = [
  new SlashCommandBuilder().setName("player").setDescription("重新開啟自己的私人點歌播放器")
    .addStringOption(opt => opt.setName("順序").setDescription("自己的第幾首歌，預設第一首")
      .addChoices(...Array.from({ length: maxSongsPerUser }, (_, i) => ({ name: String(i + 1), value: String(i + 1) })))).toJSON(),
  new SlashCommandBuilder().setName("queue").setDescription("私下查看目前語音頻道的點歌清單").toJSON(),
  new SlashCommandBuilder().setName("skip").setDescription("跳過自己正在播放的歌曲").toJSON(),
  new SlashCommandBuilder()
    .setName("sing")
    .setDescription("輸入歌名或 YouTube 連結，確認後讓大肥魚在語音頻道唱歌")
    .addStringOption(opt => opt.setName("歌名").setDescription("歌名、歌手和歌名，或單支 YouTube 影片連結")
      .setRequired(true).setMinLength(1).setMaxLength(2048))
    .toJSON(),
  new SlashCommandBuilder()
    .setName("join")
    .setDescription("讓大肥魚加入你目前的語音頻道並播放測試音（僅本人可見回覆）")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("leave")
    .setDescription("讓大肥魚離開目前語音頻道（僅本人可見回覆）")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("停止播放並清空本伺服器的點歌清單（僅本人可見回覆）")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("voice-test")
    .setDescription("在目前語音頻道播放測試提示音並檢視收音狀態（僅本人可見回覆）")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("voice-preview")
    .setDescription("在目前語音頻道試聽中文聲線（僅本人可見回覆）")
    .addStringOption((opt) =>
      opt
        .setName("聲線")
        .setDescription("選擇要試聽的聲線；留空會依序輪播全部預設聲線")
        .setRequired(false)
        .addChoices(
          { name: "曉雨（輕快台灣女聲）", value: "zh-TW-HsiaoYuNeural" },
          { name: "曉臻（柔和台灣女聲）", value: "zh-TW-HsiaoChenNeural" },
          { name: "雲希（清爽中文男聲）", value: "zh-CN-YunxiNeural" },
          { name: "雲健（沉穩磁性男聲）", value: "zh-CN-YunjianNeural" },
        ),
    )
    .toJSON(),
];

const LIVE2D_COMMAND = new SlashCommandBuilder()
  .setName("live2d")
  .setDescription("查看 VTube Studio 連線狀態、測試嘴型或切換表情（僅本人可見回覆）")
  .addStringOption((opt) =>
    opt
      .setName("操作")
      .setDescription("選擇操作（預設查看狀態與模型表情清單）")
      .setRequired(false)
      .addChoices(
        { name: "查看狀態與可用表情", value: "status" },
        { name: "測試嘴型動畫", value: "mouth" },
        { name: "重設全部表情", value: "reset" },
      ),
  )
  .addStringOption((opt) =>
    opt
      .setName("表情")
      .setDescription("輸入表情別名或 .exp3.json 檔名直接切換（選填）")
      .setRequired(false),
  )
  .toJSON();

const PERSONA_COMMAND = new SlashCommandBuilder()
  .setName("persona")
  .setDescription("查看或設定本伺服器專屬的大肥魚風格補充（保留大肥魚核心，僅本人可見回覆）")
  .addStringOption((opt) =>
    opt
      .setName("操作")
      .setDescription("選擇操作（預設查看目前設定；直接填內容會視為設定）")
      .setRequired(false)
      .addChoices(
        { name: "查看目前設定", value: "view" },
        { name: "設定專屬風格補充（需管理伺服器權限）", value: "set" },
        { name: "重設回預設大肥魚人設（需管理伺服器權限）", value: "reset" },
      ),
  )
  .addStringOption((opt) =>
    opt
      .setName("內容")
      .setDescription("疊加於本伺服器的大肥魚風格、語氣或群內背景（上限 800 字）")
      .setRequired(false),
  )
  .toJSON();

/** 記錄近期處理過的訊息 ID，避免重連重播導致重複回覆。 */
export class RecentIdSet {
  private readonly ids = new Set<string>();

  constructor(private readonly maxSize: number = 500) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError("maxSize 必須是大於等於 1 的整數");
    }
  }

  /** 若尚未處理過則記錄並回傳 true；重複則回傳 false。 */
  markIfNew(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    while (this.ids.size > this.maxSize) {
      const oldest = this.ids.keys().next().value;
      if (oldest === undefined) break;
      this.ids.delete(oldest);
    }
    return true;
  }
}

/** 限制同一使用者在冷卻時間內重複觸發，防止洗頻塞滿佇列。 */
export class UserCooldown {
  private readonly lastSeen = new Map<string, number>();

  constructor(
    private readonly cooldownMs: number,
    private readonly now: () => number = Date.now,
    private readonly maxUsers: number = 1000,
  ) {
    if (!Number.isInteger(cooldownMs) || cooldownMs < 0) {
      throw new RangeError("cooldownMs 必須是大於等於 0 的整數");
    }
  }

  /** 允許觸發時記錄時間並回傳 true；尚在冷卻中則回傳 false。 */
  allow(userId: string): boolean {
    if (this.cooldownMs === 0) return true;
    const current = this.now();
    const previous = this.lastSeen.get(userId);
    if (previous !== undefined && current - previous < this.cooldownMs) {
      return false;
    }
    this.lastSeen.delete(userId);
    this.lastSeen.set(userId, current);
    while (this.lastSeen.size > this.maxUsers) {
      const oldest = this.lastSeen.keys().next().value;
      if (oldest === undefined) break;
      this.lastSeen.delete(oldest);
    }
    return true;
  }
}

export const DEFAULT_COMMAND_CHANNEL_POLICY: CommandChannelPolicy = {
  mode: "blacklist",
  channels: new Set<string>(),
};

/** 判斷斜線指令或頻道互動是否符合黑／白名單策略。 */
export function isCommandChannelAllowed(
  channelId: string,
  policy: CommandChannelPolicy,
): boolean {
  if (policy.mode === "whitelist") {
    return policy.channels.has(channelId);
  }
  return !policy.channels.has(channelId);
}

export interface TriggerContext {
  authorIsBot: boolean;
  isWebhook: boolean;
  isSystem: boolean;
  guildId: string | null;
  channelId: string;
  /** 大肥魚在此頻道是否具備檢視與發送訊息權限（預設 true，實際執行時依 Discord 頻道權限判斷）。 */
  canReply?: boolean;
  mentionsBot: boolean;
  /** 延遲計算，避免對不相關頻道發出多餘的 API 請求。 */
  isReplyToBot: () => Promise<boolean>;
  /** 選填：未 @ 也未回覆時，是否因提到名字而自然插嘴。 */
  matchesNameCall?: () => boolean;
}

/** 純函式：只要是在有權限回覆的伺服器頻道中，且被標記、被回覆或符合名字插嘴條件的非機器人訊息才會觸發。 */
export async function shouldRespond(ctx: TriggerContext): Promise<boolean> {
  if (ctx.authorIsBot || ctx.isWebhook || ctx.isSystem) return false;
  if (!ctx.guildId) return false;
  if (ctx.canReply === false) return false;
  if (ctx.mentionsBot) return true;
  try {
    if (await ctx.isReplyToBot()) return true;
  } catch {
    return false;
  }
  return ctx.matchesNameCall?.() === true;
}

/** 移除對機器人本人（或機器人專屬管理身分組）的標記。 */
export function stripBotMention(content: string, botId: string, botRoleId?: string): string {
  let out = content.replace(new RegExp(`<@!?${botId}>`, "g"), "");
  if (botRoleId) {
    out = out.replace(new RegExp(`<@&${botRoleId}>`, "g"), "");
  }
  return out.trim();
}

export interface HistoryMessageInput {
  replyToId?: string | undefined;
  id: string;
  createdTimestamp: number;
  authorId: string;
  authorIsBot: boolean;
  isWebhook: boolean;
  isSystem: boolean;
  speaker: string;
  content: string;
}

function compareSnowflake(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanSpeakerName(speaker: string): string {
  return Array.from(speaker.replace(/[\r\n\t：:]+/g, " ").trim()).slice(0, 32).join("");
}

/**
 * 將從 Discord 頻道抓回的既有訊息整理成模型對話歷史（由舊到新）。
 * 跳過系統訊息、Webhook、其他機器人、空白內容，以及 /reset 之前的訊息。
 */
export function buildChannelHistory(
  messages: readonly HistoryMessageInput[],
  botId: string,
  resetAfterTimestamp: number = 0,
): ChatMessage[] {
  return groupHistory(selectChannelHistory(messages, botId, resetAfterTimestamp));
}

/** 同 buildChannelHistory，但每則保留訊息 ID（供引擎判斷哪些訊息已在 prompt 逐字稿中）。 */
export function selectChannelHistory(
  messages: readonly HistoryMessageInput[],
  botId: string,
  resetAfterTimestamp: number = 0,
): HistoryEntry[] {
  const sorted = [...messages].sort(
    (a, b) => a.createdTimestamp - b.createdTimestamp || compareSnowflake(a.id, b.id),
  );
  const entries: HistoryEntry[] = [];
  let groupStart: HistoryMessageInput | undefined;
  for (const msg of sorted) {
    const body = msg.content.trim();
    if (msg.createdTimestamp <= resetAfterTimestamp || msg.isSystem || msg.isWebhook ||
        (msg.authorIsBot && msg.authorId !== botId) || !body) {
      groupStart = undefined;
      continue;
    }
    const own = msg.authorId === botId;
    const label = own ? "" : cleanSpeakerName(msg.speaker);
    const prefix = label ? label + "：" : "";
    const entry: HistoryEntry = { id: msg.id, role: own ? "assistant" : "user", content: prefix + body };
    // 每次引用都是新段落，後續一般訊息可以接在該段落之下。
    if (groupStart && groupStart.authorId === msg.authorId && !msg.replyToId &&
        msg.createdTimestamp - groupStart.createdTimestamp <= 60_000) {
      entry.continuation = { after: entries.at(-1)!.id, bodyStart: prefix.length };
    } else {
      groupStart = msg;
    }
    entries.push(entry);
  }
  return entries;
}

/** 一次抓回的頻道訊息整理結果：舊語意的近期對話與 ID 清單，加上交給引擎判斷差集的欄位。 */
export interface FetchedHistory {
  /** 最新 historyLow 則抓回訊息過濾後的近期對話（RAG 查詢判斷與舊版面使用）。 */
  historyOverride: ChatMessage[];
  /** 最新 historyLow 則抓回訊息的 ID（未過濾）：被回覆摘要與 RAG 排除清單維持舊語意。 */
  recentIds: Set<string>;
  /** 快取版面下交給 Replier.reply() 的欄位：全部抓回並過濾後的訊息（帶 ID）、觸發訊息 ID 與抓取範圍。 */
  replyFields: Pick<ReplyContext, "historyEntries" | "triggerId" | "oldestFetchedId" | "fetchSaturated">;
}

/** 把一次抓回的頻道訊息（順序不拘）整理成回覆所需的歷史資料；純函式，不碰 discord.js。 */
export function prepareFetchedHistory(
  messages: readonly HistoryMessageInput[],
  opts: {
    botId: string;
    resetAfterTimestamp?: number;
    /** 舊語意的近期則數（resolveHistoryFetchLimit 的結果）。 */
    historyLow: number;
    /** 這次抓取的則數上限；抓回則數達到它就視為「可能還有更舊的沒抓到」。 */
    fetchLimit: number;
    triggerId: string;
  },
): FetchedHistory {
  const fetchedIds = messages.map((msg) => msg.id).sort(compareSnowflake);
  const recentIds = new Set(fetchedIds.slice(-opts.historyLow));
  const entries = selectChannelHistory(messages, opts.botId, opts.resetAfterTimestamp ?? 0);
  return {
    historyOverride: groupHistory(entries.filter(entry => recentIds.has(entry.id))),
    recentIds,
    replyFields: {
      historyEntries: entries,
      triggerId: opts.triggerId,
      ...(fetchedIds[0] !== undefined ? { oldestFetchedId: fetchedIds[0] } : {}),
      fetchSaturated: fetchedIds.length >= opts.fetchLimit,
    },
  };
}

export { formatPersonalMemoryReference };

export { guildMemoryScope };

export interface SlashCommandInteraction {
  commandName: string;
  guildId: string | null;
  channelId: string;
  userId: string;
  speaker?: string;
  canManageGuild?: boolean;
  canReadHistory?: boolean;
  getStringOption(name: string): string | null;
  getMemberVoiceChannel?: () => Promise<VoiceBasedChannel | null>;
  songPanel?: SongPanel;
  confirmSong?: (title: string, signal: AbortSignal) => Promise<"yes" | "no" | "expired">;
  deferReply?: (options: { flags: MessageFlags.Ephemeral }) => Promise<unknown>;
  editReply?: (options: { content: string }) => Promise<unknown>;
  reply(options: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
}

/** 處理 Discord 斜線指令；僅伺服器頻道且符合黑／白名單策略時生效，所有回覆強制僅發起者可見。 */
export async function handleSlashCommand(
  interaction: SlashCommandInteraction,
  commandChannels: CommandChannelPolicy,
  replier: Replier,
  options: {
    threadsReport?: (guild: string, channel?: string) => string;
    workingMemory?: WorkingMemory;
    memoryStore?: MemoryStore | null;
    guildPersonaStore?: GuildPersonaStore | null;
    recentTextBridge?: RecentGuildTextBridge | null;
    voice?: VoiceController | null;
    voiceChat?: (Pick<VoiceChatPipeline, "cancelGuild" | "previewVoices"> & {
      requestTextSong?: VoiceChatPipeline["requestTextSong"];
      controlSong?: VoiceChatPipeline["controlSong"];
      hasOtherSongOwners?: VoiceChatPipeline["hasOtherSongOwners"];
      clearGuildContext?: (guildId: string) => void;
      warmUpTts?: () => void;
    }) | null;
    vts?: Pick<
      VtsAdapter,
      "getStatus" | "listExpressions" | "pulseMouthTest" | "setExpression" | "resetExpressions"
    > | null;
    resetTimestamps?: Map<string, number>;
    now?: () => number;
  } = {},
): Promise<void> {
  const { commandName } = interaction;
  const supported = new Set([
    "reset",
    "threads",
    "remember",
    "memories",
    "forget",
    "forget-all",
    "memory-dismiss",
    "memory-undo",
    "sing", "player", "queue", "skip",
    "join",
    "leave",
    "stop",
    "voice-test",
    "voice-preview",
    "live2d",
    "persona",
  ]);
  if (!supported.has(commandName)) return;

  if (!interaction.guildId || !isCommandChannelAllowed(interaction.channelId, commandChannels)) {
    await interaction.reply({
      content: interaction.guildId
        ? "這個頻道沒有開放大肥魚的斜線指令。"
        : "大肥魚沒有開放私訊使用斜線指令。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (commandName === "threads") {
    await interaction.reply({
      content: options.threadsReport?.(interaction.guildId, interaction.canReadHistory ? interaction.channelId : undefined) ?? "目前沒有啟用 Threads 背景閱讀。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (commandName === "player" || commandName === "queue" || commandName === "skip") {
    const chat = options.voiceChat;
    if (!chat?.controlSong || !interaction.deferReply || !interaction.editReply) {
      await interaction.reply({ content: "目前沒有啟用唱歌功能。", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const result = await chat.controlSong(interaction.guildId, interaction.userId, {
      action: commandName === "player" ? "refresh" : commandName,
      panel: commandName === "player" ? interaction.songPanel : undefined,
      slot: commandName === "player" ? Number(interaction.getStringOption("順序") ?? 1) : undefined,
      memberChannel: async () => (await interaction.getMemberVoiceChannel?.())?.id,
    });
    if (result) await interaction.editReply({ content: escapeMarkdown(sanitizeMentions(result)).slice(0, 1950) });
    return;
  }

  if (commandName === "sing") {
    const title = interaction.getStringOption("歌名")?.trim() ?? "";
    const chat = options.voiceChat;
    if (!options.voice || !chat?.requestTextSong || !interaction.confirmSong ||
        !interaction.deferReply || !interaction.editReply) {
      await interaction.reply({ content: "目前沒有啟用唱歌功能。", flags: MessageFlags.Ephemeral });
      return;
    }
    const error = songInputError(title);
    if (error) {
      await interaction.reply({ content: error, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    let attached = false;
    const panel = interaction.songPanel;
    const result = await chat.requestTextSong(interaction.guildId, interaction.userId, title, {
      panel: panel && {
        get key() { return panel.key; },
        send(view) { attached = true; return panel.send(view); },
      },
      memberChannel: async () => (await interaction.getMemberVoiceChannel?.())?.id,
      confirm: interaction.confirmSong,
      update: (content) => interaction.editReply!({ content }),
    });
    if (!attached) await interaction.editReply({ content: result });
    return;
  }

  if (commandName === "reset") {
    options.resetTimestamps?.set(interaction.channelId, (options.now ?? Date.now)());
    options.recentTextBridge?.clearGuild(interaction.guildId);
    options.voiceChat?.clearGuildContext?.(interaction.guildId);
    await replier.resetChannel(interaction.channelId);
    // 語音頻道的 prompt 逐字稿也一併重建（語音頻道 ID 與文字頻道不同，這裡不分伺服器全部失效）。
    replier.invalidateTranscripts?.({ channelPrefix: "voice:" });
    await interaction.reply({
      content: "已清除這個頻道的近期對話。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (commandName === "live2d") {
    const vts = options.vts ?? null;
    if (!vts) {
      await interaction.reply({
        content: "Live2D（VTube Studio）功能目前已停用。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const status = vts.getStatus();
    if (!status.authenticated) {
      await interaction.reply({
        content: `尚未連線並認證 VTube Studio（${status.wsUrl}）。請確認 VTube Studio 已開啟且已啟用「Start API (Allow plugins)」，並於視窗中點選允許。`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const expressionInput = interaction.getStringOption("表情")?.trim();
    const action = interaction.getStringOption("操作")?.trim() || "status";
    try {
      if (expressionInput) {
        const res = await vts.setExpression(expressionInput, true);
        await interaction.reply({
          content: `已切換 Live2D 表情：\`${res.file}\`。`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (action === "mouth") {
        await interaction.reply({
          content: "正在播放約 2.2 秒嘴型測試動畫，請看 VTube Studio 畫面！",
          flags: MessageFlags.Ephemeral,
        });
        void vts.pulseMouthTest().catch(() => undefined);
        return;
      }
      if (action === "reset") {
        await vts.resetExpressions();
        await interaction.reply({
          content: "已重設全部啟用中的 Live2D 表情。",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const expressions = await vts.listExpressions();
      const exprText =
        expressions.length > 0
          ? expressions
              .slice(0, 15)
              .map((e) => `${e.name}（\`${e.file}\`${e.active ? "，啟用中" : ""}）`)
              .join("、")
          : "目前模型沒有內建表情檔";
      await interaction.reply({
        content: `VTube Studio 狀態：已連線認證（${status.wsUrl}）\n可用表情：${exprText}`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      await interaction.reply({
        content: `Live2D 操作失敗：${error instanceof Error ? error.message : String(error)}`,
        flags: MessageFlags.Ephemeral,
      });
    }
    return;
  }

  if (
    commandName === "join" ||
    commandName === "leave" ||
    commandName === "stop" ||
    commandName === "voice-test" ||
    commandName === "voice-preview"
  ) {
    const voice = options.voice ?? null;
    if (!voice) {
      await interaction.reply({
        content: "語音功能目前已停用。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === "join") {
      const voiceChannel = interaction.getMemberVoiceChannel
        ? await interaction.getMemberVoiceChannel()
        : null;
      if (!voiceChannel) {
        await interaction.reply({
          content: "你目前不在任何語音頻道裡，請先進語音頻道再使用 `/join`。",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const deferred = Boolean(interaction.deferReply && interaction.editReply);
      if (deferred) {
        await interaction.deferReply!({ flags: MessageFlags.Ephemeral });
      }
      const send = (content: string): Promise<unknown> =>
        deferred
          ? interaction.editReply!({ content })
          : interaction.reply({ content, flags: MessageFlags.Ephemeral });
      try {
        const joined = await voice.join(voiceChannel);
        options.voiceChat?.warmUpTts?.();
        const toneNote = joined.testTonePlayed ? "並已播放測試提示音" : "（測試音未播放）";
        await send(
          `已加入語音頻道「${joined.channelName}」${toneNote}。目前狀態：DAVE 端對端加密連線中、收音中（預設不保存原始錄音）。輸入 \`/stop\` 可中止播放、\`/leave\` 可離開。`,
        );
      } catch (error) {
        await send(
          `加入語音頻道失敗：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return;
    }

    if (commandName === "leave") {
      const left = voice.leave(interaction.guildId);
      await interaction.reply({
        content: left ? "大肥魚已離開語音頻道並釋放資源。" : "大肥魚目前不在這個伺服器的語音頻道裡。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === "stop") {
      if (!interaction.canManageGuild && options.voiceChat?.hasOtherSongOwners?.(interaction.guildId, interaction.userId)) {
        await interaction.reply({
          content: "清單裡有其他人的歌，只有具備管理伺服器權限的成員能全部停止。可用 /player 取消自己的點歌或 /skip 跳過自己的歌。",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (options.voiceChat) {
        options.voiceChat.cancelGuild(interaction.guildId);
      }
      const stopped = voice.stopPlayback(interaction.guildId);
      await interaction.reply({
        content: stopped || options.voiceChat ? "已停止目前的語音播放與進行中的生成，並清空點歌清單。" : "大肥魚目前不在語音頻道裡。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === "voice-preview") {
      if (!options.voiceChat) {
        await interaction.reply({
          content: "語音合成（TTS）目前已停用。",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const selectedVoice = interaction.getStringOption("聲線")?.trim() || undefined;
      const deferred = Boolean(interaction.deferReply && interaction.editReply);
      if (deferred) {
        await interaction.deferReply!({ flags: MessageFlags.Ephemeral });
      }
      const send = (content: string): Promise<unknown> =>
        deferred
          ? interaction.editReply!({ content })
          : interaction.reply({ content, flags: MessageFlags.Ephemeral });
      try {
        const { played, failed } = await options.voiceChat.previewVoices(
          interaction.guildId,
          selectedVoice,
        );
        if (played.length === 0 && failed.length === 0) {
          await send("試聽已中止。");
        } else {
          const parts: string[] = [];
          if (played.length > 0) {
            parts.push(
              `已試聽完成：${played.join("、")}。喜歡哪個就把括號裡的代碼填到 \`.env\` 的 \`TTS_VOICE\` 即可。`,
            );
          }
          if (failed.length > 0) {
            parts.push(`以下聲線暫時無法合成：${failed.join("、")}。`);
          }
          await send(parts.join("\n"));
        }
      } catch (error) {
        await send(`無法試聽聲線：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    const status = voice.getStatus(interaction.guildId);
    if (!status) {
      await interaction.reply({
        content: "大肥魚目前不在語音頻道裡，請先使用 `/join`。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const played = voice.playTestTone(interaction.guildId);
    await interaction.reply({
      content: `語音頻道「${status.channelName}」狀態：${status.connected ? "已連線" : "重連中"}｜DAVE 加密：${status.daveEnabled ? "啟用" : "停用"}｜收音：${status.listening ? "收音中（不保存原始錄音）" : "待機"}｜${played ? "已送出測試提示音" : "無法播放測試音"}。`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (commandName === "persona") {
    const guildPersona = options.guildPersonaStore ?? null;
    if (!guildPersona) {
      await interaction.reply({
        content: "目前未啟用伺服器專屬人設資料庫。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const rawContent = interaction.getStringOption("內容")?.trim() ?? "";
    const action = interaction.getStringOption("操作") ?? (rawContent ? "set" : "view");

    if (action === "view") {
      const current = guildPersona.get(interaction.guildId);
      if (!current) {
        await interaction.reply({
          content:
            "這個伺服器目前使用預設大肥魚人設，尚未設定專屬風格補充。\n管理員可用 `/persona 操作:設定 內容:<自訂風格或群內梗>` 新增（會疊加在大肥魚核心人設上）。",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const actor = current.updatedBy ? `（最後更新：${current.updatedBy}）` : "";
      await interaction.reply({
        content: `這個伺服器目前的大肥魚風格補充${actor}：\n${current.prompt}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (!interaction.canManageGuild) {
      await interaction.reply({
        content: "只有具備「管理伺服器」權限的成員才能修改或重設這個伺服器的大肥魚人設。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (action === "reset") {
      const removed = guildPersona.clear(interaction.guildId);
      if (removed) replier.invalidateTranscripts?.();
      await interaction.reply({
        content: removed
          ? "已重設這個伺服器的專屬風格補充，大肥魚已恢復純預設人設（立即生效）。"
          : "這個伺服器原本就沒有設定專屬風格補充。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    try {
      const saved = guildPersona.set(
        interaction.guildId,
        rawContent,
        interaction.speaker ?? interaction.userId,
      );
      replier.invalidateTranscripts?.();
      await interaction.reply({
        content: `已更新這個伺服器的大肥魚專屬風格補充（${Array.from(saved.prompt).length} 字，疊加於大肥魚核心人設並立即生效）。`,
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      if (error instanceof GuildPersonaError) {
        await interaction.reply({ content: error.message, flags: MessageFlags.Ephemeral });
        return;
      }
      throw error;
    }
    return;
  }

  const store = options.memoryStore ?? null;
  if (!store) {
    await interaction.reply({
      content: "持久記憶目前已停用。",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const profiles = options.workingMemory;
  const member = { guildId: interaction.guildId, userId: interaction.userId };
  const scope = guildMemoryScope(interaction.guildId);
  // 記憶被手動修改或刪除後，曾送出這位成員記憶的 prompt 逐字稿都要重建，舊內容才不會留在 prompt 裡。
  const invalidateMemoryTranscripts = (): void => {
    replier.invalidateTranscripts?.({ memoryKey: memoryTranscriptKey(scope, interaction.userId) });
  };
  // 背景推論可能正持有該成員的寫入鎖，先以私人延遲回覆保留互動。
  const deferred = Boolean(profiles && interaction.deferReply && interaction.editReply);
  if (deferred) await interaction.deferReply!({ flags: MessageFlags.Ephemeral });
  const respond = async (text: string) => {
    const content = text.length <= 1950 ? text : text.slice(0, 1940) + "\n（清單過長，略去部分內容）";
    if (deferred) await interaction.editReply!({ content });
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  };
  try {
    if (commandName === "remember") {
      const key = (interaction.getStringOption("名稱") ?? "").trim();
      const value = (interaction.getStringOption("內容") ?? "").trim();
      if (profiles?.relations && (key==="成員關係" || key==="群組關係")) {
        await respond("請在記憶頻道用自己的話說明關係，並標記對方或寫出群組名稱。可用 /forget 移除本人提供的該類關係。");
        return;
      }
      if (profiles && key==="個人摘要") {
        await respond("個人摘要由系統整理。請用 /remember 指定個別資料，或用 /forget 個人摘要 移除自動摘要及其依據。");
        return;
      }
      if (profiles?.hasField(key)) {
        const result = await profiles.manage(member, "remember", key, value);
        if (result !== "saved") {
          await respond(result === "full" ? "欄位已滿，請先移除舊記憶。" : "無法儲存，請確認內容在 60 字內且不含敏感資訊。");
          return;
        }
      } else {
        store.set(scope, interaction.userId, key, value, {
          source: "manual",
          ...(interaction.speaker ? { ownerName: interaction.speaker } : {}),
        });
        invalidateMemoryTranscripts();
      }
      await respond(`已儲存你的個人記憶「${key}」（僅你自己能查看列表）。`);
      return;
    }
    if (commandName === "memories") {
      const legacy = store.list(scope, interaction.userId);
      const profile = await profiles?.view(member);
      const facts = profile ? workingFacts(legacy, profile) : legacy;
      const lines = facts.map(f => `${f.key}=${f.value}`);
      for (const f of profiles?.relations?.(member)??[]) lines.push(`${f.key}=${f.value}`);
      const evidence=profile?.facts.filter(f=>f.evidence)??[];
      if (evidence.length) {
        lines.push("摘要依據（可用 /forget 加名稱刪除）",...evidence.map(f=>`${f.key}=${f.value}`));
      }
      if (profile?.pending.length) {
        lines.unshift("待確認（使用 /remember 確認，/memory-dismiss 略過）",
          ...profile.pending.map(p => `${p.key}=${p.value}`), "已儲存");
      }
      await respond(lines.join("\n") || "你在這個伺服器目前沒有儲存個人記憶。");
      return;
    }
    if (commandName === "forget") {
      const key = (interaction.getStringOption("名稱") ?? "").trim();
      const result = profiles?.hasField(key) ? await profiles.manage(member, "forget", key) : "missing";
      if (result !== "forgotten" && result !== "missing") {
        await respond("記憶已有較新的變更，請重新確認。");
        return;
      }
      const removed = store.forget(scope, interaction.userId, key) || result === "forgotten";
      invalidateMemoryTranscripts();
      await respond(removed ? `已刪除你的個人記憶「${key}」。` : `找不到名為「${key}」的個人記憶。`);
      return;
    }
    if (commandName === "forget-all") {
      await profiles?.manage(member, "clear");
      store.clear(scope, interaction.userId);
      invalidateMemoryTranscripts();
      await respond("已刪除你在這個伺服器的全部個人記憶。");
      return;
    }
    if (commandName === "memory-undo") {
      await respond(await profiles?.manage(member, "undo") === "restored"
        ? "已還原最近一次自動更新。" : "沒有可以還原的自動更新。");
    } else if (commandName === "memory-dismiss") {
      const key = (interaction.getStringOption("名稱") ?? "").trim();
      await respond(await profiles?.manage(member, "dismiss", key) === "dismissed"
        ? "已略過這個欄位的待確認記憶。" : "找不到該欄位的待確認記憶。");
    }
  } catch (error) {
    if (error instanceof MemoryError) await respond(error.message);
    else if (profiles) await respond("個人記憶操作未完成，請稍後再試。");
    else throw error;
  }
}

export interface VoiceStateChangeEvent {
  guildId: string;
  userId: string;
  /** 是否為大肥魚機器人本人的語音狀態。 */
  isSelf: boolean;
  oldChannelId: string | null;
  channelId: string | null;
}

export interface DiscordBotOptions {
  token: string;
  activityAwarenessEnabled?: boolean;
  /** 是否自動向 Discord 註冊全域 Activity 進入點指令（PRIMARY_ENTRY_POINT / handler=2）。 */
  activityEntryPointEnabled?: boolean;
  /**
   * 選填：轉交所有成員（含機器人本人）的語音狀態變更，供 Discord Activity 舞台
   * 追蹤機器人所在頻道並中斷已離開語音頻道的觀眾連線。設定時會一併訂閱 GuildVoiceStates intent。
   */
  onVoiceStateUpdate?: (event: VoiceStateChangeEvent) => void;
  /** 允許自動同步歷史、抽取記憶與撰寫小日記的頻道清單（空代表不自動存檔任何頻道）。 */
  memoryChannels: ReadonlySet<string>;
  /** 若由舊版 ALLOWED_CHANNELS 向下相容載入則為 true，啟動時輸出改名提醒。 */
  usedLegacyAllowedChannels?: boolean;
  /** 斜線指令的頻道黑／白名單策略（預設 blacklist + 空集合 = 所有看得到的頻道皆可用）。 */
  commandChannels?: CommandChannelPolicy;
  replier: Replier;
  userCooldownMs?: number;
  historyMaxMessages?: number;
  /** 是否採用利於端點對話快取的「逐字稿追加」版面（預設 true）；見 ChatEngine 與 buildTextReplyContext。 */
  promptCacheLayout?: boolean;
  workingMemory?: WorkingMemory;
  memoryStore?: MemoryStore | null;
  autoMemory?: AutoMemoryExtractor | null;
  archiveStore?: ChannelArchiveStore | null;
  archiveMaxBackfill?: number;
  /** 由 LLM 決定是否查詢頻道歷史與點名成員的公開記憶。 */
  planRag?: PlanRagFn;
  /** 圖片理解設定（共用同一文字模型；未設定或 enabled=false 時不讀取圖片）。 */
  vision?: VisionConfig;
  emojiCatalog?: EmojiCatalog;
  /** 正式 Bot 語音控制器（未設定時不啟用語音指令與語音事件）。 */
  voice?: VoiceController | null;
  /** 雙向語音對話閉環管線（選填；提供 /stop 中止與 /voice-preview 試聽）。 */
  voiceChat?: (Pick<VoiceChatPipeline, "cancelGuild" | "previewVoices"> &
    Partial<Pick<VoiceChatPipeline, "requestTextSong" | "controlSong" | "songMemberLeft" | "hasOtherSongOwners">>) | null;
  /** VTube Studio Live2D 轉接層（選填；提供 /live2d 狀態、嘴型測試與表情控制）。 */
  vts?: Pick<
    VtsAdapter,
    "getStatus" | "listExpressions" | "pulseMouthTest" | "setExpression" | "resetExpressions"
  > | null;
  /** 僅在未處於語音連線時更新 Live2D 姿態狀態（OBS 字幕專屬於語音，文字頻道絕不推送字幕）。 */
  onTextActivityState?: (state: "thinking" | "idle") => void;
  /** 檢查大肥魚目前是否正在語音頻道中（語音進行時文字回覆自動讓出 Live2D 控制權）。 */
  isVoiceActive?: (guildId?: string) => boolean;
  /** 同伺服器文字／貼圖脈絡橋接器（讓語音提問可自然銜接剛才文字頻道的話題與貼圖）。 */
  recentTextBridge?: RecentGuildTextBridge | null;
  /** 活人感互動設定與狀態追蹤器（選填）。 */
  liveness?: LivenessConfig;
  archiveSynced?: (guild: string, channel: string, bot: string) => Promise<void>;
  observeThreads?: (guild: string, text: string) => void;
  threadsReport?: (guild: string, channel?: string) => string;
  livenessTracker?: LivenessTracker | null;
  diaryStore?: ChannelDiaryStore | null;
  diaryWriter?: ChannelDiaryWriter | null;
  /** 各伺服器專屬人設補充資料庫（選填；以疊加模式保留大肥魚核心）。 */
  guildPersonaStore?: GuildPersonaStore | null;
  /** 選填：套用於偶發補話的文字轉換（例如轉台灣繁體）。 */
  formatText?: (text: string) => string;
}

function extractAttachments(msg: Message | null | undefined): AttachmentCandidate[] {
  if (!msg?.attachments?.size) return [];
  const list: AttachmentCandidate[] = [];
  for (const att of msg.attachments.values()) {
    list.push({
      url: att.url,
      name: att.name,
      contentType: att.contentType,
      size: att.size,
    });
  }
  return list;
}

// 只保留原文真的提到的使用者。回覆自動附帶的收件人、Bot 和角色不算。
function memberReferences(item:Message,botId:string) {
  const refs:{id:string;name:string}[]=[];
  for (const match of item.content.matchAll(/<@!?(\d{17,20})>/g)) {
    const id=match[1]!;
    const user=item.mentions?.users?.get(id);
    if (!user || user.bot || id===botId || id===item.author.id) continue;
    const name=cleanContent(match[0],item.channel).replace(/^@/,"").trim();
    if (name && !refs.some(r=>r.id===id)) refs.push({id,name});
  }
  return refs;
}

function toArchivedMessage(
  item: Message,
  botId: string,
  botRoleId?: string,
): ArchivedMessage | null {
  if (item.system || item.webhookId !== null) return null;
  if (item.author.bot && item.author.id !== botId) return null;
  const content = cleanContent(stripBotMention(item.content, botId, botRoleId), item.channel).trim();
  if (!content) return null;
  return {
    channelId: item.channelId,
    messageId: item.id,
    replyToId: item.reference?.channelId === item.channelId ? item.reference.messageId : undefined,
    createdAt: item.createdTimestamp,
    authorId: item.author.id,
    speaker: item.member?.displayName ?? item.author.displayName,
    memberRefs:memberReferences(item,botId),
    content,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 判斷是否應執行頻道歷史往前回填：
 * 若先前因權限尚未開通或暫無訊息而誤標 backfillDone=true，但實際一則都沒抓過（existingCount===0 且無 oldestMessageId），
 * 自動允許重試，避免修好權限後仍永久卡在 0 則。
 */
export function shouldRunArchiveBackfill(
  backfillDone: boolean,
  existingCount: number,
  oldestMessageId: string | null,
): boolean {
  if (!backfillDone) return true;
  return existingCount === 0 && !oldestMessageId;
}

async function backfillChannel(
  client: Client,
  channelId: string,
  botId: string,
  store: ChannelArchiveStore,
  maxBackfill: number,
): Promise<{ guildId: string | null; channelName: string; added?: number }> {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || !channel.isTextBased() || !("messages" in channel)) {
    return { guildId: null, channelName: channelId };
  }
  const guild = "guild" in channel ? channel.guild : null;
  const botRoleId = guild?.members.me?.roles.botRole?.id;
  const channelName = "name" in channel && channel.name ? `#${channel.name}` : channelId;

  const me = guild?.members.me;
  if (!me || !("permissionsFor" in channel) || typeof channel.permissionsFor !== "function") {
    return { guildId: null, channelName };
  }
  const perms = channel.permissionsFor(me);
  if (
    !perms?.has(PermissionFlagsBits.ViewChannel) ||
    !perms?.has(PermissionFlagsBits.ReadMessageHistory)
  ) {
    console.warn(
      `[discord] 頻道 ${channelName} 缺少「檢視頻道」或「讀取訊息歷史」權限，暫不標記同步完成（補上權限後重啟即可自動回填）`,
    );
    return { guildId: null, channelName };
  }

  // 階段 A：若有既有紀錄，先補齊上次關機後到現在之間的新訊息，避免離線期間漏記。
  let caughtUp = 0;
  let after = store.getLatestMessageId(channelId) ?? undefined;
  if (after) {
    while (maxBackfill === 0 || caughtUp < maxBackfill) {
      const remaining =
        maxBackfill === 0 ? BACKFILL_PAGE_SIZE : Math.min(BACKFILL_PAGE_SIZE, maxBackfill - caughtUp);
      const batch = await channel.messages.fetch({ limit: remaining, after });
      if (batch.size === 0) break;

      const records: ArchivedMessage[] = [];
      let newestInBatch: string | undefined;
      for (const item of batch.values()) {
        if (!newestInBatch || compareSnowflake(item.id, newestInBatch) > 0) {
          newestInBatch = item.id;
        }
        const record = toArchivedMessage(item, botId, botRoleId);
        if (record) records.push(record);
      }

      caughtUp += store.upsertMany(records);
      if (!newestInBatch || newestInBatch === after) break;
      after = newestInBatch;
      if (batch.size < remaining) break;
      await sleep(BACKFILL_DELAY_MS);
    }
  }

  // 階段 B：若尚未回溯到頻道開頭（或先前 0 則空同步誤標完成），繼續從最舊紀錄往前回填。
  const state = store.getSyncState(channelId);
  const existingCount = store.count(channelId);
  const shouldBackfill = shouldRunArchiveBackfill(
    state.backfillDone,
    existingCount,
    state.oldestMessageId,
  );
  let imported = 0;
  let nextProgressMark = 1000;
  let reachedBeginning = !shouldBackfill;
  if (shouldBackfill) {
    let before = state.oldestMessageId ?? undefined;
    while (maxBackfill === 0 || imported < maxBackfill) {
      const remaining =
        maxBackfill === 0 ? BACKFILL_PAGE_SIZE : Math.min(BACKFILL_PAGE_SIZE, maxBackfill - imported);
      const batch = await channel.messages.fetch({
        limit: remaining,
        ...(before ? { before } : {}),
      });
      if (batch.size === 0) {
        reachedBeginning = true;
        break;
      }

      const records: ArchivedMessage[] = [];
      let oldestInBatch: string | undefined;
      for (const item of batch.values()) {
        if (!oldestInBatch || compareSnowflake(item.id, oldestInBatch) < 0) {
          oldestInBatch = item.id;
        }
        const record = toArchivedMessage(item, botId, botRoleId);
        if (record) records.push(record);
      }

      imported += store.upsertMany(records);
      if (oldestInBatch) {
        before = oldestInBatch;
        store.setSyncState(channelId, { oldestMessageId: before, backfillDone: false });
      }
      if (imported >= nextProgressMark) {
        nextProgressMark = Math.floor(imported / 1000) * 1000 + 1000;
        const pctLabel =
          maxBackfill > 0
            ? `${Math.min(100, Math.round((imported / maxBackfill) * 1000) / 10).toFixed(1)}%（${imported} / ${maxBackfill} 則）`
            : `已回填 ${imported} 則（資料庫共 ${store.count(channelId)} 則）`;
        console.log(`[discord] 頻道 ${channelName} 歷史回填中：${pctLabel}…`);
      }
      if (batch.size < remaining) {
        reachedBeginning = true;
        break;
      }
      await sleep(BACKFILL_DELAY_MS);
    }

    // 只有真的曾取得訊息時才標記 backfillDone=true；完全 0 則時不永久鎖死，避免權限延遲或新頻道卡在 0 則。
    if (reachedBeginning && (before || existingCount > 0 || imported > 0)) {
      store.setSyncState(channelId, { oldestMessageId: before ?? null, backfillDone: true });
    }
  }

  console.log(
    `[discord] 頻道 ${channelName} 歷史同步完成（補新 ${caughtUp} 則、回填 ${imported} 則，資料庫共 ${store.count(channelId)} 則${reachedBeginning ? "，已達頻道開頭" : ""}）`,
  );
  return { guildId: guild?.id ?? null, channelName, added: caughtUp + imported };
}

/** 登入後的歷史同步。只有本次確實取得讀取權限的頻道可以交由個人記憶處理。 */
export async function syncMemoryChannels(
  client: Client,
  botId: string,
  options: Pick<DiscordBotOptions, "memoryChannels" | "archiveStore" | "archiveMaxBackfill" | "archiveSynced" | "workingMemory" | "autoMemory">,
  historyBefore: number,
): Promise<void> {
  const store = options.archiveStore;
  if (!store || !options.memoryChannels.size) return;
  const autoMemory = options.autoMemory ?? null;
  const limit = options.archiveMaxBackfill ?? DEFAULT_ARCHIVE_BACKFILL_LIMIT;
  const synced = new Map<string, string>();
  for (const channelId of options.memoryChannels) {
    try {
      const info = await backfillChannel(client, channelId, botId, store, limit);
      if (info.guildId) synced.set(channelId, info.guildId);
      if (info.guildId && info.added && options.archiveSynced) {
        void options.archiveSynced(info.guildId, channelId, botId).catch(() => {
          console.warn("[threads] 歷史分享索引未完成，下一輪接續");
        });
      }
      if (autoMemory && info.guildId) {
        const pendingAuthors = store.listAuthorsPendingExtraction(channelId, botId);
        if (pendingAuthors.length > 0) {
          const startStats = store.getExtractionStats(channelId, botId);
          const startPct =
            startStats.totalMessages > 0
              ? ((startStats.processedMessages / startStats.totalMessages) * 100).toFixed(1)
              : "0.0";
          console.log(
            `[memory] 開始從頻道 ${info.channelName} 的歷史紀錄背景整理個人記憶（目前 ${startPct}%｜待處理 ${startStats.pendingMessages} / ${startStats.totalMessages} 則｜待處理成員 ${pendingAuthors.length} 位）…`,
          );
          let lastLoggedKey = "";
          const summary = await autoMemory.extractFromArchive(
            store,
            channelId,
            guildMemoryScope(info.guildId),
            botId,
            undefined,
            (progress) => {
              const key = `${progress.doneMessages}/${progress.completedAuthors}`;
              if (key === lastLoggedKey) return;
              lastLoggedKey = key;
              console.log(
                `[memory] 頻道 ${info.channelName} 記憶整理進度：${progress.percent.toFixed(1)}%（${progress.doneMessages} / ${progress.totalMessages} 則｜已完成 ${progress.completedAuthors} / ${progress.totalAuthors} 位成員｜本輪新增／更新 ${progress.savedFacts} 項）`,
              );
            },
          );
          const endStats = store.getExtractionStats(channelId, botId);
          const endPct =
            endStats.totalMessages > 0
              ? ((endStats.processedMessages / endStats.totalMessages) * 100).toFixed(1)
              : "100.0";
          console.log(
            `[memory] 頻道 ${info.channelName} 歷史記憶整理結束：${endPct}%（本輪處理 ${summary.processedMessages} 則訊息，新增／更新 ${summary.savedFacts} 項記憶）`,
          );
        }
      }
    } catch (error) {
      console.warn(
        `[discord] 同步頻道 ${channelId} 歷史失敗（請確認大肥魚有該頻道的讀取訊息歷史記錄權限）：`,
        error instanceof Error ? error.message : error,
      );
    }
  }
  // 等各頻道同步完成再按發言順序整理。同一人可跨多個允許頻道更新資料。
  if (synced.size && options.workingMemory) {
    try {
      await options.workingMemory.replay(synced, botId, historyBefore);
    } catch {
      console.warn("[memory] 歷史整理未完成，下次啟動會接續未處理的訊息");
    }
  }
}

function canBotReplyInChannel(message: Message): boolean {
  if (!message.guildId) return false;
  const channel = message.channel;
  if (!channel.isSendable()) return false;
  const me = message.guild?.members.me;
  if (me && "permissionsFor" in channel && typeof channel.permissionsFor === "function") {
    const perms = channel.permissionsFor(me);
    if (perms) {
      if (!perms.has(PermissionFlagsBits.ViewChannel)) return false;
      const sendBit = channel.isThread()
        ? PermissionFlagsBits.SendMessagesInThreads
        : PermissionFlagsBits.SendMessages;
      if (!perms.has(sendBit)) return false;
    }
  }
  return true;
}

async function handleMessage(
  message: Message,
  botId: string,
  options: DiscordBotOptions,
  recentIds: RecentIdSet,
  cooldown: UserCooldown,
  resetTimestamps: Map<string, number>,
  questions: PendingQuestions,
): Promise<void> {
  const botRoleId = message.guild?.members.me?.roles.botRole?.id;
  const isMemoryChannel = options.memoryChannels.has(message.channelId);
  const memorySession = isMemoryChannel && message.guildId && !message.author.bot && !message.system && message.webhookId === null
    ? options.workingMemory?.observe({ guildId: message.guildId, userId: message.author.id }, message.channelId)
    : undefined;
  const question = memorySession
    ? questions.take(message.channelId, message.author.id, message.createdTimestamp, message.reference?.messageId)
    : undefined;

  // 記憶頻道內的新訊息即時寫入歷史資料庫（包含未標記大肥魚的聊天與大肥魚自己的回覆）。
  if (options.archiveStore && message.guildId && isMemoryChannel) {
    const archived = toArchivedMessage(message, botId, botRoleId);
    if (archived) {
      try {
        options.archiveStore.upsertMany([archived]);
      } catch (error) {
        console.warn("[discord] 寫入頻道歷史失敗：", error instanceof Error ? error.message : error);
      }
    }
  }

  if (isMemoryChannel && message.guildId && !message.author.bot && !message.system && message.webhookId === null) {
    options.observeThreads?.(message.guildId, message.content);
  }

  const mentionsBot =
    message.mentions.users.has(botId) ||
    (botRoleId !== undefined && message.mentions.roles.has(botRoleId));

  let cachedReference: Message | null | undefined;
  const getReference = async (): Promise<Message | null> => {
    if (cachedReference !== undefined) return cachedReference;
    if (!message.reference?.messageId) {
      cachedReference = null;
      return null;
    }
    try {
      cachedReference = await message.fetchReference();
    } catch {
      cachedReference = null;
    }
    return cachedReference;
  };

  const canReply = canBotReplyInChannel(message);
  const allowed = await shouldRespond({
    authorIsBot: message.author.bot,
    isWebhook: message.webhookId !== null,
    isSystem: message.system,
    guildId: message.guildId,
    channelId: message.channelId,
    canReply,
    mentionsBot,
    isReplyToBot: async () => (await getReference())?.author.id === botId,
    matchesNameCall: () => {
      const words = options.liveness?.nameTriggerWords ?? [];
      if (words.length === 0) return false;
      if (!matchesNameTrigger(message.content, words)) return false;
      return options.livenessTracker ? options.livenessTracker.allowNameTrigger(message.channelId) : true;
    },
  });
  if (allowed && !recentIds.markIfNew(message.id)) return;
  if (!allowed || !cooldown.allow(message.author.id)) {
    // 未標記或仍在回覆冷卻時，確認短答與關係自述只在背景整理。
    if (question && message.guildId && options.workingMemory) {
      void options.workingMemory.learn({
        guildId: message.guildId, userId: message.author.id, channelId: message.channelId,
        id: message.id, at: message.createdTimestamp, text: stripBotMention(message.content, botId, botRoleId), answer: "",
        question, session: memorySession, confirmationOnly: true,
      }).catch(() => console.warn("[memory] 略過無效的確認事件"));
    }
    if (memorySession && message.guildId && options.workingMemory?.relations) {
      void options.workingMemory.learn({
        guildId:message.guildId,userId:message.author.id,channelId:message.channelId,
        id:message.id,at:message.createdTimestamp,session:memorySession,answer:"",relationOnly:true,
        text:cleanContent(stripBotMention(message.content,botId,botRoleId),message.channel).trim(),
        memberRefs:memberReferences(message,botId),botId,
      }).catch(()=>console.warn("[memory] 本輪關係未完成整理"));
    }
    if (allowed) return;
    // 若大肥魚正在同伺服器語音房中、且成員直接把圖片貼進大肥魚看得到且可運作的文字頻道（未 @ 大肥魚），
    // 先快取至純記憶體橋接器，讓成員可立刻開麥克風直接問「剛貼的那張圖」。
    if (
      options.recentTextBridge &&
      options.vision?.enabled &&
      message.guildId &&
      !message.author.bot &&
      !message.system &&
      message.webhookId === null &&
      canReply &&
      options.isVoiceActive?.(message.guildId)
    ) {
      const atts = extractAttachments(message);
      if (atts.some(isImageLikeAttachment)) {
        const speakerName = message.member?.displayName ?? message.author.displayName;
        const caption = cleanContent(message.content, message.channel).trim();
        void collectDiscordImages(atts, [], options.vision)
          .then((res) => {
            if (res.images.length > 0 && message.guildId) {
              options.recentTextBridge?.recordPostedImages(
                message.guildId,
                speakerName,
                caption,
                res.images,
              );
            }
          })
          .catch(() => undefined);
      }
    }
    return;
  }
  const channel = message.channel;
  if (!channel.isSendable()) return;

  const stripped = stripBotMention(message.content, botId, botRoleId);
  const song = mentionsBot && stripped !== message.content.trim() ? mentionedSong(stripped) : undefined;
  if (song && message.guildId && options.voiceChat?.requestTextSong) {
    if (!isCommandChannelAllowed(message.channelId, options.commandChannels ?? DEFAULT_COMMAND_CHANNEL_POLICY)) {
      await message.reply({ content: "這個頻道沒有開放點歌指令。", allowedMentions: NO_PINGS });
      return;
    }
    const error = songInputError(song);
    if (error) {
      await message.reply({ content: error, allowedMentions: NO_PINGS });
      return;
    }
    let prompt: Message | undefined;
    const update = (content: string) => prompt
      ? prompt.edit({ content, components: [], allowedMentions: NO_PINGS })
      : message.reply({ content, allowedMentions: NO_PINGS });
    const result = await options.voiceChat.requestTextSong(message.guildId, message.author.id, song, {
      memberChannel: async () => message.guild?.voiceStates.cache.get(message.author.id)?.channelId ?? undefined,
      confirm: (title, signal) => confirmSong(message.author.id, title, signal, async opts => {
        prompt = await message.reply(opts);
        return prompt;
      }),
      update,
    });
    await update(result);
    return;
  }
  const rawBaseText = cleanContent(stripped, channel).trim();
  const speaker = message.member?.displayName ?? message.author.displayName;

  const sendTyping = (): void => {
    channel.sendTyping().catch(() => undefined);
  };
  sendTyping();
  const typingTimer = setInterval(sendTyping, TYPING_REFRESH_MS);

  // 0. 檢查本次訊息及被回覆訊息的圖片附件（嚴格限制來源、格式、大小、張數與下載逾時）。
  const referenced = await getReference();
  const primaryAttachments = extractAttachments(message);
  const referencedAttachments = extractAttachments(referenced);
  const hasAnyImageAttachment = [...primaryAttachments, ...referencedAttachments].some(isImageLikeAttachment);

  let images: ImageInput[] = [];
  let imageNoticeSuffix = "";
  let baseText = rawBaseText || EMPTY_MENTION_TEXT;

  if (hasAnyImageAttachment) {
    if (options.vision?.enabled) {
      const collected = await collectDiscordImages(primaryAttachments, referencedAttachments, options.vision);
      images = collected.images;
      if (images.length > 0) {
        if (!rawBaseText) baseText = IMAGE_ONLY_PROMPT;
        if (collected.notices.length > 0) {
          imageNoticeSuffix = `\n（系統提示：${collected.notices.join("；")}，請只針對實際看得到的圖片回答）`;
        }
      } else if (collected.notices.length > 0) {
        if (!rawBaseText) {
          clearInterval(typingTimer);
          await message.reply({
            content: sanitizeMentions(`沒辦法看這張圖：${collected.notices.join("；")}`),
            allowedMentions: NO_PINGS,
          });
          return;
        }
        imageNoticeSuffix = `\n（系統提示：對方雖附了圖片但無法讀取：${collected.notices.join("；")}，請誠實說明看不到圖、勿猜測內容）`;
      }
    } else if (!rawBaseText) {
      baseText = "（對方傳了圖片，但圖片理解功能目前未啟用，請誠實說明現在看不到圖）";
    } else {
      imageNoticeSuffix = "\n（系統提示：這則訊息附有圖片，但目前未啟用圖片理解，請勿假裝看過圖片）";
    }
  }

  // 抓取任何脈絡之前先記下逐字稿世代：之後到引擎處理這一輪之前若有 /reset、記憶或人設指令，
  // 引擎會發現世代不同，這一輪就不延續、不提交逐字稿（手上的頻道訊息、記憶與 RAG 可能已過期）。
  const transcriptEpoch = options.replier.getTranscriptEpoch?.();

  // 1. 即時讀取頻道近期既有訊息，確保當下對話脈絡絕不漏接。
  let historyOverride: ChatMessage[] | undefined;
  let fetchedIds: Set<string> | undefined;
  // 快取版面下固定讀到單次上限：引擎只把「上次之後新出現的訊息」接在逐字稿後面，讀得多才銜接得上；
  // 被回覆摘要與 RAG 排除清單仍只看最新 historyLow 則（舊語意）。
  const historyLow = resolveHistoryFetchLimit(options.historyMaxMessages);
  const cacheLayout = options.promptCacheLayout ?? true;
  const fetchLimit = cacheLayout ? PROMPT_CACHE_FETCH_LIMIT : historyLow;
  let historyFields: Pick<
    ReplyContext,
    "historyEntries" | "triggerId" | "oldestFetchedId" | "fetchSaturated" | "historyUnavailable"
  > = cacheLayout ? { historyUnavailable: true } : {};
  try {
    const fetched = await channel.messages.fetch({ before: message.id, limit: fetchLimit });
    const resetAfter = resetTimestamps.get(message.channelId) ?? 0;
    const prepared = prepareFetchedHistory(
      [...fetched.values()].map((item) => {
        const cleaned = cleanContent(stripBotMention(item.content, botId, botRoleId), channel).trim();
        const itemHasImage = extractAttachments(item).some(isImageLikeAttachment);
        return {
          id: item.id,
          createdTimestamp: item.createdTimestamp,
          replyToId: item.reference?.messageId,
          authorId: item.author.id,
          authorIsBot: item.author.bot,
          isWebhook: item.webhookId !== null,
          isSystem: item.system,
          speaker: item.member?.displayName ?? item.author.displayName,
          content: cleaned || (itemHasImage ? "[圖片]" : ""),
        };
      }),
      { botId, resetAfterTimestamp: resetAfter, historyLow, fetchLimit, triggerId: message.id },
    );
    historyOverride = prepared.historyOverride;
    fetchedIds = prepared.recentIds;
    if (cacheLayout) historyFields = prepared.replyFields;
  } catch (error) {
    console.warn(
      "[discord] 無法讀取頻道既有訊息，改用本次啟動後的暫存對話：",
      error instanceof Error ? error.message : error,
    );
  }

  // 若回覆的是較早的訊息（不在剛抓的近期清單中），補上被回覆內容摘要。
  let text = `${baseText}${imageNoticeSuffix}`;
  if (referenced && (!fetchedIds || !fetchedIds.has(referenced.id))) {
    const refContent = cleanContent(stripBotMention(referenced.content, botId, botRoleId), channel)
      .replace(/\s+/g, " ")
      .trim();
    if (refContent) {
      const refSpeaker = referenced.member?.displayName ?? referenced.author.displayName;
      const snippet = Array.from(refContent).slice(0, MAX_REFERENCED_SNIPPET).join("");
      text = `（回覆 ${cleanSpeakerName(refSpeaker)}：「${snippet}」）\n${text}`;
    }
  }

  // 2. 組裝回覆脈絡：個人記憶、LLM 控制的 RAG（±2 對話片段＋點名成員的公開頻道記憶）、
  //    小日記、伺服器人設與互動節奏段落（與本機唯讀 Debug 工具共用 buildTextReplyContext）。
  const excludeIds = new Set<string>(fetchedIds ?? []);
  excludeIds.add(message.id);
  if (referenced) excludeIds.add(referenced.id);
  const livenessCfg = options.liveness;
  const localEmojis = (text: string) => filterGuildEmojis(text, message.guild);
  const custom = message.guild && livenessCfg?.reactionsEnabled
    ? options.emojiCatalog?.candidates(message.guild, baseText + "\n" + (historyOverride?.slice(-2).map(m => m.content).join("\n") ?? ""))
    : undefined;
  const tracker = options.livenessTracker ?? null;
  const replyContext = await buildTextReplyContext(options, {
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author.id,
    speaker,
    baseText,
    isMemoryChannel,
    historyOverride,
    // RAG 查詢判斷延續上一輪請求所需的欄位（讀不到頻道訊息或舊版面時為空，判斷退回單次請求）。
    historyEntries: historyFields.historyEntries,
    triggerId: historyFields.triggerId,
    transcriptEpoch,
    excludeIds,
    appendSections: () => [
      { key: "本服表情", text: custom?.text },
      {
        key: "成員活動狀態",
        text:
          options.activityAwarenessEnabled && message.guild
            ? getChannelActivityContext(message.guild, message.channelId)
            : undefined,
      },
    ],
  });

  let answer: string;
  let repliedOk = false;
  let pendingMood: string | undefined;
  let pendingReaction: string | undefined;
  let pendingFollowup: string | undefined;

  // 語音頻道進行中時，文字頻道僅做純文字回覆（不碰 Live2D 提示／姿態／表情，也絕不推 OBS 字幕）
  const voiceActiveNow = options.isVoiceActive?.() ?? false;
  if (!voiceActiveNow) {
    options.onTextActivityState?.("thinking");
  }
  try {
    answer = await options.replier.reply(message.channelId, text, speaker, {
      ...replyContext.replyOptions,
      allowThreadsHints: !!message.member && !channel.isDMBased() && !!channel.permissionsFor(message.member)?.has(PermissionFlagsBits.ReadMessageHistory),
      ...historyFields,
      ...(transcriptEpoch !== undefined ? { transcriptEpoch } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(voiceActiveNow ? { skipLive2d: true } : {}),
      onRawReply: (rawReply) => {
        const parsed = parseAndStripLivenessTags(rawReply, name => !!custom?.resolve(name));
        pendingReaction = parsed.reactionEmoji;
        pendingMood = parsed.mood;
        if (parsed.followup && livenessCfg?.followupEnabled) {
          pendingFollowup = parsed.followup;
        }
        return parsed.text;
      },
      onFinalReply: async (text, trace) => {
        const clean = localEmojis(text);
        return pendingReaction
          ? deliverReaction(message, pendingReaction, Boolean(livenessCfg?.reactionsEnabled), clean, trace, 1200, custom?.resolve)
          : clean;
      },
    });
    repliedOk = true;
    // 明示心情優先於 Live2D 的表情推測，只更新這位發言者。
    if (pendingMood && livenessCfg?.moodEnabled !== false)
      tracker?.setMood(message.channelId, pendingMood, message.author.id);
    tracker?.recordInteraction(message.channelId);
    if (message.guildId) {
      options.recentTextBridge?.recordTextTurn(
        message.guildId,
        speaker,
        rawBaseText || (images.length > 0 ? "[圖片]" : ""),
        answer,
        images,
      );
    }
    if (!voiceActiveNow) {
      options.onTextActivityState?.("idle");
    }
  } catch (error) {
    console.error("[discord] 產生回覆失敗：", error instanceof Error ? error.message : error);
    answer = describeError(error);
    if (!voiceActiveNow) {
      options.onTextActivityState?.("idle");
    }
  } finally {
    clearInterval(typingTimer);
  }

  // 分段前先移除外服標記，避免超長內容切開標記而洩漏其片段。
  const sanitizedAnswer = localEmojis(sanitizeMentions(answer));
  const rawParts =
    repliedOk && livenessCfg?.burstReply ? splitBurstMessages(sanitizedAnswer) : [sanitizedAnswer];
  const chunks = rawParts.flatMap((part) => splitMessage(part));
  const [first, ...rest] = chunks;
  if (first === undefined) return;
  // 回覆的每個分段一送出就登記訊息 ID：內容已在引擎的逐字稿裡，之後從頻道抓回時不再重複追加。
  // 錯誤訊息與補話不登記，之後照一般頻道訊息處理。
  const noteOwnMessage = (sent: unknown): void => {
    if (!repliedOk) return;
    const id = (sent as { id?: unknown } | null | undefined)?.id;
    if (typeof id === "string") options.replier.noteOwnMessages?.(message.channelId, [id], message.id);
  };
  const sent = await message.reply({ content: first, allowedMentions: NO_PINGS });
  noteOwnMessage(sent);
  if (memorySession && repliedOk) {
    questions.sent(message.channelId, message.author.id, sent.id, sent.createdTimestamp, rest.length ? "" : first);
  }
  for (const chunk of rest) {
    if (livenessCfg?.burstReply) {
      channel.sendTyping().catch(() => undefined);
      await sleep(computeBurstDelayMs(chunk));
    }
    const content = localEmojis(chunk);
    if (content) noteOwnMessage(await channel.send({ content, allowedMentions: NO_PINGS }));
  }

  // 偶發「補話」：嚴格受每頻道冷卻時間限制，絕不洗頻
  if (repliedOk && pendingFollowup) {
    const formattedFollowup = localEmojis(sanitizeMentions(
      options.formatText ? options.formatText(pendingFollowup) : pendingFollowup,
    ));
    if (formattedFollowup && tracker?.consumeFollowupSlot(message.channelId)) {
      void (async () => {
        try {
          await sleep(2600 + Math.floor(Math.random() * 1400));
          channel.sendTyping().catch(() => undefined);
          await sleep(850);
          const content = localEmojis(formattedFollowup);
          if (content) await channel.send({ content, allowedMentions: NO_PINGS });
        } catch {
          // 補話失敗靜默略過
        }
      })();
    }
  }

  // 回覆已送出後，僅於記憶頻道內在背景嘗試自動抽取記憶與更新今日頻道小日記，不拖慢對話回應。
  if (repliedOk && isMemoryChannel && options.workingMemory && message.guildId && rawBaseText &&
      !message.author.bot && !message.system && message.webhookId === null) {
    void options.workingMemory.learn({
      guildId: message.guildId, userId: message.author.id, channelId: message.channelId,
      id: message.id, at: message.createdTimestamp, text: rawBaseText, answer, session: memorySession, question,
      memberRefs:memberReferences(message,botId),botId,
    }).catch(() => console.warn("[memory] 略過無效的成員事件"));
  } else if (repliedOk && isMemoryChannel && options.autoMemory && message.guildId) {
    void options.autoMemory.schedule(
      guildMemoryScope(message.guildId),
      message.author.id,
      speaker,
      baseText,
      answer,
    );
  }
  if (repliedOk && isMemoryChannel && options.diaryWriter) {
    options.diaryWriter.recordTurn(message.channelId, speaker, baseText, answer);
  }
}

/** 只有明確呼叫此函式才會登入；單純 import 本模組不會連線。 */
export async function startDiscordBot(options: DiscordBotOptions): Promise<Client> {
  if (!options.token) throw new Error("缺少 Discord Token");

  const commandChannels = options.commandChannels ?? DEFAULT_COMMAND_CHANNEL_POLICY;
  if (options.usedLegacyAllowedChannels) {
    console.warn(
      "[discord] 偵測到舊版設定 ALLOWED_CHANNELS，已暫時當作 MEMORY_CHANNELS 使用；建議改名為 MEMORY_CHANNELS。",
    );
  }

  const historyBefore = Date.now();
  const recentIds = new RecentIdSet();
  const questions = new PendingQuestions();
  const cooldown = new UserCooldown(options.userCooldownMs ?? DEFAULT_USER_COOLDOWN_MS);
  const resetTimestamps = new Map<string, number>();
  const slashCommands = [
    RESET_COMMAND,
    ...(options.threadsReport ? [THREADS_COMMAND] : []),
    ...(options.memoryStore ? MEMORY_COMMANDS : []),
    ...(options.workingMemory ? PROFILE_COMMANDS : []),
    ...(options.guildPersonaStore ? [PERSONA_COMMAND] : []),
    ...(options.voice ? VOICE_COMMANDS : []),
    ...(options.vts ? [LIVE2D_COMMAND] : []),
  ];

  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildExpressions, // 即使停用反應，文字發送仍須核對最新的表情清單。
    GatewayIntentBits.MessageContent,
    ...activityIntents(options.activityAwarenessEnabled === true),
    ...(options.voice || options.onVoiceStateUpdate ? [GatewayIntentBits.GuildVoiceStates] : []),
  ];

  const client = new Client({
    intents,
    allowedMentions: NO_PINGS,
    failIfNotExists: false,
  });

  client.once(Events.ClientReady, (ready) => {
    options.emojiCatalog?.connect(ready);
    const commandLabel =
      commandChannels.mode === "whitelist"
        ? `白名單（僅限 ${commandChannels.channels.size} 個頻道）`
        : commandChannels.channels.size > 0
          ? `黑名單（排除 ${commandChannels.channels.size} 個頻道）`
          : "黑名單（全頻道可用）";
    console.log(
      `[discord] 已登入為 ${ready.user.tag}｜文字回覆：依 Discord 頻道權限｜記憶頻道數：${options.memoryChannels.size}｜斜線指令：${commandLabel}`,
    );

    if (options.liveness?.presenceEnabled) {
      const updatePresence = (): void => {
        try {
          const schedule = getTaipeiSchedule();
          ready.user.setPresence({
            status: "online",
            activities: [
              {
                name: schedule.activity,
                state: schedule.activity,
                type: ActivityType.Custom,
              },
            ],
          });
        } catch {
          // 忽略狀態更新失敗
        }
      };
      updatePresence();
      const presenceTimer = setInterval(updatePresence, 15 * 60 * 1000);
      presenceTimer.unref?.();
    }
    void Promise.all(
      ready.guilds.cache.map(async (guild) => {
        try {
          await guild.commands.set(slashCommands);
          const names = slashCommands.map((c) => `/${c.name}`).join("、");
          console.log(`[discord] 已在伺服器 ${guild.name} 註冊指令：${names}`);
        } catch (error) {
          console.warn(
            `[discord] 無法在伺服器 ${guild.name} 註冊斜線指令（邀請連結需勾選 applications.commands）：`,
            error instanceof Error ? error.message : error,
          );
        }
      }),
    );

    if (options.activityEntryPointEnabled) {
      void (async () => {
        try {
          const existing = (await ready.rest.get(
            Routes.applicationCommands(ready.application.id),
          )) as Array<{ id: string; name: string; type?: number; handler?: number }>;
          const entry = existing.find((cmd) => cmd.type === 4);
          if (!entry) {
            await ready.rest.post(Routes.applicationCommands(ready.application.id), {
              body: {
                name: "launch",
                description: "開啟大肥魚語音舞台（Live2D 與即時字幕）",
                type: 4,
                handler: 2,
                integration_types: [0],
                contexts: [0],
              },
            });
            console.log("[discord] 已註冊全域 Activity 進入點指令（/launch）");
          } else {
            console.log(
              `[discord] 全域 Activity 進入點指令已就緒（/${entry.name}，handler=${entry.handler ?? "未知"}）`,
            );
          }
        } catch (error) {
          console.warn(
            "[discord] 註冊 Activity 進入點指令失敗：",
            error instanceof Error ? error.message : error,
          );
        }
      })();
    }

    void syncMemoryChannels(client, ready.user.id, options, historyBefore).catch(() => {
      console.warn("[memory] 歷史同步未完成，下次啟動會接續未處理的訊息");
    });
  });
  client.on(Events.ShardDisconnect, (event, shardId) => {
    console.warn(`[discord] 連線中斷（shard ${shardId}，代碼 ${event.code}）`);
  });
  client.on(Events.ShardReconnecting, (shardId) => {
    console.log(`[discord] 正在重新連線（shard ${shardId}）…`);
  });
  client.on(Events.ShardResume, (shardId, replayedEvents) => {
    console.log(`[discord] 已恢復連線（shard ${shardId}，重播事件 ${replayedEvents}）`);
  });
  client.on(Events.Warn, (message) => {
    console.warn("[discord] 警告：", message);
  });
  client.on(Events.Error, (error) => {
    console.error("[discord] 用戶端錯誤：", error.message);
  });
  client.on(Events.MessageCreate, (message) => {
    const botId = client.user?.id;
    if (!botId) return;
    handleMessage(message, botId, options, recentIds, cooldown, resetTimestamps, questions).catch((error: unknown) => {
      console.error("[discord] 處理訊息失敗：", error instanceof Error ? error.message : error);
    });
  });
  if (options.voice) {
    const voice = options.voice;
    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      const botId = client.user?.id;
      if (!botId) return;
      if (newState.id !== botId) {
        if (oldState.channelId && oldState.channelId !== newState.channelId) {
          options.voiceChat?.songMemberLeft?.(newState.guild.id, newState.id, oldState.channelId);
        }
        return;
      }
      if (oldState.channelId && newState.channelId && oldState.channelId !== newState.channelId) {
        options.voiceChat?.cancelGuild(newState.guild.id);
      }
      voice.handleBotVoiceStateUpdate(oldState, newState);
    });
  }
  if (options.onVoiceStateUpdate) {
    const onVoiceStateUpdate = options.onVoiceStateUpdate;
    client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      try {
        onVoiceStateUpdate({
          guildId: newState.guild.id,
          userId: newState.id,
          isSelf: newState.id === client.user?.id,
          oldChannelId: oldState.channelId ?? null,
          channelId: newState.channelId ?? null,
        });
      } catch (error) {
        console.error("[discord] 處理語音狀態事件失敗：", error instanceof Error ? error.message : error);
      }
    });
  }
  client.on(Events.InteractionCreate, (interaction) => {
    if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith("player:")) {
      void handlePlayerComponent(interaction,
        !!interaction.channelId && isCommandChannelAllowed(interaction.channelId, commandChannels),
        options.voiceChat?.controlSong?.bind(options.voiceChat))
        .catch(() => console.warn("[discord] 私人播放器互動未完成。"));
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    const songPanel = privatePanel(interaction.id, interaction.createdTimestamp, opts => interaction.editReply(opts));
    handleSlashCommand(
      {
        commandName: interaction.commandName,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
        speaker:
          interaction.member && "displayName" in interaction.member && typeof interaction.member.displayName === "string"
            ? interaction.member.displayName
            : interaction.user.displayName,
        canReadHistory: interaction.memberPermissions?.has(PermissionFlagsBits.ReadMessageHistory) ?? false,
        canManageGuild: interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false,
        getStringOption: (name) => interaction.options.getString(name),
        getMemberVoiceChannel: async () => {
          if (!interaction.guild) return null;
          const cached = interaction.guild.members.cache.get(interaction.user.id);
          if (cached?.voice.channel) return cached.voice.channel;
          try {
            const member = await interaction.guild.members.fetch(interaction.user.id);
            return member.voice.channel;
          } catch {
            return null;
          }
        },
        deferReply: (opts) => interaction.deferReply(opts),
        editReply: (opts) => interaction.editReply({ ...opts, components: [] }),
        songPanel,
        confirmSong: (title, signal) => confirmSong(interaction.user.id, title, signal, async opts => {
          const message = await interaction.editReply(opts);
          songPanel.key = message.id;
          return message;
        }),
        reply: (opts) => interaction.reply(opts),
      },
      commandChannels,
      options.replier,
      {
        threadsReport: options.threadsReport,
        workingMemory: options.workingMemory,
        memoryStore: options.memoryStore ?? null,
        guildPersonaStore: options.guildPersonaStore ?? null,
        recentTextBridge: options.recentTextBridge ?? null,
        voice: options.voice ?? null,
        voiceChat: options.voiceChat ?? null,
        vts: options.vts ?? null,
        resetTimestamps,
      },
    ).catch((error: unknown) => {
      if (["sing", "player", "queue", "skip"].includes(interaction.commandName)) console.warn("[discord] 點歌指令未完成。");
      else console.error("[discord] 處理斜線指令失敗：", error instanceof Error ? error.message : error);
    });
  });

  await client.login(options.token);
  return client;
}
