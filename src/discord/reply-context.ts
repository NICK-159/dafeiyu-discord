import { workingFacts, type WorkingMemory } from "../memory/working.js";
import {
  type ArchiveSnippet,
  type ChannelArchiveStore,
  formatRagReference,
} from "../memory/archive.js";
import type { ReplyContext, TurnContextSection } from "../core/chat.js";
import type { LivenessConfig } from "../config.js";
import type { ChatMessage } from "../core/llm.js";
import { formatPersonalMemoryReference } from "../core/text.js";
import type { MemberPublicFacts, MemoryFact, MemoryStore } from "../memory/memory.js";
import type { PlanRagFn, RagPlanMeta, RagQueryPlan } from "../memory/rag.js";
import type { GuildPersonaStore } from "./guild-persona.js";
import type { ChannelDiaryEntry, ChannelDiaryStore, LivenessTracker } from "./liveness.js";

/**
 * 文字回覆的上下文組裝（個人記憶、RAG、小日記、伺服器人設、互動節奏段落）。
 * Discord 文字頻道與本機唯讀 Debug 工具共用同一套邏輯，避免兩邊行為漂移；
 * 本模組不可 import discord.js，資料來源一律由呼叫端注入。
 */

const DEFAULT_HISTORY_FETCH_LIMIT = 16;

/**
 * 每次回覆要讀取的近期頻道訊息則數上限（Discord 單次讀取上限為 100）。
 * Discord 即時讀取與本機 Debug 工具的歸檔起始歷史共用同一個計算。
 */
export function resolveHistoryFetchLimit(historyMaxMessages?: number): number {
  return Math.min(100, Math.max(1, historyMaxMessages ?? DEFAULT_HISTORY_FETCH_LIMIT));
}

/**
 * 快取版面（逐字稿追加）下每次讀取的頻道訊息則數：固定讀到 Discord 單次上限，
 * 好讓「上次之後新出現的訊息」盡量都抓得到、能接在逐字稿後面；整批重建時仍只帶入最新 historyMaxMessages 則。
 */
export const PROMPT_CACHE_FETCH_LIMIT = 100;

export function guildMemoryScope(guildId: string): string {
  return `guild:${guildId}`;
}

/** 個人記憶在逐字稿簿記中的成員鍵（同一位成員在同一個記憶範圍內固定）。 */
export function memoryTranscriptKey(scope: string, ownerId: string): string {
  return `${scope}:${ownerId}`;
}

/**
 * 組裝所需的資料來源：以既有 store 的方法子集定義，正式 store 可直接傳入；
 * 唯讀工具則提供只做 SELECT 的實作。
 */
export interface ReplyContextSources {
  workingMemory?: WorkingMemory;
  memoryStore?: Pick<MemoryStore, "list" | "findPublicByMemberNames"> | null | undefined;
  archiveStore?: Pick<ChannelArchiveStore, "searchWithContext"> | null | undefined;
  diaryStore?: Pick<ChannelDiaryStore, "listRecent"> | null | undefined;
  guildPersonaStore?: Pick<GuildPersonaStore, "getPromptSection"> | null | undefined;
  livenessTracker?:
    | Pick<LivenessTracker, "buildPromptSection" | "buildStaticPromptSection" | "buildTurnStateSections">
    | null
    | undefined;
  liveness?:
    | Pick<LivenessConfig, "reactionsEnabled" | "followupEnabled" | "moodEnabled" | "diaryEnabled">
    | undefined;
  /**
   * 由 LLM 決定是否查詢頻道歷史與點名成員的公開記憶。
   * 第四個參數帶頻道、帶 ID 的近期訊息與觸發訊息 ID，供快取版面下的判斷逐字稿延續使用。
   */
  planRag?: PlanRagFn | undefined;
  /**
   * 是否採用利於端點對話快取的段落配置（預設 true）：穩定段落留在 extraSystemPrompt，
   * 每輪變動的段落（小日記、活動感知、目前狀態）改放 turnContext。false 時回到舊的單一 extraSystemPrompt。
   */
  promptCacheLayout?: boolean | undefined;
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
  /**
   * 帶訊息 ID 的近期頻道訊息、本次觸發訊息 ID 與抓取脈絡前讀到的逐字稿世代（同 ReplyContext 的同名欄位）；
   * 只轉交給 planRag，讓 RAG 查詢判斷能延續上一輪的請求。未提供時 RAG 判斷每輪都是獨立的單次請求。
   */
  historyEntries?: RagPlanMeta["entries"];
  triggerId?: string | undefined;
  transcriptEpoch?: number | undefined;
  /** 檢索頻道歷史時要排除的訊息 ID（已出現在近期對話、本次訊息與被引用訊息）。 */
  excludeIds?: ReadonlySet<string> | undefined;
  /**
   * 呼叫端專屬的附加段落（例如 Discord 成員活動感知，內容每輪可能不同）；於組裝當下才取值。
   * 快取友善配置下放進 turnContext（小日記之後、目前狀態之前）；舊配置接在 system 的人設與互動節奏段落之後。
   */
  appendSections?: (() => readonly TurnContextSection[]) | undefined;
}

export interface TextReplyContext {
  personalFacts: MemoryFact[];
  /** 本輪 RAG 查詢規劃；未執行規劃時為 null。 */
  ragPlan: RagQueryPlan | null;
  archiveSnippets: ArchiveSnippet[];
  memberMemories: MemberPublicFacts[];
  recentDiaries: ChannelDiaryEntry[];
  guildPersonaSection: string | undefined;
  /** 互動節奏段落：快取友善配置下只含固定的標籤規則；舊配置為含狀態行與日記的完整段落。 */
  livenessSection: string | undefined;
  /** 留在 system prompt 的穩定段落（伺服器人設 → 互動標籤規則）。 */
  extraSystemPrompt: string | undefined;
  /** 每輪變動、放進「本輪脈絡」訊息的段落（小日記 → 呼叫端附加段落 → 目前狀態）；舊配置下為空陣列。 */
  turnContext: TurnContextSection[];
  /** 可直接展開傳給 Replier.reply() 的選項（只含本函式負責的欄位）。 */
  replyOptions: Pick<
    ReplyContext,
    "historyOverride" | "formatMemory" | "formatArchive" | "extraSystemPrompt" | "turnContext" | "memoryKey" | "isolateMemory" | "moodOwner"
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

  if (sources.workingMemory && guildId) {
    try {
      const profile = await sources.workingMemory.view({ guildId, userId: authorId }, channelId);
      personalFacts = workingFacts(personalFacts, profile);
      if (isMemoryChannel && sources.workingMemory.relations) {
        for (const fact of sources.workingMemory.relations({guildId,userId:authorId},channelId)) {
          personalFacts.push({key:fact.key,value:fact.summary,source:fact.source});
        }
      }
    } catch {
      console.warn("[memory] 無法讀取個人檔案，略過本輪 Working Memory");
    }
  }

  let ragPlan: RagQueryPlan | null = null;
  let archiveSnippets: ArchiveSnippet[] = [];
  let memberMemories: MemberPublicFacts[] = [];
  const canSearchArchive = isMemoryChannel && Boolean(sources.archiveStore);
  if (sources.planRag && (canSearchArchive || sources.memoryStore)) {
    const plan = await sources.planRag(input.speaker, input.baseText, historyOverride ?? [], {
      channelId,
      ...(input.historyEntries !== undefined ? { entries: input.historyEntries } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      ...(input.transcriptEpoch !== undefined ? { epoch: input.transcriptEpoch } : {}),
    });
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
  const cacheLayout = sources.promptCacheLayout ?? true;
  const livenessOpts = {
    allowReact: livenessCfg?.reactionsEnabled ?? false,
    allowFollowup: livenessCfg?.followupEnabled ?? false,
    allowMood: livenessCfg?.moodEnabled ?? true,
  };
  const appended = (input.appendSections?.() ?? []).filter((section) => Boolean(section.text));
  let livenessSection: string | undefined;
  let extraSystemPrompt: string | undefined;
  let turnContext: TurnContextSection[] = [];
  if (cacheLayout) {
    // system 只留跨輪不變的段落：伺服器人設 → 互動標籤規則。
    livenessSection = sources.livenessTracker?.buildStaticPromptSection(livenessOpts);
    extraSystemPrompt = [guildPersonaSection, livenessSection].filter(Boolean).join("\n\n") || undefined;
    // 每輪變動的段落進「本輪脈絡」：小日記 → 呼叫端附加段落（成員活動感知）→ 目前狀態。
    const state = sources.livenessTracker?.buildTurnStateSections(channelId, { recentDiaries, moodOwner: authorId });
    // 狀態行每輪都送；小日記與附加段落在延續輪只有文字變了才重送。
    turnContext = [
      { key: "近期深海日記", text: state?.diary },
      ...appended,
      { key: "目前狀態", text: state?.status, always: true },
    ].filter((section) => Boolean(section.text));
  } else {
    livenessSection = sources.livenessTracker
      ? sources.livenessTracker.buildPromptSection(channelId, { ...livenessOpts, recentDiaries, moodOwner: authorId })
      : undefined;
    // 舊順序固定：伺服器人設 → 互動節奏 → 呼叫端附加段落。
    extraSystemPrompt =
      [guildPersonaSection, livenessSection, ...appended.map((section) => section.text)]
        .filter(Boolean)
        .join("\n\n") || undefined;
  }

  return {
    personalFacts,
    ragPlan,
    archiveSnippets,
    memberMemories,
    recentDiaries,
    guildPersonaSection,
    livenessSection,
    extraSystemPrompt,
    turnContext,
    replyOptions: {
      moodOwner: authorId,
      ...(sources.workingMemory ? { isolateMemory: true } : {}),
      ...(historyOverride !== undefined ? { historyOverride } : {}),
      ...(personalFacts.length > 0
        ? { formatMemory: (maxTokens) => formatPersonalMemoryReference(personalFacts, maxTokens) }
        : {}),
      ...(archiveSnippets.length > 0 || memberMemories.length > 0
        ? { formatArchive: (maxTokens) => formatRagReference(archiveSnippets, memberMemories, maxTokens) }
        : {}),
      ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
      ...(turnContext.length > 0 ? { turnContext } : {}),
      ...(cacheLayout && guildId ? { memoryKey: memoryTranscriptKey(guildMemoryScope(guildId), authorId) } : {}),
    },
  };
}
