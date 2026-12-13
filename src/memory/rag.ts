import { groupHistory, type HistoryEntry, TRANSCRIPT_BUDGET_RATIO, TRANSCRIPT_IDLE_TTL_MS } from "../core/chat.js";
import type { ChatCompleter, ChatMessage } from "../core/llm.js";
import { estimateMessageTokens } from "../core/text.js";

export interface RagQueryPlan {
  queries: string[];
  members: string[];
}

const MAX_QUERIES = 3;
const MAX_MEMBERS = 2;

const RAG_PLANNER_PROMPT = [
  "你是檢索判斷器。根據最近對話與最新提問，判斷是否需要查詢「頻道早期歷史紀錄」或「其他成員的公開頻道記憶」。",
  "規則：",
  "1. 一般打招呼、閒聊、吐槽當下話題，或近期對話裡已經有答案時，不需要查，直接回覆 {\"queries\":[],\"members\":[]}。",
  "2. 只有當對方問到過去聊過的事、特定舊事件／專有名詞，或點名問到其他成員時，才產生關鍵詞。",
  "3. 只輸出純 JSON，格式：{\"queries\":[\"詞1\",\"詞2\"],\"members\":[\"成員名\"]}；queries 最多 3 個「單一短詞」（不要把多個詞用空白拼成句子，例如用 [\"RTM\",\"卡頓\"] 而非 [\"Minecraft RTM 卡頓\"]），members 最多 2 個被點名的成員稱呼（不含提問者本人與大肥魚）。",
].join("\n");

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cleanList(value: unknown, max: number, minLen: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const cleaned = item.replace(/[\r\n\t]+/g, " ").trim().slice(0, 32);
    if (cleaned.length < minLen || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= max) break;
  }
  return out;
}

/** 解析 LLM 回傳的 RAG 查詢計畫；格式無效時安全回傳空清單。 */
export function parseRagPlan(raw: string): RagQueryPlan {
  const obj = extractJsonObject(raw);
  if (!obj) return { queries: [], members: [] };
  return {
    queries: cleanList(obj.queries, MAX_QUERIES, 2),
    members: cleanList(obj.members, MAX_MEMBERS, 1),
  };
}

const RECENT_CONTEXT_LINES = 3;
const LINE_MAX_CHARS = 120;
const QUESTION_MAX_CHARS = 300;

function formatPlannerLine(message: { role: string; content: string }): string {
  return `${message.role === "assistant" ? "大肥魚" : "對話"}：${message.content.slice(0, LINE_MAX_CHARS)}`;
}

function formatPlannerQuestion(speaker: string, userText: string): string[] {
  return [`提問者：${speaker}`, `最新提問：${userText.slice(0, QUESTION_MAX_CHARS)}`];
}

/** 單次（整批重建）檢索判斷請求的 messages：固定 system＋一則 user（最近 3 句脈絡、提問者、最新提問）。 */
export function buildRagPlannerMessages(
  speaker: string,
  userText: string,
  recentHistory: readonly ChatMessage[] = [],
): ChatMessage[] {
  const recentLines = recentHistory.slice(-RECENT_CONTEXT_LINES).map(formatPlannerLine).join("\n");
  const userContent = [recentLines ? `最近幾句脈絡：\n${recentLines}` : "", ...formatPlannerQuestion(speaker, userText)]
    .filter(Boolean)
    .join("\n");
  return [
    { role: "system", content: RAG_PLANNER_PROMPT },
    { role: "user", content: userContent },
  ];
}

/** 請 LLM 判斷本次提問是否需要查頻道歷史或提及成員；失敗時安靜降級為不查詢。 */
export async function planRagLookup(
  completer: ChatCompleter,
  speaker: string,
  userText: string,
  recentHistory: readonly ChatMessage[] = [],
  runInQueue?: <T>(task: () => Promise<T>) => Promise<T>,
): Promise<RagQueryPlan> {
  if (userText.trim().length < 2) return { queries: [], members: [] };
  const messages = buildRagPlannerMessages(speaker, userText, recentHistory);

  try {
    const raw = await (runInQueue ? runInQueue(() => completer.complete(messages)) : completer.complete(messages));
    return parseRagPlan(raw);
  } catch (error) {
    console.warn("[rag] LLM 檢索判斷略過：", error instanceof Error ? error.message : error);
    return { queries: [], members: [] };
  }
}

/** 呼叫端隨檢索判斷一併提供的頻道資訊；有 channelId、entries 與 triggerId 時才可能延續上一輪的判斷逐字稿。 */
export interface RagPlanMeta {
  channelId: string;
  /** 由舊到新的 Discord 原始訊息，不含觸發訊息。recentHistory 是尾段依 Discord 規則合併後的文字。 */
  entries?: readonly HistoryEntry[] | undefined;
  /** 本次觸發訊息的 ID。 */
  triggerId?: string | undefined;
  /** 呼叫端在抓取脈絡前讀到的逐字稿世代；與目前世代不同時本輪不延續也不提交。 */
  epoch?: number | undefined;
}

// 近期視窗可能從一段連發的中間開始。由最短候選尾段向前找，核對整段後才採用所有原始 ID。
function matchRecentTail(entries: readonly HistoryEntry[], history: readonly ChatMessage[]) {
  const recent = history.slice(-RECENT_CONTEXT_LINES);
  if (!recent.length) return [];
  for (let start = entries.length - recent.length; start >= 0; start--) {
    const candidate = entries.slice(start);
    const grouped = groupHistory(candidate);
    if (grouped.length > recent.length) break;
    if (grouped.length === recent.length && grouped.every((m, i) =>
      m.role === recent[i]!.role && m.content === recent[i]!.content)) return candidate;
  }
  return null;
}

export type PlanRagFn = (
  speaker: string,
  userText: string,
  recentHistory: readonly ChatMessage[],
  meta?: RagPlanMeta,
) => Promise<RagQueryPlan>;

/** 檢索判斷請求的組裝方式（不含 prompt 內容）。 */
export interface RagPlannerLayoutInfo {
  channelId?: string;
  mode: "continue" | "rebuild";
  /** 整批重建的原因。 */
  reason?: string;
  /** 本輪送出後逐字稿內的判斷輪數（重建為 1）。 */
  turns: number;
}

export interface RagPlannerOptions {
  completer: ChatCompleter;
  /** false（PROMPT_CACHE_LAYOUT=false）時每輪都是獨立的單次請求，與 planRagLookup 完全相同。 */
  enabled: boolean;
  runInQueue?: <T>(task: () => Promise<T>) => Promise<T>;
  /** 目前的逐字稿世代（/reset、記憶或人設指令後加一）；改變後既有的判斷逐字稿一律作廢。 */
  getEpoch?: () => number;
  now?: () => number;
  maxChannels?: number;
  /** 一份逐字稿最多累積幾輪判斷，達到後整批重建。 */
  maxTurns?: number;
  /** 延續後的估計 token 上限（本地保守估計），超過就整批重建。 */
  maxTokens?: number;
  /** 單輪最多追加幾行新對話，超過就整批重建。 */
  maxNewLines?: number;
  onLayout?: (info: RagPlannerLayoutInfo) => void;
}

export interface RagPlanner {
  plan: PlanRagFn;
}

/** 判斷逐字稿的估計 token 上限預設值，也是 ragPlannerTokenLimit 的封頂值。 */
export const RAG_PLANNER_MAX_TOKENS = 2000;
/** 模型輸出超過這個長度就不回灌進逐字稿（正常輸出是一小段 JSON）。 */
export const RAG_PLANNER_MAX_RAW_CHARS = 300;
const RAG_PLANNER_SAFETY_TOKENS = 128;

/** 依端點的 context 與輸出額度算出判斷逐字稿的估計 token 上限。 */
export function ragPlannerTokenLimit(contextTokens: number, maxOutputTokens: number): number {
  return Math.max(
    0,
    Math.min(
      RAG_PLANNER_MAX_TOKENS,
      Math.floor(TRANSCRIPT_BUDGET_RATIO * (contextTokens - maxOutputTokens - RAG_PLANNER_SAFETY_TOKENS)),
    ),
  );
}

interface RagTranscript {
  /** 上一輪實際送出的 messages；不得原地修改（下一輪以它為開頭另建新陣列）。 */
  messages: readonly ChatMessage[];
  /** 上一輪模型的原始輸出，下一輪原樣接成 assistant 訊息。 */
  pendingRaw: string;
  /** 已處理過的訊息 ID（歷次 entries 與觸發訊息）：之後不再成為新行。 */
  seenIds: Set<string>;
  /** 內容確實出現在逐字稿裡的訊息 ID（seenIds 的子集）：用來檢查最近 3 句是否都看得到。 */
  shownIds: Set<string>;
  turns: number;
  /** messages 的估計 token（不含 pendingRaw）。 */
  tokens: number;
  epoch: number;
  lastUsedAt: number;
}

function estimateMessages(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message.content);
  return total;
}

/**
 * 每頻道一份「檢索判斷逐字稿」的規劃器：端點只在上一輪送出的整份 messages 仍是新 prompt 的開頭時重用快取，
 * 所以延續輪沿用上一輪的 messages，只往後追加上一輪模型輸出與新增的對話行、本次提問。
 * 純記憶體、不存檔；任何不確定的情況都退回與 planRagLookup 相同的單次請求（整批重建）。
 */
export function createRagPlanner(options: RagPlannerOptions): RagPlanner {
  const { completer, enabled, runInQueue, getEpoch, onLayout } = options;
  const now = options.now ?? Date.now;
  const maxChannels = Math.max(1, options.maxChannels ?? 32);
  const maxTurns = options.maxTurns ?? 12;
  const maxTokens = options.maxTokens ?? RAG_PLANNER_MAX_TOKENS;
  const maxNewLines = options.maxNewLines ?? 8;
  const states = new Map<string, RagTranscript>();

  // 呼叫端沒給佇列時自行序列化，避免同頻道兩輪並行各自從同一份逐字稿分叉。
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task);
    tail = result.catch(() => undefined);
    return result;
  };
  const run = runInQueue ?? serial;

  const runTurn = async (
    speaker: string,
    userText: string,
    recentHistory: readonly ChatMessage[],
    meta: RagPlanMeta | undefined,
  ): Promise<RagQueryPlan> => {
    const startedAt = now();
    const epoch = getEpoch?.() ?? 0;
    const channelId = meta?.channelId;
    const entries = meta?.entries;
    const triggerId = meta?.triggerId;
    const trackable = channelId !== undefined && entries !== undefined && triggerId !== undefined;
    const state = trackable ? states.get(channelId) : undefined;

    const tailEntries = trackable ? matchRecentTail(entries, recentHistory) : null;

    let messages: ChatMessage[] | undefined;
    let reason: string | undefined;
    let commit = trackable;
    let newEntries: readonly HistoryEntry[] = [];
    let tokens = 0;
    if (!trackable) {
      reason = "呼叫端未提供訊息 ID";
    } else if (meta?.epoch !== undefined && meta.epoch !== epoch) {
      // 呼叫端手上的脈絡可能是 /reset 之前抓的：照樣送出單次請求，但不寫進逐字稿。
      reason = "取得脈絡後逐字稿已失效";
      commit = false;
    } else if (!state) {
      reason = "尚無逐字稿";
    } else if (state.epoch !== epoch) {
      reason = "逐字稿已失效（重設、記憶或人設變更）";
    } else if (startedAt - state.lastUsedAt > TRANSCRIPT_IDLE_TTL_MS) {
      reason = "閒置逾時";
    } else if (state.turns >= maxTurns) {
      reason = "判斷輪數達上限";
    } else if (!tailEntries) {
      reason = "近期對話對不上訊息 ID";
    } else {
      newEntries = entries.filter((entry) => !state.seenIds.has(entry.id));
      const newIds = new Set(newEntries.map((entry) => entry.id));
      if (tailEntries.some((entry) => !state.shownIds.has(entry.id) && !newIds.has(entry.id))) {
        // 刪訊或過濾讓更舊的訊息進到最近 3 句，而逐字稿裡沒有它：延續會比單次請求少看到東西。
        reason = "近期對話與逐字稿銜接不上";
      } else if (newEntries.length > maxNewLines) {
        reason = "新增對話過多";
      } else {
        const userContent = [
          newEntries.length > 0 ? `新增對話：\n${groupHistory(newEntries).map(formatPlannerLine).join("\n")}` : "",
          ...formatPlannerQuestion(speaker, userText),
        ]
          .filter(Boolean)
          .join("\n");
        const appended: ChatMessage[] = [
          { role: "assistant", content: state.pendingRaw },
          { role: "user", content: userContent },
        ];
        tokens = state.tokens + estimateMessages(appended);
        if (tokens > maxTokens) reason = "估計 token 超過門檻";
        else messages = [...state.messages, ...appended];
      }
    }

    const continued = messages !== undefined && state !== undefined;
    if (!messages) {
      messages = buildRagPlannerMessages(speaker, userText, recentHistory);
      tokens = estimateMessages(messages);
    }
    const turns = continued ? state.turns + 1 : 1;
    onLayout?.({
      ...(channelId !== undefined ? { channelId } : {}),
      mode: continued ? "continue" : "rebuild",
      ...(reason !== undefined ? { reason } : {}),
      turns,
    });

    let raw: string;
    try {
      raw = await completer.complete(messages);
    } catch (error) {
      // 端點那邊的狀態不明：丟掉逐字稿，下一輪整批重建。
      if (commit && channelId !== undefined) states.delete(channelId);
      throw error;
    }
    const plan = parseRagPlan(raw);
    if (!commit || channelId === undefined || entries === undefined || triggerId === undefined) return plan;
    if (
      (getEpoch?.() ?? 0) !== epoch ||
      raw.length > RAG_PLANNER_MAX_RAW_CHARS ||
      extractJsonObject(raw) === null
    ) {
      // 請求期間被重設，或模型輸出不是預期的一小段 JSON：不回灌，下一輪整批重建。
      states.delete(channelId);
      return plan;
    }

    const seenIds = continued ? state.seenIds : new Set<string>();
    const shownIds = continued ? state.shownIds : new Set<string>();
    for (const entry of entries) seenIds.add(entry.id);
    seenIds.add(triggerId);
    for (const entry of continued ? newEntries : (tailEntries ?? [])) shownIds.add(entry.id);
    shownIds.add(triggerId);
    states.delete(channelId);
    states.set(channelId, { messages, pendingRaw: raw, seenIds, shownIds, turns, tokens, epoch, lastUsedAt: now() });
    while (states.size > maxChannels) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
    return plan;
  };

  return {
    async plan(speaker, userText, recentHistory = [], meta) {
      if (!enabled) return planRagLookup(completer, speaker, userText, recentHistory, runInQueue);
      if (userText.trim().length < 2) return { queries: [], members: [] };
      try {
        // 讀取狀態、決定延續或重建、送出與提交都在同一個佇列任務內，同頻道並行的兩輪不會分叉。
        return await run(() => runTurn(speaker, userText, recentHistory, meta));
      } catch (error) {
        console.warn("[rag] LLM 檢索判斷略過：", error instanceof Error ? error.message : error);
        return { queries: [], members: [] };
      }
    },
  };
}
