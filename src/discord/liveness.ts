import type { DatabaseSync } from "node:sqlite";
import type { ChatCompleter, ChatMessage } from "../core/llm.js";
import { toTraditionalTaiwan } from "../core/traditional.js";
import type { ImageInput } from "../core/vision.js";

const TAIPEI_TIMEZONE = "Asia/Taipei";
const DEFAULT_MOOD_DECAY_MS = 25 * 60 * 1000;
const DEFAULT_FOLLOWUP_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_NAME_TRIGGER_COOLDOWN_MS = 45 * 1000;
const DIARY_MIN_MESSAGES = 6;
const DIARY_UPDATE_INTERVAL_MS = 45 * 60 * 1000;
const DIARY_MAX_CHARS = 180;

export interface TaipeiScheduleInfo {
  /** YYYY-MM-DD（台北日期） */
  dateKey: string;
  /** 例如 2026/12/07（一）晚上 20:15 */
  displayTime: string;
  /** 時段標籤（清晨／早上／中午／下午／晚上／深夜） */
  period: string;
  /** 依時段挑出的目前日常狀態（供 Discord Presence 與系統提示同步） */
  activity: string;
}

const PERIOD_ACTIVITIES: Record<string, readonly string[]> = {
  清晨: ["剛從深海浮出水面、還在賴床", "邊打哈欠邊等腦袋開機"],
  早上: ["泡在深海裡慢慢開機中", "想著早餐白飯跟大家一起早起"],
  中午: ["聽大家討論午餐配什麼好料", "在深海裡吐泡泡午休"],
  下午: ["偷偷收集奇怪冷知識中", "晃著尾巴幫大家數下班倒數", "偷看可愛動物與迷因中"],
  晚上: ["戴著耳機聽 Lo-fi 發呆", "看大家打遊戲聊天中", "研究今晚宵夜配什麼好"],
  深夜: ["夜貓子模式全開、陪大家熬夜中", "半夜在深海裡聽輕音樂游著"],
};

const WEEKEND_PERIOD_ACTIVITIES: Partial<Record<string, readonly string[]>> = {
  下午: ["偷偷收集奇怪冷知識中", "晃著尾巴陪大家耍廢過週末", "偷看可愛動物與迷因中"],
};

const WEEKDAY_MAP: Record<string, string> = {
  Sun: "日",
  Mon: "一",
  Tue: "二",
  Wed: "三",
  Thu: "四",
  Fri: "五",
  Sat: "六",
};

function resolvePeriod(hour: number): string {
  if (hour >= 5 && hour < 8) return "清晨";
  if (hour >= 8 && hour < 11) return "早上";
  if (hour >= 11 && hour < 14) return "中午";
  if (hour >= 14 && hour < 18) return "下午";
  if (hour >= 18 && hour < 23) return "晚上";
  return "深夜";
}

/** 計算目前台灣時間、時段與對應的大肥魚日常狀態（每 30 分鐘自然輪換一次狀態語）。 */
export function getTaipeiSchedule(now: Date = new Date()): TaipeiScheduleInfo {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TAIPEI_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);

  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const year = get("year");
  const month = get("month");
  const day = get("day");
  const weekdayKey = get("weekday");
  const weekday = WEEKDAY_MAP[weekdayKey] ?? "";
  const isWeekend = weekdayKey === "Sat" || weekdayKey === "Sun";
  const hourNum = Number(get("hour")) % 24;
  const hour = String(hourNum).padStart(2, "0");
  const minute = get("minute");

  const period = resolvePeriod(hourNum);
  const pool =
    (isWeekend ? WEEKEND_PERIOD_ACTIVITIES[period] : undefined) ??
    PERIOD_ACTIVITIES[period] ??
    PERIOD_ACTIVITIES["晚上"]!;
  const halfHourBucket = Math.floor(now.getTime() / (30 * 60 * 1000));
  const activity = pool[Math.abs(halfHourBucket) % pool.length]!;

  return {
    dateKey: `${year}-${month}-${day}`,
    displayTime: `${year}/${month}/${day}${weekday ? `（${weekday}）` : ""} ${period} ${hour}:${minute}`,
    period,
    activity,
  };
}

/** 將距上次互動的時間差轉成自然口語描述。 */
export function formatElapsedGap(lastAtMs: number | undefined, nowMs: number = Date.now()): string {
  if (lastAtMs === undefined || lastAtMs <= 0 || nowMs <= lastAtMs) {
    return "今天剛開始聊";
  }
  const diffMs = nowMs - lastAtMs;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 2) return "剛才還在聊";
  if (mins < 25) return `約 ${mins} 分鐘前聊過`;
  if (mins < 120) return `隔了大約 ${mins} 分鐘`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `隔了約 ${hours} 小時`;
  const days = Math.floor(hours / 24);
  return `隔了 ${days} 天沒互動`;
}

export interface ParsedLivenessReply {
  /** 已剝除所有內聯控制標籤後的乾淨文字。 */
  text: string;
  /** 選填：單一 Unicode 表情或本輪允許的伺服器表情名稱。 */
  reactionEmoji: string | undefined;
  /** 選填：模型主動更新的心情詞。 */
  mood: string | undefined;
  /** 選填：偶發想在幾秒後偷補的一句短話。 */
  followup: string | undefined;
}

const REACT_TAG_RE = /\[react\s*[:：]\s*([^\]\r\n]*)\]/gi;
const MOOD_TAG_RE = /\[\s*moods?\s*[:：]\s*([^\]\r\n]{1,20})\]/gi;
const LEADING_MOOD_NOISE = /^\s*(?:\[\s*moo[dl]s?\s*\]\s*)+/i;
// 只略過串流首句前已完整的心情標記，補話及其他控制指令等完整回覆再處理。
export function stripLeadingMoodTags(text: string): string {
  return text.replace(MOOD_TAG_RE, "").replace(LEADING_MOOD_NOISE, "").trimStart();
}

const FOLLOWUP_TAG_RE = /\[followup\s*[:：]\s*([^\]\r\n]{1,120})\]/gi;
// 嚴格驗證單一標準 Unicode 表情符號（可含變體選擇符或 ZWJ 組合），拒絕任意字串注入
// Node 24 的 Unicode 字串屬性包含旗幟、膚色、按鍵、ZWJ 及區域旗標序列。
const SINGLE_EMOJI_RE = new RegExp("^\\p{RGI_Emoji}$", "v");

export function isValidReactionEmoji(raw: string): boolean {
  const trimmed = raw.trim();
  return SINGLE_EMOJI_RE.test(trimmed) || SINGLE_EMOJI_RE.test(trimmed + "\uFE0F");
}

/** 擷取並剝除回覆中的 `[react:...]`、`[mood:...]`、`[followup:...]` 內聯標籤，絕不外露。 */
export function parseAndStripLivenessTags(raw: string, allowCustom?: (name: string) => boolean): ParsedLivenessReply {
  let reactionEmoji: string | undefined;
  let mood: string | undefined;
  let followup: string | undefined;

  // 偶發的角色外旁白不送到聊天室，也不讓旁白裡的標記改變心情。
  const dialogue = raw.replace(/^\s*\[ooc\][\s\S]*?\[\/ooc\]\s*/i, "");
  let stripped = dialogue.replace(REACT_TAG_RE, (_m, val: string) => {
    const candidate = val.trim();
    if (!reactionEmoji && isValidReactionEmoji(candidate)) reactionEmoji = candidate;
    else if (!reactionEmoji && allowCustom) {
      const name = candidate.replace(/^:([a-zA-Z0-9_]{2,32}):$/, "$1");
      if (/^[a-zA-Z0-9_]{2,32}$/.test(name) && allowCustom(name)) reactionEmoji = name;
    }
    return "";
  });

  stripped = stripped.replace(MOOD_TAG_RE, (_m, val: string) => {
    const cleaned = val.replace(/[\r\n\t]+/g, " ").trim();
    if (!mood && cleaned) {
      mood = Array.from(cleaned).slice(0, 12).join("");
    }
    return "";
  });

  stripped = stripped.replace(FOLLOWUP_TAG_RE, (_m, val: string) => {
    const cleaned = val.replace(/[\r\n\t]+/g, " ").trim();
    if (!followup && cleaned) {
      followup = Array.from(cleaned).slice(0, 80).join("");
    }
    return "";
  });

  const text = stripped
    .replace(LEADING_MOOD_NOISE, "")
    .replace(/^[ \t]+/gm, (spaces, offset: number) => (offset === 0 ? "" : spaces))
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 模型偶爾把整句包進補話標籤。只送一次正文，不排程第二則或消耗補話冷卻。
  if (!text && followup) return { text: followup, reactionEmoji, mood, followup: undefined };
  return { text, reactionEmoji, mood, followup: isAnnoyed(mood) ? undefined : followup };
}

const LIVE2D_MOOD_HINTS: ReadonlyArray<[RegExp, string]> = [
  [/臉紅|害羞/, "有點害羞"],
  [/黑臉|生氣|氣/, "有點氣噗噗"],
  [/愛心|開心|笑/, "心情不錯"],
  [/流淚|哭|委屈/, "有點委屈"],
  [/屑屑眼|鄙視/, "小小疑惑"],
  [/冷汗|尷尬|圈圈眼/, "有點小慌張"],
];

/** 若模型未明確帶 `[mood:...]`，從 Live2D 表情指令自然同步推斷心情。 */
export function inferMoodFromLive2dDirectives(directives: readonly string[]): string | undefined {
  for (const dir of directives) {
    const norm = toTraditionalTaiwan(dir).trim();
    for (const [pattern, mood] of LIVE2D_MOOD_HINTS) {
      if (pattern.test(norm)) return mood;
    }
  }
  return undefined;
}

/**
 * 將自然短篇閒聊回覆拆成 2～3 則真人連發短訊。
 * 含程式碼區塊、條列清單或超過 260 字的詳解一律保持完整單則，不硬拆。
 */
export function splitBurstMessages(text: string, maxParts: number = 3): string[] {
  const cleaned = text.replace(/\r\n?/g, "\n").trim();
  if (!cleaned) return [];
  if (maxParts <= 1 || cleaned.length <= 18 || cleaned.length > 260) return [cleaned];
  if (cleaned.includes("```") || cleaned.includes("~~~")) return [cleaned];

  const lines = cleaned.split("\n").map((l) => l.trim()).filter(Boolean);
  const bulletLines = lines.filter((l) => /^([-*•]|\d+[.)、])\s*/.test(l));
  if (bulletLines.length >= 2) return [cleaned];

  // 1. 優先依原本段落換行切分
  if (lines.length >= 2) {
    if (lines.length <= maxParts) return lines;
    const merged: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (merged.length < maxParts - 1) {
        merged.push(lines[i]!);
      } else {
        merged.push(lines.slice(i).join("\n"));
        break;
      }
    }
    return merged;
  }

  // 2. 單段文字依句末標點切分，並合併過短碎片
  const rawSentences = cleaned
    .split(/(?<=[。！？!?～~]+)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawSentences.length <= 1) return [cleaned];

  const grouped: string[] = [];
  for (const s of rawSentences) {
    const prev = grouped[grouped.length - 1];
    if (prev !== undefined && (prev.length < 5 || s.length < 4)) {
      grouped[grouped.length - 1] = `${prev}${s}`;
    } else {
      grouped.push(s);
    }
  }
  if (grouped.length <= 1) return [cleaned];
  if (grouped.length <= maxParts) return grouped;

  const finalParts: string[] = [];
  for (let i = 0; i < grouped.length; i++) {
    if (finalParts.length < maxParts - 1) {
      finalParts.push(grouped[i]!);
    } else {
      finalParts.push(grouped.slice(i).join(" "));
      break;
    }
  }
  return finalParts;
}

/** 依下一則短訊字數計算自然的「正在輸入…」停頓毫秒數（650～1400ms）。 */
export function computeBurstDelayMs(nextChunk: string): number {
  return Math.min(1400, Math.max(650, 450 + Array.from(nextChunk).length * 25));
}

/** 檢查訊息文字是否提及大肥魚的名字觸發詞（支援繁簡比對，忽略極長貼文避免誤插話）。 */
export function matchesNameTrigger(
  text: string,
  triggerWords: readonly string[],
): boolean {
  if (triggerWords.length === 0) return false;
  const cleaned = text.trim();
  if (!cleaned || cleaned.length > 300) return false;
  const normText = toTraditionalTaiwan(cleaned).toLowerCase();
  return triggerWords.some((word) => {
    const normWord = toTraditionalTaiwan(word).trim().toLowerCase();
    return normWord.length > 0 && normText.includes(normWord);
  });
}

export interface ChannelDiaryEntry {
  channelId: string;
  diaryDate: string;
  summary: string;
  msgCount: number;
  updatedAt: number;
}

/** 純查詢（不寫入）：取得某頻道最近幾篇小日記（由新到舊）；ChannelDiaryStore 與本機唯讀 Debug 工具共用。 */
export function queryRecentDiaries(
  db: DatabaseSync,
  channelId: string,
  limit: number = 2,
): ChannelDiaryEntry[] {
  const rows = db
    .prepare(
      "SELECT channel_id, diary_date, summary, msg_count, updated_at FROM channel_diaries WHERE channel_id = ? ORDER BY diary_date DESC LIMIT ?",
    )
    .all(channelId, limit) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    channelId: String(row.channel_id),
    diaryDate: String(row.diary_date),
    summary: String(row.summary),
    msgCount: Number(row.msg_count),
    updatedAt: Number(row.updated_at),
  }));
}

/** 單一 SQLite 共用的每日頻道小日記儲存表（channel_diaries）。 */
export class ChannelDiaryStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_diaries (
        channel_id TEXT NOT NULL,
        diary_date TEXT NOT NULL,
        summary TEXT NOT NULL,
        msg_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, diary_date)
      );
    `);
  }

  get(channelId: string, diaryDate: string): ChannelDiaryEntry | null {
    const row = this.db
      .prepare(
        "SELECT channel_id, diary_date, summary, msg_count, updated_at FROM channel_diaries WHERE channel_id = ? AND diary_date = ?",
      )
      .get(channelId, diaryDate) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      channelId: String(row.channel_id),
      diaryDate: String(row.diary_date),
      summary: String(row.summary),
      msgCount: Number(row.msg_count),
      updatedAt: Number(row.updated_at),
    };
  }

  upsert(
    channelId: string,
    diaryDate: string,
    summary: string,
    msgCount: number,
    now: number = Date.now(),
  ): void {
    const clipped = Array.from(summary.replace(/\s+/g, " ").trim()).slice(0, DIARY_MAX_CHARS).join("");
    if (!clipped) return;
    this.db
      .prepare(`
        INSERT INTO channel_diaries (channel_id, diary_date, summary, msg_count, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (channel_id, diary_date) DO UPDATE SET
          summary = excluded.summary,
          msg_count = excluded.msg_count,
          updated_at = excluded.updated_at
      `)
      .run(channelId, diaryDate, clipped, msgCount, now);
  }

  listRecent(channelId: string, limit: number = 2): ChannelDiaryEntry[] {
    return queryRecentDiaries(this.db, channelId, limit);
  }
}

export interface LivenessPromptOptions {
  moodOwner?: string | null | undefined;
  allowReact: boolean;
  allowFollowup: boolean;
  allowMood?: boolean;
  recentDiaries?: readonly ChannelDiaryEntry[];
}

function isAnnoyed(mood?: string): boolean {
  return !!mood && /不爽|不耐煩|火大|生氣|惱火|氣噗噗|憤怒|煩躁|暴怒/.test(mood);
}

// 同一頻道的心情依成員分開，互動間隔與冷卻仍為全頻道共用。
function moodKey(channelId: string, owner?: string): string {
  return owner === undefined ? channelId : JSON.stringify([channelId, owner]);
}

export class LivenessTracker {
  private readonly lastInteractionAt = new Map<string, number>();
  private readonly moods = new Map<string, { mood: string; until: number }>();
  private readonly lastFollowupAt = new Map<string, number>();
  private readonly lastNameTriggerAt = new Map<string, number>();

  constructor(
    private readonly options: {
      moodDecayMs?: number;
      followupCooldownMs?: number;
      nameTriggerCooldownMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  getMood(channelId: string, owner?: string | null): string {
    if (owner === null) return "平靜";
    const key = moodKey(channelId, owner);
    const entry = this.moods.get(key);
    if (!entry) return "平靜";
    if (this.now() >= entry.until) {
      this.moods.delete(key);
      return "平靜";
    }
    return entry.mood;
  }

  setMood(channelId: string, mood: string, owner?: string | null): void {
    const cleaned = mood.trim();
    if (!cleaned || owner === null) return;
    const key = moodKey(channelId, owner);
    const now = this.now();
    for (const [id, entry] of this.moods) if (entry.until <= now) this.moods.delete(id);
    const decay = this.options.moodDecayMs ?? DEFAULT_MOOD_DECAY_MS;
    const duration = isAnnoyed(cleaned) ? Math.min(decay, 5 * 60_000) : decay;
    if (cleaned === "平靜") this.moods.delete(key);
    else this.moods.set(key, { mood: cleaned, until: now + duration });
  }

  recordInteraction(channelId: string): void {
    this.lastInteractionAt.set(channelId, this.now());
  }

  getLastInteractionAt(channelId: string): number | undefined {
    return this.lastInteractionAt.get(channelId);
  }

  /** 檢查該頻道是否允許發送偶發補話（預設每頻道至少間隔 5 分鐘）；允許時記錄時間。 */
  consumeFollowupSlot(channelId: string): boolean {
    const cooldown = this.options.followupCooldownMs ?? DEFAULT_FOLLOWUP_COOLDOWN_MS;
    const now = this.now();
    const prev = this.lastFollowupAt.get(channelId);
    if (prev !== undefined && now - prev < cooldown) return false;
    this.lastFollowupAt.set(channelId, now);
    return true;
  }

  /** 檢查該頻道是否允許未 @ 的名字插嘴（防洗頻冷卻）。 */
  allowNameTrigger(channelId: string): boolean {
    const cooldown = this.options.nameTriggerCooldownMs ?? DEFAULT_NAME_TRIGGER_COOLDOWN_MS;
    if (cooldown <= 0) return true;
    const now = this.now();
    const prev = this.lastNameTriggerAt.get(channelId);
    if (prev !== undefined && now - prev < cooldown) return false;
    this.lastNameTriggerAt.set(channelId, now);
    return true;
  }

  /** 狀態行：台灣時間、作息、心情與本頻道互動間隔（每輪都會變）。 */
  private buildStatusLine(channelId: string, owner?: string | null): string {
    const nowMs = this.now();
    const schedule = getTaipeiSchedule(new Date(nowMs));
    const mood = this.getMood(channelId, owner);
    const gap = formatElapsedGap(this.lastInteractionAt.get(channelId), nowMs);
    const note = owner === null ? "多人同輪，各自回應，不遷怒。" :
      owner === undefined ? "" : isAnnoyed(mood)
        ? "只在這次又鬧時嗆回去。道歉就收氣。正常問候、換話題請直接恢復親切，完全不提先前的事。"
        : "只接眼前這位的話，不混用別人的經歷和情緒。若他正對你性騷擾或逼你服從，只回一句兇的，禁止安撫或另開話題。";
    return `- 現在台灣時間：${schedule.displayTime}｜你正在：${schedule.activity}｜目前心情：${mood}｜本頻道互動：${gap}${note ? "\n- " + note : ""}`;
  }

  /**
   * 固定規則段落（react／mood／followup 內聯標籤說明）：只由開關決定，與時間、心情、頻道無關，
   * 可留在 system prompt 而不破壞端點的前綴快取。沒有任何標籤開啟時回傳 undefined。
   */
  buildStaticPromptSection(
    opts: Pick<LivenessPromptOptions, "allowReact" | "allowFollowup" | "allowMood">,
  ): string | undefined {
    const controls = buildControlLines(opts);
    if (controls.length === 0) return undefined;
    return ["## 互動節奏與標籤規則", ...controls].join("\n");
  }

  /**
   * 每輪變動的狀態段落：status 為時間感／心情／互動間隔，diary 為近期小日記（沒有日記時省略）。
   * 兩者都放進「本輪脈絡」訊息，不進 system prompt；分開回傳讓呼叫端決定排列位置。
   */
  buildTurnStateSections(
    channelId: string,
    opts: Pick<LivenessPromptOptions, "recentDiaries" | "moodOwner"> = {},
  ): { status: string; diary?: string } {
    const diaryLine = buildDiaryLine(opts.recentDiaries);
    return {
      status: ["## 目前狀態", this.buildStatusLine(channelId, opts.moodOwner)].join("\n"),
      ...(diaryLine ? { diary: diaryLine } : {}),
    };
  }

  /**
   * 舊版單一段落（狀態行＋日記＋內聯控制規則）：僅供 PROMPT_CACHE_LAYOUT=false 的回退路徑使用。
   * 內容每輪都會變，放進 system prompt 會讓端點的前綴快取失效。
   */
  buildPromptSection(channelId: string, opts: LivenessPromptOptions): string {
    const lines = ["## 目前狀態與互動節奏", this.buildStatusLine(channelId, opts.moodOwner)];
    const diaryLine = buildDiaryLine(opts.recentDiaries);
    if (diaryLine) lines.push(diaryLine);
    lines.push(...buildControlLines(opts));
    return lines.join("\n");
  }
}

function buildDiaryLine(recentDiaries: readonly ChannelDiaryEntry[] | undefined): string | undefined {
  if (!recentDiaries || recentDiaries.length === 0) return undefined;
  const diaryText = recentDiaries
    .slice(0, 2)
    .map((d) => `[${d.diaryDate}] ${d.summary}`)
    .join(" / ");
  return `- 近期深海日記（僅當背景回憶，不必硬提）：${diaryText}`;
}

function buildControlLines(
  opts: Pick<LivenessPromptOptions, "allowReact" | "allowFollowup" | "allowMood">,
): string[] {
  const controls: string[] = [];
  if (opts.allowReact) {
    controls.push(
      "表情反應（偶爾用）：只有真的覺得特別好笑、可愛、認同或驚訝時，才在開頭加 `[react:單一表情符號]`或選用本輪伺服器表情，最多一個；大多數普通對話不要加。",
    );
  }
  if (opts.allowMood !== false) {
    controls.push(
      "心情改變時在開頭加 `[mood:心情詞]`，如 `[mood:開心]`、`[mood:害羞]`。被冒犯用 `[mood:不爽]`，反覆被鬧用 `[mood:火大]`，消氣或恢復正常聊天用 `[mood:平靜]`。",
    );
  }
  if (opts.allowFollowup) {
    controls.push(
      "偶發補話（極少用）必須先有完整正文。只有一句時直接寫正文，禁止只輸出補話標籤。確實需要再補充或關心時，才在正文最後加 `[followup:簡短一句]`。",
    );
  }
  if (controls.length === 0) return [];
  return [
    ...controls.map((c) => `- ${c}`),
    "- 以上方括號標籤會由系統自動隱藏與執行，絕不要在正文提及或解釋標籤。",
  ];
}

const DIARY_SYSTEM_PROMPT = [
  "你是大肥魚，正在寫短短的「今日魚缸觀察小日記」。",
  "請根據今天頻道的對話片段，用大肥魚第一人稱（台灣繁體中文、嘴硬心軟、輕鬆隨口筆記的口吻）寫 1～2 句總結（合計不超過 90 字），記下今天大家聊了什麼有趣的事或對誰的印象。",
  "規則：只輸出純日記文字，不加日期標題、不條列、不編造對話中沒出現的事、不寫入任何金鑰或隱私帳號。",
].join("\n");

export interface ChannelDiaryWriterOptions {
  runWhenIdle: <T>(task: () => Promise<T>) => Promise<T | undefined>;
  formatText?: (text: string) => string;
  minMessages?: number;
  updateIntervalMs?: number;
  onUpdated?: (channelId: string, diaryDate: string, summary: string) => void;
  now?: () => number;
}

/** 背景閒置時更新每日頻道小日記，絕不阻擋正常對話。 */
export class ChannelDiaryWriter {
  private readonly pendingByChannel = new Map<string, Array<{ speaker: string; text: string }>>();
  private readonly inflight = new Set<string>();

  constructor(
    private readonly completer: ChatCompleter,
    private readonly store: ChannelDiaryStore,
    private readonly options: ChannelDiaryWriterOptions,
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  /** 記錄一則對話到當日觀察緩衝，累積達門檻且距上次更新夠久時於閒置佇列寫日記。 */
  recordTurn(channelId: string, speaker: string, userText: string, assistantReply: string): void {
    const buf = this.pendingByChannel.get(channelId) ?? [];
    buf.push({ speaker, text: userText.slice(0, 100) });
    buf.push({ speaker: "大肥魚", text: assistantReply.slice(0, 100) });
    if (buf.length > 24) buf.splice(0, buf.length - 24);
    this.pendingByChannel.set(channelId, buf);

    const minMsgs = this.options.minMessages ?? DIARY_MIN_MESSAGES;
    if (buf.length < minMsgs || this.inflight.has(channelId)) return;

    const nowMs = this.now();
    const today = getTaipeiSchedule(new Date(nowMs)).dateKey;
    const existing = this.store.get(channelId, today);
    const minInterval = this.options.updateIntervalMs ?? DIARY_UPDATE_INTERVAL_MS;
    if (existing && nowMs - existing.updatedAt < minInterval) return;

    void this.scheduleWrite(channelId, today, [...buf], existing);
  }

  private async scheduleWrite(
    channelId: string,
    diaryDate: string,
    turns: Array<{ speaker: string; text: string }>,
    existing: ChannelDiaryEntry | null,
  ): Promise<void> {
    this.inflight.add(channelId);
    try {
      await this.options.runWhenIdle(async () => {
        const transcript = turns.map((t) => `${t.speaker}：${t.text}`).join("\n");
        const userPrompt = [
          existing ? `今天稍早寫過的小日記：${existing.summary}\n請融合以下新對話更新成 1～2 句：` : "今天頻道的最近對話：",
          transcript,
        ].join("\n");
        const messages: ChatMessage[] = [
          { role: "system", content: DIARY_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ];
        const raw = await this.completer.complete(messages);
        const cleaned = (this.options.formatText ? this.options.formatText(raw) : raw)
          .replace(/[\r\n]+/g, " ")
          .trim();
        if (!cleaned) return;
        const nextCount = (existing?.msgCount ?? 0) + turns.length;
        this.store.upsert(channelId, diaryDate, cleaned, nextCount, this.now());
        this.pendingByChannel.set(channelId, []);
        this.options.onUpdated?.(channelId, diaryDate, cleaned);
      });
    } catch {
      // 背景日記失敗靜默略過，不影響正常對話
    } finally {
      this.inflight.delete(channelId);
    }
  }
}

const DEFAULT_BRIDGE_TEXT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_BRIDGE_IMAGE_TTL_MS = 3 * 60 * 1000;
const MAX_BRIDGE_TURNS = 3;
const VOICE_IMAGE_REF_RE = /圖|照片|截圖|畫面|這張|那張|上面|看看|看一下|畫的|寫什麼|什麼字|裡面|這個/;

export interface VoiceTextBridgeContext {
  systemNote?: string;
  images?: readonly ImageInput[];
  /** systemNote 中出現的文字頻道發話者名字（供語音回覆清除方括號名字）。 */
  speakers?: readonly string[];
}

interface GuildTextBridgeEntry {
  turns: Array<{ speaker: string; userText: string; replyText: string; at: number }>;
  lastImages?: { images: readonly ImageInput[]; speaker: string; caption: string; at: number };
}

/** 檢查語音提問是否正在提及剛貼到文字頻道的圖片。 */
export function voiceMentionsImage(voiceText: string): boolean {
  return VOICE_IMAGE_REF_RE.test(toTraditionalTaiwan(voiceText));
}

/**
 * 同伺服器「文字／貼圖 → 語音」短期脈絡橋接器（純記憶體、不落盤）：
 * - 語音提問可自然接續剛才同伺服器文字頻道的話題（預設保留 10 分鐘、最多 3 輪）
 * - 若 3 分鐘內曾在文字頻道貼過圖且語音正在問圖片，直接附上暫存圖供多模態模型查看
 */
export class RecentGuildTextBridge {
  private readonly guilds = new Map<string, GuildTextBridgeEntry>();

  constructor(
    private readonly options: {
      textTtlMs?: number;
      imageTtlMs?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  recentVocabularyContext(guildId: string): string {
    const cutoff = this.now() - (this.options.textTtlMs ?? DEFAULT_BRIDGE_TEXT_TTL_MS);
    return (this.guilds.get(guildId)?.turns ?? [])
      .filter(turn => turn.at > cutoff).map(turn => turn.userText).join(" ");
  }

  recordTextTurn(
    guildId: string,
    speaker: string,
    userText: string,
    replyText: string,
    images?: readonly ImageInput[],
  ): void {
    const now = this.now();
    const entry = this.guilds.get(guildId) ?? { turns: [] };
    const cleanUser = Array.from(userText.replace(/\s+/g, " ").trim()).slice(0, 90).join("");
    const cleanReply = Array.from(replyText.replace(/\s+/g, " ").trim()).slice(0, 90).join("");
    if (cleanUser || cleanReply) {
      entry.turns.push({ speaker, userText: cleanUser, replyText: cleanReply, at: now });
      if (entry.turns.length > MAX_BRIDGE_TURNS) {
        entry.turns.splice(0, entry.turns.length - MAX_BRIDGE_TURNS);
      }
    }
    if (images && images.length > 0) {
      entry.lastImages = {
        images: [...images],
        speaker,
        caption: cleanUser,
        at: now,
      };
    }
    this.guilds.set(guildId, entry);
  }

  /** 單獨記錄同伺服器白名單文字頻道貼出的圖片（即使沒 @ 大肥魚，也可在 3 分鐘內直接開麥問圖）。 */
  recordPostedImages(
    guildId: string,
    speaker: string,
    caption: string,
    images: readonly ImageInput[],
  ): void {
    if (images.length === 0) return;
    const now = this.now();
    const entry = this.guilds.get(guildId) ?? { turns: [] };
    entry.lastImages = {
      images: [...images],
      speaker,
      caption: Array.from(caption.replace(/\s+/g, " ").trim()).slice(0, 90).join(""),
      at: now,
    };
    this.guilds.set(guildId, entry);
  }

  clearGuild(guildId: string): void {
    this.guilds.delete(guildId);
  }

  getContextForVoice(guildId: string, voiceText: string): VoiceTextBridgeContext {
    const entry = this.guilds.get(guildId);
    if (!entry) return {};
    const now = this.now();
    const textTtl = this.options.textTtlMs ?? DEFAULT_BRIDGE_TEXT_TTL_MS;
    const imageTtl = this.options.imageTtlMs ?? DEFAULT_BRIDGE_IMAGE_TTL_MS;

    entry.turns = entry.turns.filter((t) => now - t.at <= textTtl);
    if (entry.lastImages && now - entry.lastImages.at > imageTtl) {
      delete entry.lastImages;
    }

    const lines: string[] = [];
    const speakers = new Set<string>();
    for (const t of entry.turns) {
      speakers.add(t.speaker);
      const part = t.replyText
        ? `- ${t.speaker}：「${t.userText}」→ 大肥魚：「${t.replyText}」`
        : `- ${t.speaker}：「${t.userText}」`;
      lines.push(part);
    }

    let attachedImages: readonly ImageInput[] | undefined;
    if (entry.lastImages && voiceMentionsImage(voiceText)) {
      attachedImages = entry.lastImages.images;
      speakers.add(entry.lastImages.speaker);
      const cap = entry.lastImages.caption ? `（附言：「${entry.lastImages.caption}」）` : "";
      lines.push(
        `- ${entry.lastImages.speaker} 剛在文字頻道貼了 ${attachedImages.length} 張圖片${cap}，已隨本輪附上供你直接查看回答。`,
      );
    }

    if (lines.length === 0) {
      if (entry.turns.length === 0 && !entry.lastImages) this.guilds.delete(guildId);
      return {};
    }

    return {
      systemNote: [
        "## 同伺服器剛才文字頻道的近期脈絡（僅供銜接話題參考）",
        ...lines,
      ].join("\n"),
      ...(attachedImages ? { images: attachedImages } : {}),
      speakers: [...speakers],
    };
  }
}
