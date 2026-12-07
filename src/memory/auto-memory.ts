import type { ChannelArchiveStore } from "./archive.js";
import type { ChatCompleter, ChatMessage } from "../core/llm.js";
import { MemoryError } from "./memory-errors.js";
import type { MemoryFact, MemorySource, MemoryStore } from "./memory.js";
import { utf8ByteLength } from "../core/text.js";

export interface ExtractedFact {
  key: string;
  value: string;
}

const MAX_FACTS_PER_TURN = 2;
const MAX_FACTS_PER_BATCH = 4;
const MAX_BATCH_BYTES = 1600;
const BATCH_MESSAGE_LIMIT = 25;
const BUSY_RETRY_DELAY_MS = 800;

const BATCH_EXTRACTION_SYSTEM_PROMPT = [
  "你是記憶整理器。從以下同一位成員的多則歷史發言中，整理出關於該成員值得長期記住的重點：稱呼、外號、興趣、偏好、生活習慣、常提話題或有趣的群組梗。",
  "規則：",
  "1. 沒有明確值得記的內容時，直接回覆 []。",
  "2. 絕不保存密碼、Token、API 金鑰、帳號密碼、電話、地址、身分證或金融資訊。",
  "3. 最多回傳 4 項，只輸出純 JSON 陣列，格式：[{\"key\":\"簡短名稱\",\"value\":\"精簡內容\"}]。",
  "4. key 限繁體中文、英數字、底線或連字號（2到10字），value 用繁體中文簡述（不超過60字）。",
  "5. 若與既有記憶主題相同但有更新，請沿用相同 key 更新 value；無變化不要重複回傳。",
].join("\n");

const EXTRACTION_SYSTEM_PROMPT = [
  "你是記憶整理器。從以下單輪對話中，只抽取「發話者」值得記住的個人資訊、稱呼、偏好、近況、經歷或有趣群組梗。",
  "規則：",
  "1. 若這輪只是打招呼、閒聊客套或沒有值得記的重點，直接回覆 []。",
  "2. 絕不保存密碼、Token、API 金鑰、帳號密碼、電話、地址、身分證或金融資訊。",
  "3. 最多回傳 2 項，只輸出純 JSON 陣列，格式：[{\"key\":\"簡短名稱\",\"value\":\"精簡內容\"}]。",
  "4. key 限繁體中文、英數字、底線或連字號（2到10字），value 用繁體中文簡述（不超過60字）。",
  "5. 若與既有記憶主題相同但內容更新，請沿用原本的 key；若資訊已存在且無變化，不要重複回傳。",
].join("\n");

const SENSITIVE_PATTERN =
  /(password|passwd|secret|api[_-]?key|bearer\s+\S+|sk-[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{16,}|[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27}|密碼|金鑰|身分證|信用卡|銀行帳號)/i;

function sanitizeKey(raw: string): string {
  const cleaned = raw.trim().replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  let out = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > 40) break;
    bytes += size;
    out += ch;
  }
  return out;
}

function sanitizeValue(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  let out = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > 240) break;
    bytes += size;
    out += ch;
  }
  return out;
}

function extractJsonArray(raw: string): unknown[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("[");
  const end = candidate.lastIndexOf("]");
  if (start === -1 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 從模型輸出解析出合法且不含敏感資訊的記憶項目。 */
export function parseExtractedFacts(
  raw: string,
  formatText?: (text: string) => string,
  maxFacts: number = MAX_FACTS_PER_TURN,
): ExtractedFact[] {
  const items = extractJsonArray(raw);
  if (!items) return [];

  const results: ExtractedFact[] = [];
  const seenKeys = new Set<string>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as { key?: unknown; value?: unknown };
    if (typeof record.key !== "string" || typeof record.value !== "string") continue;

    const rawKey = formatText ? formatText(record.key) : record.key;
    const rawValue = formatText ? formatText(record.value) : record.value;
    if (SENSITIVE_PATTERN.test(rawKey) || SENSITIVE_PATTERN.test(rawValue)) continue;

    const key = sanitizeKey(rawKey);
    const value = sanitizeValue(rawValue);
    if (!key || !value || seenKeys.has(key)) continue;

    seenKeys.add(key);
    results.push({ key, value });
    if (results.length >= maxFacts) break;
  }
  return results;
}

export function buildExtractionMessages(
  speaker: string,
  userText: string,
  assistantReply: string,
  existingFacts: readonly MemoryFact[],
): ChatMessage[] {
  const existingJson = existingFacts.length > 0 ? JSON.stringify(existingFacts) : "[]";
  const userContent = [
    `發話者：${speaker}`,
    `既有記憶：${existingJson}`,
    `發話者說：${userText.slice(0, 400)}`,
    `大肥魚回覆：${assistantReply.slice(0, 300)}`,
  ].join("\n");
  return [
    { role: "system", content: EXTRACTION_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ];
}

export function buildBatchExtractionMessages(
  speaker: string,
  utterances: readonly string[],
  existingFacts: readonly MemoryFact[],
): ChatMessage[] {
  const existingJson = existingFacts.length > 0 ? JSON.stringify(existingFacts) : "[]";
  const lines = utterances.map((line) => `- ${line}`).join("\n");
  const userContent = [
    `成員：${speaker}`,
    `既有記憶：${existingJson}`,
    "歷史發言：",
    lines,
  ].join("\n");
  return [
    { role: "system", content: BATCH_EXTRACTION_SYSTEM_PROMPT },
    { role: "user", content: userContent },
  ];
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface AutoMemoryOptions {
  /** 將背景模型請求排入共用佇列；若回傳 undefined 表示目前忙碌而跳過。 */
  runWhenIdle: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  formatText?: (text: string) => string;
  onSaved?: (scope: string, owner: string, facts: ExtractedFact[]) => void;
}

/** 回覆完成後在背景自動抽取值得記住的資訊與群組梗，寫入 MemoryStore。 */
export class AutoMemoryExtractor {
  private stopped = false;

  constructor(
    private readonly completer: ChatCompleter,
    private readonly store: MemoryStore,
    private readonly options: AutoMemoryOptions,
  ) {}

  stop(): void {
    this.stopped = true;
  }

  /** 排程背景抽取（不阻塞回覆）；任何失敗皆安靜略過不影響對話。 */
  schedule(
    scope: string,
    owner: string,
    speaker: string,
    userText: string,
    assistantReply: string,
    source: MemorySource = "channel",
  ): Promise<ExtractedFact[]> {
    if (this.stopped || userText.trim().length < 2) return Promise.resolve([]);
    return this.options
      .runWhenIdle(async () => {
        if (this.stopped) return [];
        const existing = this.store.list(scope, owner);
        const messages = buildExtractionMessages(speaker, userText, assistantReply, existing);
        const raw = await this.completer.complete(messages);
        if (this.stopped) return [];

        const extracted = parseExtractedFacts(raw, this.options.formatText);
        if (extracted.length === 0) return [];

        return this.saveFacts(scope, owner, speaker, source, existing, extracted);
      })
      .then((res) => res ?? [])
      .catch((error: unknown) => {
        if (!this.stopped) {
          console.warn(
            "[memory] 背景自動抽取略過：",
            error instanceof Error ? error.message : error,
          );
        }
        return [];
      });
  }

  /**
   * 依成員分批掃描頻道歷史資料庫中尚未處理的發言，自動整理成個人記憶。
   * 僅在佇列閒置時執行、每批記錄進度，重啟後自動接續不重跑。
   */
  async extractFromArchive(
    archiveStore: ChannelArchiveStore,
    channelId: string,
    scope: string,
    botId: string,
    retryDelayMs: number = BUSY_RETRY_DELAY_MS,
  ): Promise<{ processedMessages: number; savedFacts: number; processedAuthors: number }> {
    if (this.stopped) return { processedMessages: 0, savedFacts: 0, processedAuthors: 0 };
    const authors = archiveStore.listAuthorsPendingExtraction(channelId, botId);
    let processedMessages = 0;
    let savedFacts = 0;

    for (const { authorId, speaker } of authors) {
      if (this.stopped) break;
      while (!this.stopped) {
        const pending = archiveStore.getUnextractedMessages(channelId, authorId, BATCH_MESSAGE_LIMIT);
        if (pending.length === 0) break;

        // 依位元組預算打包本批發言，避免超出 4096 上下文。
        const batch: typeof pending = [];
        let bytes = 0;
        for (const msg of pending) {
          const line = msg.content.replace(/\s+/g, " ").trim().slice(0, 160);
          const cost = utf8ByteLength(line) + 4;
          if (batch.length > 0 && bytes + cost > MAX_BATCH_BYTES) break;
          batch.push(msg);
          bytes += cost;
        }
        const lastSeq = batch[batch.length - 1]!.seq;
        const utterances = batch
          .map((m) => m.content.replace(/\s+/g, " ").trim().slice(0, 160))
          .filter((s) => s.length >= 2);

        if (utterances.length === 0) {
          archiveStore.setExtractSeq(channelId, authorId, lastSeq);
          processedMessages += batch.length;
          continue;
        }

        let completed: ExtractedFact[] | undefined;
        while (!this.stopped) {
          try {
            completed = await this.options.runWhenIdle(async () => {
              if (this.stopped) return [];
              const existing = this.store.list(scope, authorId);
              const messages = buildBatchExtractionMessages(speaker, utterances, existing);
              const raw = await this.completer.complete(messages);
              if (this.stopped) return [];
              const extracted = parseExtractedFacts(raw, this.options.formatText, MAX_FACTS_PER_BATCH);
              return this.saveFacts(scope, authorId, speaker, "channel", existing, extracted);
            });
          } catch (error) {
            if (!this.stopped) {
              console.warn(
                "[memory] 歷史記憶分批抽取略過：",
                error instanceof Error ? error.message : error,
              );
            }
            // 單批失敗時中止這個頻道本輪整理，保留進度待下次重試。
            return { processedMessages, savedFacts, processedAuthors: authors.length };
          }
          if (completed !== undefined) break;
          await delay(retryDelayMs);
        }

        if (this.stopped || completed === undefined) break;
        archiveStore.setExtractSeq(channelId, authorId, lastSeq);
        processedMessages += batch.length;
        savedFacts += completed.length;
      }
    }

    return { processedMessages, savedFacts, processedAuthors: authors.length };
  }

  private saveFacts(
    scope: string,
    owner: string,
    speaker: string,
    source: MemorySource,
    existing: readonly MemoryFact[],
    extracted: readonly ExtractedFact[],
  ): ExtractedFact[] {
    if (extracted.length === 0) return [];
    const existingMap = new Map(existing.map((f) => [f.key, f.value]));
    const saved: ExtractedFact[] = [];
    for (const fact of extracted) {
      if (this.stopped) break;
      if (existingMap.get(fact.key) === fact.value) continue;
      try {
        this.store.set(scope, owner, fact.key, fact.value, { source, ownerName: speaker });
        existingMap.set(fact.key, fact.value);
        saved.push(fact);
      } catch (error) {
        // 記憶筆數已滿或格式邊界時安靜略過，不覆蓋使用者既有資料。
        if (!(error instanceof MemoryError)) throw error;
      }
    }
    if (saved.length > 0) {
      this.options.onSaved?.(scope, owner, saved);
    }
    return saved;
  }
}
