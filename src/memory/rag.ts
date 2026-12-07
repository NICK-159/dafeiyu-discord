import type { ChatCompleter, ChatMessage } from "../core/llm.js";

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

/** 請 LLM 判斷本次提問是否需要查頻道歷史或提及成員；失敗時安靜降級為不查詢。 */
export async function planRagLookup(
  completer: ChatCompleter,
  speaker: string,
  userText: string,
  recentHistory: readonly ChatMessage[] = [],
  runInQueue?: <T>(task: () => Promise<T>) => Promise<T>,
): Promise<RagQueryPlan> {
  if (userText.trim().length < 2) return { queries: [], members: [] };
  const recentLines = recentHistory
    .slice(-3)
    .map((m) => `${m.role === "assistant" ? "大肥魚" : "對話"}：${m.content.slice(0, 120)}`)
    .join("\n");
  const userContent = [
    recentLines ? `最近幾句脈絡：\n${recentLines}` : "",
    `提問者：${speaker}`,
    `最新提問：${userText.slice(0, 300)}`,
  ]
    .filter(Boolean)
    .join("\n");

  const messages: ChatMessage[] = [
    { role: "system", content: RAG_PLANNER_PROMPT },
    { role: "user", content: userContent },
  ];

  try {
    const raw = await (runInQueue ? runInQueue(() => completer.complete(messages)) : completer.complete(messages));
    return parseRagPlan(raw);
  } catch (error) {
    console.warn("[rag] LLM 檢索判斷略過：", error instanceof Error ? error.message : error);
    return { queries: [], members: [] };
  }
}
