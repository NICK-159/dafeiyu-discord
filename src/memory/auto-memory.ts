import type { ChannelArchiveStore } from "./archive.js";
import type { ChatCompleter, ChatMessage } from "../core/llm.js";
import { MemoryError } from "./memory-errors.js";
import {
  DEFAULT_MAX_FACT_KEY_CHARS,
  DEFAULT_MAX_FACT_VALUE_CHARS,
  type MemoryFact,
  type MemorySource,
  type MemoryStore,
} from "./memory.js";
import { utf8ByteLength } from "../core/text.js";

export interface ExtractedFact {
  key: string;
  value: string;
}

export interface ArchiveExtractionProgress {
  /** 本頻道（不含機器人）累計已完成整理的訊息數（含重啟前已完成部分）。 */
  doneMessages: number;
  /** 本頻道（不含機器人）總訊息數。 */
  totalMessages: number;
  /** 總完成百分比（0～100，取小數點後一位）。 */
  percent: number;
  /** 本輪已完成全部批次的成員數。 */
  completedAuthors: number;
  /** 本輪待處理的成員總數。 */
  totalAuthors: number;
  /** 本輪累計新增／更新的記憶項數。 */
  savedFacts: number;
}

const MAX_FACTS_PER_TURN = 3;
const MAX_FACTS_PER_BATCH = 6;
const MAX_BATCH_BYTES = 1800;
const BATCH_MESSAGE_LIMIT = 25;
const MAX_MESSAGE_CHARS = 160;
const BUSY_RETRY_DELAY_MS = 800;
const MAX_EXISTING_FACTS_FOR_EXTRACTION = 30;
const MAX_EXISTING_JSON_CHARS = 1200;

export interface BatchExtractionBudget {
  maxMessages: number;
  maxBatchBytes: number;
  maxMessageChars: number;
  maxExistingChars: number;
  maxFactsPerBatch: number;
}

/**
 * 依模型上下文大小動態計算歷史批次抽取的打包量：
 * 4096 維持保守小批，16384 以上放大單批則數與位元組上限，大幅減少模型呼叫次數。
 */
export function computeBatchExtractionBudget(
  contextTokens: number = 4096,
  maxValueChars: number = DEFAULT_MAX_FACT_VALUE_CHARS,
): BatchExtractionBudget {
  const safeContext = Math.max(4096, Math.floor(contextTokens));
  const scale = Math.max(1, Math.min(4, Math.floor(safeContext / 4096)));
  if (scale === 1) {
    return {
      maxMessages: BATCH_MESSAGE_LIMIT,
      maxBatchBytes: MAX_BATCH_BYTES,
      maxMessageChars: MAX_MESSAGE_CHARS,
      maxExistingChars: MAX_EXISTING_JSON_CHARS,
      maxFactsPerBatch: MAX_FACTS_PER_BATCH,
    };
  }
  const maxMessages = scale === 2 ? 50 : scale === 3 ? 65 : 80;
  const maxBatchBytes = scale === 2 ? 3600 : scale === 3 ? 5000 : 6400;
  const maxMessageChars = scale === 2 ? 240 : 300;
  const maxFactsPerBatch = scale === 2 ? 8 : scale === 3 ? 9 : 10;
  const maxExistingChars = Math.min(4800, Math.max(2000, maxValueChars * 8));
  return {
    maxMessages,
    maxBatchBytes,
    maxMessageChars,
    maxExistingChars,
    maxFactsPerBatch,
  };
}

function buildBatchExtractionSystemPrompt(
  maxKeyChars: number = DEFAULT_MAX_FACT_KEY_CHARS,
  maxValueChars: number = DEFAULT_MAX_FACT_VALUE_CHARS,
  maxFactsPerBatch: number = MAX_FACTS_PER_BATCH,
): string {
  return [
    "你是記憶整理器。從以下同一位成員的多則歷史發言中，整理出關於該成員值得長期記住的重點：稱呼、外號、興趣、偏好、生活習慣、常提話題或有趣的群組梗。",
    "規則：",
    "1. 沒有明確值得記的內容時，直接回覆 []。",
    "2. 絕不保存密碼、Token、API 金鑰、帳號密碼、電話、地址、身分證或金融資訊。",
    `3. 最多回傳 ${maxFactsPerBatch} 項，只輸出純 JSON 陣列，格式：[{"key":"簡短名稱","value":"精簡內容"}]。`,
    `4. key 限繁體中文、英數字、底線或連字號（2到${maxKeyChars}字），value 用繁體中文撰寫（不超過${maxValueChars}字）。`,
    "5. 若與既有記憶主題相同但有更新，請沿用相同 key 更新 value；無變化不要重複回傳。",
  ].join("\n");
}

function buildExtractionSystemPrompt(
  maxKeyChars: number = DEFAULT_MAX_FACT_KEY_CHARS,
  maxValueChars: number = DEFAULT_MAX_FACT_VALUE_CHARS,
): string {
  return [
    "你是記憶整理器。從以下單輪對話中，只抽取「發話者」值得記住的個人資訊、稱呼、偏好、近況、經歷或有趣群組梗。",
    "規則：",
    "1. 若這輪只是打招呼、閒聊客套或沒有值得記的重點，直接回覆 []。",
    "2. 絕不保存密碼、Token、API 金鑰、帳號密碼、電話、地址、身分證或金融資訊。",
    `3. 最多回傳 ${MAX_FACTS_PER_TURN} 項，只輸出純 JSON 陣列，格式：[{"key":"簡短名稱","value":"精簡內容"}]。`,
    `4. key 限繁體中文、英數字、底線或連字號（2到${maxKeyChars}字），value 用繁體中文撰寫（不超過${maxValueChars}字）。`,
    "5. 若與既有記憶主題相同但內容更新，請沿用原本的 key；若資訊已存在且無變化，不要重複回傳。",
  ].join("\n");
}

const SENSITIVE_PATTERN =
  /(password|passwd|secret|api[_-]?key|bearer\s+\S+|sk-[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{16,}|[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27}|密碼|金鑰|身分證|信用卡|銀行帳號)/i;

function sanitizeKey(raw: string, maxKeyChars: number = DEFAULT_MAX_FACT_KEY_CHARS): string {
  const cleaned = raw.trim().replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, maxKeyChars).join("");
}

function sanitizeValue(raw: string, maxValueChars: number = DEFAULT_MAX_FACT_VALUE_CHARS): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, maxValueChars).join("");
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
  limits?: { maxKeyChars?: number; maxValueChars?: number },
): ExtractedFact[] {
  const items = extractJsonArray(raw);
  if (!items) return [];

  const results: ExtractedFact[] = [];
  const seenKeys = new Set<string>();
  const maxKeyChars = limits?.maxKeyChars ?? DEFAULT_MAX_FACT_KEY_CHARS;
  const maxValueChars = limits?.maxValueChars ?? DEFAULT_MAX_FACT_VALUE_CHARS;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as { key?: unknown; value?: unknown };
    if (typeof record.key !== "string" || typeof record.value !== "string") continue;

    const rawKey = formatText ? formatText(record.key) : record.key;
    const rawValue = formatText ? formatText(record.value) : record.value;
    if (SENSITIVE_PATTERN.test(rawKey) || SENSITIVE_PATTERN.test(rawValue)) continue;

    const key = sanitizeKey(rawKey, maxKeyChars);
    const value = sanitizeValue(rawValue, maxValueChars);
    if (!key || !value || seenKeys.has(key)) continue;

    seenKeys.add(key);
    results.push({ key, value });
    if (results.length >= maxFacts) break;
  }
  return results;
}

function formatExistingFactsForPrompt(
  existingFacts: readonly MemoryFact[],
  maxExistingChars: number = MAX_EXISTING_JSON_CHARS,
): string {
  if (existingFacts.length === 0) return "[]";
  const selected: MemoryFact[] = [];
  let chars = 2;
  for (const fact of existingFacts.slice(0, MAX_EXISTING_FACTS_FOR_EXTRACTION)) {
    const serialized = JSON.stringify({ key: fact.key, value: fact.value });
    if (selected.length > 0 && chars + serialized.length + 1 > maxExistingChars) break;
    selected.push({ key: fact.key, value: fact.value });
    chars += serialized.length + 1;
  }
  return JSON.stringify(selected);
}

export function buildExtractionMessages(
  speaker: string,
  userText: string,
  assistantReply: string,
  existingFacts: readonly MemoryFact[],
  limits?: { maxKeyChars?: number; maxValueChars?: number },
  maxExistingChars?: number,
): ChatMessage[] {
  const existingJson = formatExistingFactsForPrompt(existingFacts, maxExistingChars);
  const userContent = [
    `發話者：${speaker}`,
    `既有記憶：${existingJson}`,
    `發話者說：${userText.slice(0, 400)}`,
    `大肥魚回覆：${assistantReply.slice(0, 300)}`,
  ].join("\n");
  return [
    {
      role: "system",
      content: buildExtractionSystemPrompt(limits?.maxKeyChars, limits?.maxValueChars),
    },
    { role: "user", content: userContent },
  ];
}

export function buildBatchExtractionMessages(
  speaker: string,
  utterances: readonly string[],
  existingFacts: readonly MemoryFact[],
  limits?: { maxKeyChars?: number; maxValueChars?: number },
  options?: { maxFactsPerBatch?: number; maxExistingChars?: number },
): ChatMessage[] {
  const existingJson = formatExistingFactsForPrompt(existingFacts, options?.maxExistingChars);
  const lines = utterances.map((line) => `- ${line}`).join("\n");
  const userContent = [
    `成員：${speaker}`,
    `既有記憶：${existingJson}`,
    "歷史發言：",
    lines,
  ].join("\n");
  return [
    {
      role: "system",
      content: buildBatchExtractionSystemPrompt(
        limits?.maxKeyChars,
        limits?.maxValueChars,
        options?.maxFactsPerBatch,
      ),
    },
    { role: "user", content: userContent },
  ];
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface AutoMemoryOptions {
  /** 將背景模型請求排入共用佇列；若回傳 undefined 表示目前忙碌而跳過。 */
  runWhenIdle: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  /** 併行模式（concurrency > 1）用來確認前景對話是否閒置；忙碌時背景禮讓等待。 */
  isIdle?: () => boolean;
  /** 歷史整理時同時處理的成員數（1～8，預設 1；同一位成員內部仍嚴格按時間順序處理）。 */
  concurrency?: number;
  /** 模型上下文 token 數，用於放大單批打包上限（預設 4096）。 */
  contextTokens?: number;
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
        const limits = this.store.getLimits();
        const budget = computeBatchExtractionBudget(this.options.contextTokens, limits.maxValueChars);
        const messages = buildExtractionMessages(
          speaker,
          userText,
          assistantReply,
          existing,
          limits,
          budget.maxExistingChars,
        );
        const raw = await this.completer.complete(messages);
        if (this.stopped) return [];

        const extracted = parseExtractedFacts(
          raw,
          this.options.formatText,
          MAX_FACTS_PER_TURN,
          limits,
        );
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
   * 同一位成員內部嚴格按時間順序處理；設定 concurrency > 1 時可併行整理多位不同成員，
   * 並在前景有對話或語音時禮讓等待。每批記錄進度，重啟後自動接續不重跑。
   */
  async extractFromArchive(
    archiveStore: ChannelArchiveStore,
    channelId: string,
    scope: string,
    botId: string,
    retryDelayMs: number = BUSY_RETRY_DELAY_MS,
    onProgress?: (progress: ArchiveExtractionProgress) => void,
  ): Promise<{ processedMessages: number; savedFacts: number; processedAuthors: number }> {
    if (this.stopped) return { processedMessages: 0, savedFacts: 0, processedAuthors: 0 };
    const authors = archiveStore.listAuthorsPendingExtraction(channelId, botId);
    if (authors.length === 0) {
      return { processedMessages: 0, savedFacts: 0, processedAuthors: 0 };
    }

    const initialStats = archiveStore.getExtractionStats(channelId, botId);
    const totalMessages = initialStats.totalMessages;
    const initialDoneMessages = initialStats.processedMessages;

    const limits = this.store.getLimits();
    const budget = computeBatchExtractionBudget(this.options.contextTokens, limits.maxValueChars);
    const concurrency = Math.max(1, Math.min(8, Math.floor(this.options.concurrency ?? 1)));
    const useConcurrentMode = concurrency > 1 && Boolean(this.options.isIdle);

    let processedMessages = 0;
    let savedFacts = 0;
    let completedAuthors = 0;

    const emitProgress = (): void => {
      if (!onProgress) return;
      const doneMessages = Math.min(totalMessages, initialDoneMessages + processedMessages);
      const percent =
        totalMessages > 0 ? Math.min(100, Math.round((doneMessages / totalMessages) * 1000) / 10) : 100;
      onProgress({
        doneMessages,
        totalMessages,
        percent,
        completedAuthors,
        totalAuthors: authors.length,
        savedFacts,
      });
    };

    const processAuthor = async (authorId: string, speaker: string): Promise<void> => {
      while (!this.stopped) {
        const pending = archiveStore.getUnextractedMessages(channelId, authorId, budget.maxMessages);
        if (pending.length === 0) {
          completedAuthors += 1;
          emitProgress();
          break;
        }

        // 依上下文預算打包本批發言，避免超出模型視窗。
        const batch: typeof pending = [];
        let bytes = 0;
        for (const msg of pending) {
          const line = msg.content.replace(/\s+/g, " ").trim().slice(0, budget.maxMessageChars);
          const cost = utf8ByteLength(line) + 4;
          if (batch.length > 0 && bytes + cost > budget.maxBatchBytes) break;
          batch.push(msg);
          bytes += cost;
        }
        const lastSeq = batch[batch.length - 1]!.seq;
        const utterances = batch
          .map((m) => m.content.replace(/\s+/g, " ").trim().slice(0, budget.maxMessageChars))
          .filter((s) => s.length >= 2);

        if (utterances.length === 0) {
          archiveStore.setExtractSeq(channelId, authorId, lastSeq);
          processedMessages += batch.length;
          continue;
        }

        const runBatch = async (): Promise<ExtractedFact[]> => {
          if (this.stopped) return [];
          const existing = this.store.list(scope, authorId);
          const currentLimits = this.store.getLimits();
          const messages = buildBatchExtractionMessages(speaker, utterances, existing, currentLimits, {
            maxFactsPerBatch: budget.maxFactsPerBatch,
            maxExistingChars: budget.maxExistingChars,
          });
          const raw = await this.completer.complete(messages);
          if (this.stopped) return [];
          const extracted = parseExtractedFacts(
            raw,
            this.options.formatText,
            budget.maxFactsPerBatch,
            currentLimits,
          );
          return this.saveFacts(scope, authorId, speaker, "channel", existing, extracted);
        };

        let completed: ExtractedFact[] | undefined;
        while (!this.stopped) {
          try {
            if (useConcurrentMode) {
              if (!this.options.isIdle!()) {
                await delay(retryDelayMs);
                continue;
              }
              completed = await runBatch();
            } else {
              completed = await this.options.runWhenIdle(runBatch);
            }
          } catch (error) {
            if (!this.stopped) {
              console.warn(
                "[memory] 歷史記憶分批抽取略過：",
                error instanceof Error ? error.message : error,
              );
            }
            // 單批失敗時中止這位成員本輪整理，保留進度待下次重試，不影響其他成員。
            return;
          }
          if (completed !== undefined) break;
          await delay(retryDelayMs);
        }

        if (this.stopped || completed === undefined) break;
        archiveStore.setExtractSeq(channelId, authorId, lastSeq);
        processedMessages += batch.length;
        savedFacts += completed.length;
        emitProgress();
      }
    };

    const workerCount = Math.min(useConcurrentMode ? concurrency : 1, authors.length);
    let nextIdx = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (!this.stopped) {
        const idx = nextIdx;
        if (idx >= authors.length) break;
        nextIdx += 1;
        const author = authors[idx]!;
        await processAuthor(author.authorId, author.speaker);
      }
    });
    await Promise.all(workers);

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
