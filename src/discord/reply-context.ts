import {
  type ArchiveSnippet,
  type ChannelArchiveStore,
  formatRagReference,
} from "../memory/archive.js";
import type { ReplyContext } from "../core/chat.js";
import type { LivenessConfig } from "../config.js";
import type { ChatMessage } from "../core/llm.js";
import { formatPersonalMemoryReference } from "../core/text.js";
import type { MemberPublicFacts, MemoryFact, MemoryStore } from "../memory/memory.js";
import type { RagQueryPlan } from "../memory/rag.js";
import type { GuildPersonaStore } from "./guild-persona.js";
import type { ChannelDiaryEntry, ChannelDiaryStore, LivenessTracker } from "./liveness.js";

/**
 * 文字回覆的上下文組裝（個人記憶、RAG、小日記、伺服器人設、互動節奏段落）。
 * Discord 文字頻道與本機唯讀 Debug 工具共用同一套邏輯，避免兩邊行為漂移；
 * 本模組不可 import discord.js，資料來源一律由呼叫端注入。
 */

const DEFAULT_HISTORY_FETCH_LIMIT = 16;

/**
 * 每次回覆要帶入的近期頻道訊息則數上限（Discord 單次讀取上限為 100）。
 * Discord 即時讀取與本機 Debug 工具的歸檔起始歷史共用同一個計算。
 */
export function resolveHistoryFetchLimit(historyMaxMessages?: number): number {
  return Math.min(100, Math.max(1, historyMaxMessages ?? DEFAULT_HISTORY_FETCH_LIMIT));
}

export function guildMemoryScope(guildId: string): string {
  return `guild:${guildId}`;
}

/**
 * 組裝所需的資料來源：以既有 store 的方法子集定義，正式 store 可直接傳入；
 * 唯讀工具則提供只做 SELECT 的實作。
 */
export interface ReplyContextSources {
  memoryStore?: Pick<MemoryStore, "list" | "findPublicByMemberNames"> | null | undefined;
  archiveStore?: Pick<ChannelArchiveStore, "searchWithContext"> | null | undefined;
  diaryStore?: Pick<ChannelDiaryStore, "listRecent"> | null | undefined;
  guildPersonaStore?: Pick<GuildPersonaStore, "getPromptSection"> | null | undefined;
  livenessTracker?: Pick<LivenessTracker, "buildPromptSection"> | null | undefined;
  liveness?:
    | Pick<LivenessConfig, "reactionsEnabled" | "followupEnabled" | "moodEnabled" | "diaryEnabled">
    | undefined;
  /** 由 LLM 決定是否查詢頻道歷史與點名成員的公開記憶。 */
  planRag?:
    | ((
        speaker: string,
        userText: string,
        recentHistory: readonly ChatMessage[],
      ) => Promise<RagQueryPlan>)
    | undefined;
}

export interface TextReplyContextInput {
  guildId: string | null | undefined;
  channelId: string;
  authorId: string;
  speaker: string;
  /** 本次提問的純文字（不含引用摘要與圖片提示），用於 RAG 查詢判斷。 */
  baseText: string;
  /** 是否為記憶頻道：決定是否帶入頻道歷史 RAG 與小日記。 */
  isMemoryChannel: boolean;
  /** 近期對話；未取得時為 undefined（RAG 判斷以空陣列代入，且不覆寫引擎短期歷史）。 */
  historyOverride?: ChatMessage[] | undefined;
  /** 檢索頻道歷史時要排除的訊息 ID（已出現在近期對話、本次訊息與被引用訊息）。 */
  excludeIds?: ReadonlySet<string> | undefined;
  /** 呼叫端專屬的附加系統段落（例如 Discord 活動感知），接在人設與互動節奏段落之後；於組裝當下才取值。 */
  appendSections?: (() => readonly (string | undefined)[]) | undefined;
}

export interface TextReplyContext {
  personalFacts: MemoryFact[];
  /** 本輪 RAG 查詢規劃；未執行規劃時為 null。 */
  ragPlan: RagQueryPlan | null;
  archiveSnippets: ArchiveSnippet[];
  memberMemories: MemberPublicFacts[];
  recentDiaries: ChannelDiaryEntry[];
  guildPersonaSection: string | undefined;
  livenessSection: string | undefined;
  extraSystemPrompt: string | undefined;
  /** 可直接展開傳給 Replier.reply() 的選項（只含本函式負責的欄位）。 */
  replyOptions: Pick<
    ReplyContext,
    "historyOverride" | "formatMemory" | "formatArchive" | "extraSystemPrompt"
  >;
}

export async function buildTextReplyContext(
  sources: ReplyContextSources,
  input: TextReplyContextInput,
): Promise<TextReplyContext> {
  const { guildId, channelId, authorId, isMemoryChannel, historyOverride } = input;

  // 取得提問者個人記憶，並由 LLM 控制是否進行 RAG（±2 對話片段＋點名成員的公開頻道記憶）。
  let personalFacts: MemoryFact[] = [];
  if (sources.memoryStore && guildId) {
    try {
      personalFacts = sources.memoryStore.list(guildMemoryScope(guildId), authorId);
    } catch (error) {
      console.warn("[discord] 讀取個人記憶失敗：", error instanceof Error ? error.message : error);
    }
  }

  let ragPlan: RagQueryPlan | null = null;
  let archiveSnippets: ArchiveSnippet[] = [];
  let memberMemories: MemberPublicFacts[] = [];
  const canSearchArchive = isMemoryChannel && Boolean(sources.archiveStore);
  if (sources.planRag && (canSearchArchive || sources.memoryStore)) {
    const plan = await sources.planRag(input.speaker, input.baseText, historyOverride ?? []);
    ragPlan = plan;
    if (canSearchArchive && sources.archiveStore && plan.queries.length > 0) {
      try {
        archiveSnippets = sources.archiveStore.searchWithContext(channelId, plan.queries, {
          ...(input.excludeIds ? { excludeIds: input.excludeIds } : {}),
          windowSize: 2,
          maxSnippets: 3,
        });
      } catch (error) {
        console.warn("[discord] 檢索頻道歷史失敗：", error instanceof Error ? error.message : error);
      }
    }
    if (sources.memoryStore && guildId && plan.members.length > 0) {
      try {
        memberMemories = sources.memoryStore.findPublicByMemberNames(
          guildMemoryScope(guildId),
          authorId,
          plan.members,
        );
      } catch (error) {
        console.warn("[discord] 讀取提及成員公開記憶失敗：", error instanceof Error ? error.message : error);
      }
    }
  }

  const livenessCfg = sources.liveness;
  const recentDiaries =
    isMemoryChannel && livenessCfg?.diaryEnabled && sources.diaryStore
      ? sources.diaryStore.listRecent(channelId, 2)
      : [];
  const guildPersonaSection =
    guildId && sources.guildPersonaStore
      ? sources.guildPersonaStore.getPromptSection(guildId)
      : undefined;
  const livenessSection = sources.livenessTracker
    ? sources.livenessTracker.buildPromptSection(channelId, {
        allowReact: livenessCfg?.reactionsEnabled ?? false,
        allowFollowup: livenessCfg?.followupEnabled ?? false,
        allowMood: livenessCfg?.moodEnabled ?? true,
        recentDiaries,
      })
    : undefined;
  // 順序固定：伺服器人設 → 互動節奏 → 呼叫端附加段落。
  const extraSystemPrompt =
    [guildPersonaSection, livenessSection, ...(input.appendSections?.() ?? [])]
      .filter(Boolean)
      .join("\n\n") || undefined;

  return {
    personalFacts,
    ragPlan,
    archiveSnippets,
    memberMemories,
    recentDiaries,
    guildPersonaSection,
    livenessSection,
    extraSystemPrompt,
    replyOptions: {
      ...(historyOverride !== undefined ? { historyOverride } : {}),
      ...(personalFacts.length > 0
        ? { formatMemory: (maxTokens) => formatPersonalMemoryReference(personalFacts, maxTokens) }
        : {}),
      ...(archiveSnippets.length > 0 || memberMemories.length > 0
        ? { formatArchive: (maxTokens) => formatRagReference(archiveSnippets, memberMemories, maxTokens) }
        : {}),
      ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
    },
  };
}
