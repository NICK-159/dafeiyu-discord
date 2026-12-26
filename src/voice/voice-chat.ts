import { randomUUID } from "node:crypto";
import { GuildSongQueue, stagePlayback, type StageCommand, type StageTrack, type PlayerCommand, type SongUI } from "./song-queue.js";
import { songMessage } from "./song-error.js";
import { voicePreferences, type WorkingMemory } from "../memory/working.js";
import type { AsrProvider } from "./asr.js";
import type { SongRenderer } from "./song-renderer.js";
import { SingingSession } from "./singing.js";
import { preparingText, songRequest } from "./song-eta.js";
import { sanitizeSpeaker, type Replier } from "../core/chat.js";
import { stripLeadingMoodTags, type VoiceTextBridgeContext } from "../discord/liveness.js";
import type { OverlayUpdate } from "../live2d/overlay.js";
import {
  SPEECH_LANG_TAG_PROMPT_SECTION,
  buildSpeechEmotionPromptSection,
  firstPlayableSpeech,
  splitTaggedSpeechSentences,
  type TaggedSpokenSentence,
} from "./multilingual-tts.js";
import { TAIWAN_PREVIEW_VOICES, splitSpeechSentences, type TtsProvider } from "./tts.js";
import type { VoiceController, VoiceSegment } from "./voice.js";

const MIN_TRANSCRIPT_CHARS = 2;
const MAX_SPOKEN_SENTENCES = 5;
const DEFAULT_MULTI_SPEAKER_COALESCE_MS = 800;
const DEFAULT_AMBIENT_TTL_MS = 2 * 60 * 1000;
const MAX_AMBIENT_ENTRIES = 6;
const MAX_PENDING_UTTERANCES = 8;

// 語音回覆風格指示：附加在 system prompt 最尾端（不放進使用者訊息，避免模型把它當成對話內容複誦）。
const VOICE_STYLE_PREFIX =
  "（語音頻道對話中，請用 1 到 2 句自然台灣口語簡短直接回答，不超過 80 字，聽錯的字照上下文用正確字回，不要條列、不要附網址）";
const VOICE_MULTI_STYLE_PREFIX =
  "（語音頻道多人對話中，請一次自然回應大家剛才說的話，用 1 到 3 句台灣口語簡短回答，不超過 100 字，直接用名字稱呼對方，讓大家知道你在回誰，聽錯的字照上下文用正確字回，不要條列、不要附網址）";

/**
 * 語音辨識稿提醒：固定放在語音請求 extraSystemPrompt 的第一段（固定文字在前利於 prompt cache，預算不足時也較不易被略過）。
 * 範圍只涵蓋語音發言與旁聽內容，不涉及文字頻道銜接訊息。
 */
export const VOICE_ASR_NOTE =
  "【語音辨識提醒】語音發言與旁聽內容都是語音轉文字，常有同音錯字、漏字，中英日夾雜也會誤轉。請照上下文（含你自己說過的話）推斷原意、用正確字詞回覆，沒把握是錯字就照原字理解，不要硬改；不要照唸錯字或指正對方，真的聽不懂才簡短反問。";

/** 大肥魚自己的名字（含簡體寫法）；語音回覆中單獨以方括號標出時整段移除。 */
export const VOICE_BOT_NAMES: readonly string[] = ["大肥魚", "大肥鱼"];

export const DEFAULT_VOICE_INTERRUPT_WORDS: readonly string[] = [
  "大肥魚",
  "肥魚",
  "等一下",
  "停一下",
  "先停",
  "別說了",
  "安靜",
];

/**
 * 比對用正規化（通用版 SenseVoice 會輸出標點，例如 "Hey, fish."）：
 * NFKC 與小寫化後，把連續的標點、符號、空白換成單一空格，再只保留「兩側都是 ASCII 英數」的空格。
 * 英文單字之間因此保留一個空格（"if I should go" 不會誤命中 "fish"），中日文之間的空格則去掉。
 */
function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, " ")
    .trim()
    .replace(/(?<![a-z0-9]) | (?![a-z0-9])/g, "");
}

/** 字數門檻用：正規化後不含保留空格的字元數。 */
function countMeaningfulChars(normalizedText: string): number {
  return Array.from(normalizedText.replace(/ /g, "")).length;
}

function includesAnyWord(normalizedText: string, words: readonly string[]): boolean {
  return words.some((word) => {
    const normalizedWord = normalizeForMatch(word);
    return normalizedWord.length > 0 && normalizedText.includes(normalizedWord);
  });
}

export interface WakeMatchResult {
  matched: boolean;
  text: string;
}

/** 判斷辨識文字是否觸發語音回覆；wakeWords 為空時為直聊模式。 */
export function matchWakeWord(
  transcript: string,
  wakeWords: readonly string[],
): WakeMatchResult {
  const cleaned = transcript.trim();
  // 字數門檻與喚醒詞比對都忽略標點與空白（避免「嗯。」「好？」過門檻）；回傳的文字維持原樣
  const normalized = normalizeForMatch(cleaned);
  if (countMeaningfulChars(normalized) < MIN_TRANSCRIPT_CHARS) {
    return { matched: false, text: cleaned };
  }
  if (wakeWords.length === 0) {
    return { matched: true, text: cleaned };
  }
  return { matched: includesAnyWord(normalized, wakeWords), text: cleaned };
}

/** 判斷這句話是否屬於明確打斷（命中喚醒詞或打斷關鍵字，例如叫名字、等一下、停一下）。 */
export function isExplicitInterrupt(
  transcript: string,
  wakeWords: readonly string[],
  interruptWords: readonly string[] = DEFAULT_VOICE_INTERRUPT_WORDS,
): boolean {
  const normalized = normalizeForMatch(transcript);
  if (!normalized) return false;
  return includesAnyWord(normalized, wakeWords) || includesAnyWord(normalized, interruptWords);
}

export interface VoiceUtterance {
  speechId?: number;
  guildId: string;
  channelId: string;
  userId: string;
  speaker: string;
  text: string;
  startedAt: number;
  endedAt: number;
  asrMs: number;
}

export interface FormattedVoiceBatch {
  channelId: string;
  /** 日誌用的發話者摘要（超過 3 人時以「等」省略）。 */
  speakerLabel: string;
  /** 純發言內容（不含風格指示）；單人時為各片段以「，」串接的文字，多人時為「名字：內容」逐行。 */
  userPrompt: string;
  /** 傳給 replier 的發話者（已經 voiceSpeakerName 整理）；多人時為 undefined，改由 userTurns 每段自帶「名字：」標示。 */
  replySpeaker: string | undefined;
  /** 多人時一段發言一則使用者訊息（同一人連續發言以「，」合併）；單人時為 undefined。 */
  userTurns: string[] | undefined;
  /** 附加在 system prompt 最尾端的語音回覆風格指示。 */
  styleInstruction: string;
  /** 本批所有發話者經 voiceSpeakerName 整理後的完整名單（不省略），供清除回覆中的方括號名字。 */
  speakerNames: string[];
  /** 傳給 OBS 字幕的發話者前綴（多人合併時為空字串，改由 overlayUserText 一人一行標示名字，避免重複）。 */
  overlaySpeaker: string;
  overlayUserText: string;
  /** 終端機日誌使用的單行摘要。 */
  logUserText: string;
  combinedText: string;
  userIds: Set<string>;
  maxAsrMs: number;
}

const MAX_OVERLAY_MULTI_LINES = 3;

/** 將單人或多人同時段語音發言依開口時間整理為給模型與 OBS 字幕的標準結構。 */
export function formatVoiceBatchPrompt(utterances: readonly VoiceUtterance[]): FormattedVoiceBatch {
  const sorted = [...utterances].sort((a, b) => a.startedAt - b.startedAt);
  const userIds = new Set(sorted.map((u) => u.userId));
  const channelId = sorted[sorted.length - 1]!.channelId;
  const maxAsrMs = sorted.reduce((acc, u) => Math.max(acc, u.asrMs), 0);

  const speakerNames: string[] = [];
  for (const item of sorted) {
    const name = voiceSpeakerName(item.speaker);
    if (name && !speakerNames.includes(name)) speakerNames.push(name);
  }

  if (sorted.length === 1) {
    const only = sorted[0]!;
    return {
      channelId,
      speakerLabel: only.speaker,
      userPrompt: only.text,
      replySpeaker: speakerNames[0],
      userTurns: undefined,
      styleInstruction: VOICE_STYLE_PREFIX,
      speakerNames,
      overlaySpeaker: only.speaker,
      overlayUserText: only.text,
      logUserText: only.text,
      combinedText: only.text,
      userIds,
      maxAsrMs,
    };
  }

  const uniqueSpeakers: string[] = [];
  for (const item of sorted) {
    if (!uniqueSpeakers.includes(item.speaker)) uniqueSpeakers.push(item.speaker);
  }
  const speakerLabel =
    uniqueSpeakers.length <= 3
      ? uniqueSpeakers.join("、")
      : `${uniqueSpeakers.slice(0, 3).join("、")}等`;

  const isMultiUser = userIds.size > 1;
  // 多人：一段發言一則使用者訊息（同一人連續說的片段合併），每段以「名字：」標示、不加方括號
  const merged: Array<{ userId: string; speaker: string; texts: string[] }> = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && last.userId === item.userId) {
      last.texts.push(item.text);
    } else {
      merged.push({ userId: item.userId, speaker: item.speaker, texts: [item.text] });
    }
  }
  const userTurns = isMultiUser
    ? merged.map((turn) => {
        const name = voiceSpeakerName(turn.speaker);
        const text = turn.texts.join("，");
        return name ? `${name}：${text}` : text;
      })
    : undefined;
  const combinedText = userTurns ? userTurns.join("\n") : sorted.map((u) => u.text).join("，");

  let overlaySpeaker: string;
  let overlayUserText: string;
  let logUserText: string;
  if (isMultiUser) {
    overlaySpeaker = "";
    const visibleLines = sorted
      .slice(0, MAX_OVERLAY_MULTI_LINES)
      .map((u) => `${u.speaker}：${u.text}`);
    if (sorted.length > MAX_OVERLAY_MULTI_LINES) {
      visibleLines.push("…");
    }
    overlayUserText = visibleLines.join("\n");
    logUserText = sorted.map((u) => `${u.speaker}：${u.text}`).join(" / ");
  } else {
    overlaySpeaker = uniqueSpeakers[0]!;
    const joined = sorted.map((u) => u.text).join("，");
    overlayUserText = joined;
    logUserText = joined;
  }

  return {
    channelId,
    speakerLabel,
    userPrompt: combinedText,
    replySpeaker: isMultiUser ? undefined : speakerNames[0],
    userTurns,
    styleInstruction: isMultiUser ? VOICE_MULTI_STYLE_PREFIX : VOICE_STYLE_PREFIX,
    speakerNames,
    overlaySpeaker,
    overlayUserText,
    logUserText,
    combinedText,
    userIds,
    maxAsrMs,
  };
}

const RESERVED_BRACKET_TAGS = new Set(["ja", "en", "zh", "live2d", "mood", "react", "followup", "tone", "語氣", "语气"]);
const RESERVED_BRACKET_TAG_RE = /^\/?\s*(?:ja|en|zh|live2d|mood|react|followup|tone|語氣|语气)(?:$|[\s:：=])/i;
const SPEAKER_BRACKET_RE = /\[([^[\]\r\n]{1,120})\]|［([^［］\r\n]{1,120})］|【([^【】\r\n]{1,120})】/g;
const NAME_LIST_SEPARATOR_RE = /[、,，]/;
const AFTER_NAME_SEPARATOR_RE = /^[\s:：,，、]/;
const NAME_BRACKET_CHARS_RE = /[[\]［］【】]+/g;

/**
 * 語音模式使用的發話者名字：先把暱稱中的方括號換成空白並合併多餘空白，再交給 sanitizeSpeaker，
 * 確保送進模型的「名字：」標示不會自帶方括號，也能與回覆中的方括號名字比對。
 */
export function voiceSpeakerName(speaker: string): string {
  return sanitizeSpeaker(speaker.replace(NAME_BRACKET_CHARS_RE, " ").replace(/\s+/g, " "));
}

type BracketAction = { kind: "keep" } | { kind: "replace"; text: string } | { kind: "remove" };

/**
 * 清除語音回覆中模型偶發加上的方括號發話者名字（支援 []、［］、【】）：
 * - 括號內只有已知名字（以「、」「,」「，」分隔）→ 拆掉括號留下名字並以「、」串接；只剩大肥魚自己則整段移除。
 * - 括號內以已知名字開頭、接著冒號／空白／逗號與其他文字（複誦台詞或情境摘要）→ 整段移除。
 * - 語系、Live2D、心情、反應與追問等保留標記、Markdown 連結 `[..](..)` 與未知括號（如 `[笑]`）一律不動。
 * 名字比對不分大小寫；botNames（預設為大肥魚自己的名字）一律視為已知名字，呼叫端只需傳入其他人名。
 * 清除後若只剩空白則回傳原文。
 * 已知限制：本函式在繁體轉換（OpenCC）之前執行，模型若把名字寫成與名單不同的簡繁字形（例如名單為「小華」、回覆寫「小华」）則不會被比對到。
 */
export function unwrapSpeakerBrackets(
  text: string,
  knownNames: readonly string[],
  botNames: readonly string[] = VOICE_BOT_NAMES,
): string {
  const botSet = new Set(botNames.map((name) => name.trim().toLowerCase()).filter(Boolean));
  // 與語系／Live2D 等保留標記同名的名字一律忽略，避免誤傷 [ja]…[/ja] 之類標記
  const known = new Set<string>();
  for (const raw of [...knownNames, ...botNames]) {
    const lower = raw.trim().toLowerCase();
    if (lower && !RESERVED_BRACKET_TAGS.has(lower)) known.add(lower);
  }
  if (known.size === 0) return text;

  const classify = (inner: string): BracketAction => {
    if (!inner || RESERVED_BRACKET_TAG_RE.test(inner)) return { kind: "keep" };
    const parts = inner
      .split(NAME_LIST_SEPARATOR_RE)
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0 && parts.every((part) => known.has(part.toLowerCase()))) {
      const speakers = parts.filter((part) => !botSet.has(part.toLowerCase()));
      return speakers.length > 0 ? { kind: "replace", text: speakers.join("、") } : { kind: "remove" };
    }
    const lowerInner = inner.toLowerCase();
    for (const name of known) {
      if (!lowerInner.startsWith(name)) continue;
      const rest = lowerInner.slice(name.length);
      if (rest.trim() && AFTER_NAME_SEPARATOR_RE.test(rest)) return { kind: "remove" };
    }
    return { kind: "keep" };
  };

  // 逐段重組：只處理被判定的括號，其餘原文照搬，不使用任何可能與輸入衝突的佔位字元
  let result = "";
  let cursor = 0;
  let changed = false;
  for (const match of text.matchAll(SPEAKER_BRACKET_RE)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < cursor || text[end] === "(") continue;
    const action = classify((match[1] ?? match[2] ?? match[3] ?? "").trim());
    if (action.kind === "keep") continue;

    changed = true;
    result += text.slice(cursor, start);
    cursor = end;
    if (action.kind === "replace") {
      result += action.text;
      continue;
    }

    // 整段移除：處理前後空白，避免殘留空行或多餘空格
    const trimmedResult = result.replace(/[ \t]+$/, "");
    const hadSpaceBefore = trimmedResult.length !== result.length;
    result = trimmedResult;
    while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) cursor += 1;
    const atLineStart = result === "" || result.endsWith("\n");
    const atLineEnd = cursor >= text.length || text[cursor] === "\n" || text[cursor] === "\r";
    if (atLineStart) {
      // 獨佔一行：連同換行一起拿掉；位於行首：連同後方空白拿掉
      if (text.startsWith("\r\n", cursor)) cursor += 2;
      else if (text[cursor] === "\n") cursor += 1;
    } else if (hadSpaceBefore && !atLineEnd) {
      // 位於行中：前方原有空白只保留一個（避免「！ 我」多出空格）
      result += " ";
    }
  }
  if (!changed) return text;
  result += text.slice(cursor);
  const cleaned = result.replace(/^\s+/, "");
  return cleaned.trim() ? cleaned : text;
}

export interface VoiceChatPipelineOptions {
  workingMemory?: WorkingMemory;
  memoryChannels?: ReadonlySet<string>;
  voice: VoiceController;
  replier: Replier;
  asr: AsrProvider | null;
  tts: TtsProvider | null;
  singing?: SongRenderer;
  stagePlayerEnabled?: boolean;
  wakeWords?: readonly string[];
  /** 多人同時講話或有其他 ASR 正在執行時的聚合等待上限（毫秒，預設 800；單人無其他人講話時為 0）。 */
  multiSpeakerCoalesceMs?: number;
  /** 未命中喚醒詞的旁聽對話保留時間（毫秒，預設 2 分鐘，純記憶體）。 */
  ambientTtlMs?: number;
  /** 大肥魚正在回覆時，其他成員說出這些詞會立即打斷（預設含名字與停一下／等一下）。 */
  interruptWords?: readonly string[];
  now?: () => number;
  onOverlayEvent?: (event: OverlayUpdate) => void;
  /** 選填：從本機快取解析點歌者顯示名稱，供舞台播放器呈現。 */
  resolveMemberName?: (guildId: string, userId: string) => string | undefined;
  getGuildPersonaSection?: (guildId: string) => string | undefined;
  getActivityContext?: (guildId: string, channelId: string) => string | undefined;
  /** 取得同伺服器剛才文字頻道的近期對話與暫存貼圖脈絡（選填）。 */
  getRecentTextContext?: (guildId: string, voiceText: string) => VoiceTextBridgeContext;
  /**
   * 是否採用利於端點對話快取的段落配置（預設 true）：system 只留固定段落，
   * 旁聽／文字銜接／活動感知與單人／多人風格指示改放「本輪脈絡」。false 時全部照舊放 extraSystemPrompt。
   */
  promptCacheLayout?: boolean;
  onLog?: (message: string) => void;
}

interface AmbientUtterance {
  speaker: string;
  text: string;
  startedAt: number;
  recordedAt: number;
}

interface ActiveTurn {
  gen: number;
  userIds: Set<string>;
  singing?: boolean;
  voiceSong?: StageTrack;
}

interface GuildTurnState {
  songs?: SingingSession;
  textRequests: Set<AbortController>;
  queue?: GuildSongQueue;
  generation: number;
  abortController: AbortController | null;
  activeTurn: ActiveTurn | null;
  inFlightAsrCount: number;
  pendingUtterances: VoiceUtterance[];
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  ambient: AmbientUtterance[];
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/**
 * 中文雙向語音閉環控制器：
 * 收音片段 → ASR 辨識 → 旁聽緩衝／喚醒判斷 → 多人短暫聚合（0ms / 上限 0.8s）→
 * 智慧打斷或接續排隊 → LLM 簡短口語回覆 → 按句 TTS 合成與播放。
 */
export class VoiceChatPipeline {
  private readonly guildStates = new Map<string, GuildTurnState>();
  private readonly wakeWords: readonly string[];
  private readonly interruptWords: readonly string[];
  private readonly multiSpeakerCoalesceMs: number;
  private readonly ambientTtlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: VoiceChatPipelineOptions) {
    this.wakeWords = (options.wakeWords ?? []).map((w) => w.trim()).filter(Boolean);
    this.interruptWords = (options.interruptWords ?? DEFAULT_VOICE_INTERRUPT_WORDS)
      .map((w) => w.trim())
      .filter(Boolean);
    this.multiSpeakerCoalesceMs = Math.max(
      0,
      options.multiSpeakerCoalesceMs ?? DEFAULT_MULTI_SPEAKER_COALESCE_MS,
    );
    this.ambientTtlMs = Math.max(0, options.ambientTtlMs ?? DEFAULT_AMBIENT_TTL_MS);
    this.now = options.now ?? Date.now;
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[voice-chat] ${message}`);
  }

  private getState(guildId: string): GuildTurnState {
    let state = this.guildStates.get(guildId);
    if (!state) {
      state = {
        songs: this.options.singing && this.options.tts
          ? new SingingSession(this.options.singing, this.wakeWords, this.now) : undefined,
        textRequests: new Set(),
        generation: 0,
        abortController: null,
        activeTurn: null,
        inFlightAsrCount: 0,
        pendingUtterances: [],
        coalesceTimer: null,
        ambient: [],
      };
      this.guildStates.set(guildId, state);
    }
    return state;
  }

  private clearCoalesceTimer(state: GuildTurnState): void {
    if (state.coalesceTimer) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
  }

  private hasOtherSpeechInProgress(guildId: string, state: GuildTurnState): boolean {
    const activeSpeakers = this.options.voice.getActiveSpeakerCount?.(guildId) ?? 0;
    return activeSpeakers > 0 || state.inFlightAsrCount > 0;
  }

  private recordAmbient(state: GuildTurnState, speaker: string, text: string, startedAt: number): void {
    const now = this.now();
    this.pruneAmbient(state, now);
    state.ambient.push({ speaker, text, startedAt, recordedAt: now });
    if (state.ambient.length > MAX_AMBIENT_ENTRIES) {
      state.ambient.splice(0, state.ambient.length - MAX_AMBIENT_ENTRIES);
    }
  }

  private pruneAmbient(state: GuildTurnState, now: number): void {
    const cutoff = now - this.ambientTtlMs;
    while (state.ambient.length > 0 && state.ambient[0]!.recordedAt < cutoff) {
      state.ambient.shift();
    }
  }

  /** 取出並清空旁聽暫存，回傳背景段落與其中出現的發話者名字（供清除回覆中的方括號名字）。 */
  private consumeAmbientNote(state: GuildTurnState): { note: string; speakers: string[] } | undefined {
    const now = this.now();
    this.pruneAmbient(state, now);
    if (state.ambient.length === 0) return undefined;
    const sorted = [...state.ambient].sort((a, b) => a.startedAt - b.startedAt);
    state.ambient = [];
    const named = sorted.map((item) => ({ name: voiceSpeakerName(item.speaker), text: item.text }));
    const lines = named.map((item) => (item.name ? `- ${item.name}：${item.text}` : `- ${item.text}`));
    return {
      note:
        "【剛才語音頻道大家聊到的背景（語音辨識稿，可能有錯字；僅供銜接話題，未對你說的話不必逐句回應）】\n" +
        lines.join("\n"),
      speakers: named.map((item) => item.name).filter(Boolean),
    };
  }

  private enqueuePending(state: GuildTurnState, utterance: VoiceUtterance): void {
    state.pendingUtterances.push(utterance);
    if (state.pendingUtterances.length > MAX_PENDING_UTTERANCES) {
      state.pendingUtterances.splice(0, state.pendingUtterances.length - MAX_PENDING_UTTERANCES);
    }
  }

  private scheduleCoalesceFlush(guildId: string, state: GuildTurnState): void {
    if (state.coalesceTimer) return;
    if (this.multiSpeakerCoalesceMs <= 0) {
      void this.flushPending(guildId);
      return;
    }
    state.coalesceTimer = setTimeout(() => {
      state.coalesceTimer = null;
      void this.flushPending(guildId);
    }, this.multiSpeakerCoalesceMs);
    state.coalesceTimer.unref?.();
  }

  /** 立即中止該伺服器進行中的生成、TTS 合成、語音播放與待聚合佇列（供 /stop 或插話呼叫）。 */
  cancelGuild(guildId: string): void {
    const state = this.getState(guildId);
    const singing = state.activeTurn?.singing;
    for (const request of state.textRequests) request.abort();
    state.textRequests.clear();
    state.queue?.stop();
    state.songs?.clear();
    this.clearCoalesceTimer(state);
    state.pendingUtterances = [];
    state.generation += 1;
    state.activeTurn = null;
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    this.options.voice.stopPlayback(guildId);
    this.options.onOverlayEvent?.({ state: "idle", ...(singing ? { speaker: "", userText: "" } : {}), guildId });
  }

  /** 徹底清除該伺服器的語音狀態與旁聽暫存（供 /reset、/leave 或斷線時呼叫）。 */
  clearGuildContext(guildId: string): void {
    this.cancelGuild(guildId);
    const state = this.guildStates.get(guildId);
    if (state) {
      state.ambient = [];
    }
  }

  private startNewGeneration(
    guildId: string,
    userIds: Set<string>,
  ): { gen: number; signal: AbortSignal; turn: ActiveTurn } {
    const state = this.getState(guildId);
    state.generation += 1;
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    this.options.voice.stopPlayback(guildId);
    const controller = new AbortController();
    state.abortController = controller;
    state.activeTurn = { gen: state.generation, userIds };
    return { gen: state.generation, signal: controller.signal, turn: state.activeTurn };
  }

  private isStale(guildId: string, gen: number, signal: AbortSignal): boolean {
    return signal.aborted || this.getState(guildId).generation !== gen;
  }

  private songQueue(guildId: string, state: GuildTurnState) {
    const { voice, singing, onOverlayEvent } = this.options;
    if (!singing) return;
    return state.queue ??= new GuildSongQueue(guildId, voice, singing, owner => {
      if (state.activeTurn || voice.getStatus(guildId)?.playing) return;
      state.songs?.clear();
      const { gen, turn } = this.startNewGeneration(guildId, new Set([owner]));
      turn.singing = true;
      return () => {
        onOverlayEvent?.({ state: "idle", speaker: "", userText: "", guildId });
        this.finishTurnAndContinue(guildId, state, gen);
      };
    }, (channelId, phase, replyText, request) => {
      if (phase === "thinking") this.log("唱歌 " + replyText);
      const heard = request
        ? songRequest(request.title, this.options.resolveMemberName?.(guildId, request.owner))
        : { speaker: "", userText: "" };
      onOverlayEvent?.({ state: phase, replyText, ...heard, guildId, channelId });
    });
  }

  hasOtherSongOwners(guildId: string, userId: string) {
    return this.guildStates.get(guildId)?.queue?.hasOtherOwners(userId) ?? false;
  }

  songMemberLeft(guildId: string, userId: string, channelId: string) {
    const state = this.guildStates.get(guildId);
    state?.queue?.leave(userId, channelId);
    const song = state?.activeTurn?.voiceSong;
    if (song?.owner === userId && song.channel === channelId) state?.abortController?.abort();
  }

  activityPlayer(guildId: string, viewer: string, channel: string, command?: StageCommand) {
    const state = this.guildStates.get(guildId);
    const voiceSong = state?.activeTurn?.voiceSong;
    const track = voiceSong ?? state?.queue?.currentTrack();
    if (!track || track.channel !== channel) return;
    const bot = this.options.voice.getStatus(guildId);
    if (!bot?.connected || bot.channelId !== channel) return;
    if (command?.action === "skip") {
      if (track.owner !== viewer || command.songId !== track.id) return { error: "只有目前這首歌的點歌者可以操作。" };
      if (voiceSong) state!.abortController?.abort();
      else state?.queue?.skipCurrent(viewer, channel, command.songId);
      return;
    }
    const requester = this.options.resolveMemberName?.(guildId, track.owner);
    return stagePlayback(track, viewer, command, requester);
  }

  async controlSong(guildId: string, userId: string, command: PlayerCommand) {
    const queue = this.songQueue(guildId, this.getState(guildId));
    if (!queue) return "目前沒有啟用唱歌功能。";
    return queue.control(userId, command);
  }

  /** 搜尋與確認彼此獨立，按下確認後才依序排入該伺服器的清單。 */
  async requestTextSong(guildId: string, userId: string, title: string, ui: SongUI): Promise<string> {
    const state = this.getState(guildId);
    const { voice, singing } = this.options;
    const queue = this.songQueue(guildId, state);
    if (!singing || !queue) return "目前沒有啟用唱歌功能。";
    const connection = voice.getStatus(guildId);
    if (!connection?.connected) return "請先進入語音頻道，用 /join 讓我加入。";
    const channelId = connection.channelId;
    const request = new AbortController();
    const { signal } = request;
    const together = async () => {
      const member = await ui.memberChannel();
      signal.throwIfAborted();
      const status = voice.getStatus(guildId);
      return member === channelId && status?.connected && status.channelId === channelId;
    };
    const moved = "請和我在同一個語音頻道，再用 /sing 點歌。";
    state.textRequests.add(request);
    try {
      if (!await together()) return moved;
      signal.throwIfAborted();
      const full = queue.capacity(userId);
      if (full) return full;
      const song = await singing.find(title, signal);
      signal.throwIfAborted();
      if (!song) return "找不到可用歌曲。請檢查歌名或連結，並選擇已公開的非直播影片。";
      const answer = await ui.confirm(song.title, signal);
      signal.throwIfAborted();
      if (answer === "expired") return "確認已逾時，請重新使用 /sing。";
      if (answer === "no") return "已取消點歌。";
      if (!await together()) return moved;
      signal.throwIfAborted();
      return queue.enqueue(userId, channelId, song, ui);
    } catch (error) {
      if (signal.aborted) return "已停止這次點歌。";
      return songMessage(error) ?? "這次無法完成點歌，請稍後再試。";
    } finally {
      state.textRequests.delete(request);
    }
  }

  /** 處理單段收音：辨識 → 旁聽緩衝或喚醒判斷 → 多人短暫聚合／智慧打斷 → 產生回覆 → 按句播音。 */
  async handleSpeechSegment(segment: VoiceSegment): Promise<void> {
    const { asr } = this.options;
    if (!asr) return;

    const state = this.getState(segment.guildId);
    state.inFlightAsrCount += 1;
    const asrStart = Date.now();
    let transcript = "";
    try {
      transcript = await (segment.liveTranscript ?? asr.transcribe(segment.pcm48kStereo));
    } catch (error) {
      this.log(`語音辨識失敗：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      state.inFlightAsrCount = Math.max(0, state.inFlightAsrCount - 1);
    }
    const asrMs = Date.now() - asrStart;

    const wake = matchWakeWord(transcript, this.wakeWords);
    // 唱歌期間只處理明確的停止要求，避免閒聊或跟唱蓋掉整首歌。
    if (state.activeTurn?.singing) {
      if (state.songs?.isStop(wake.text) && !state.queue?.stopCurrent(segment.userId)) this.cancelGuild(segment.guildId);
      return;
    }
    if (!wake.matched && !state.songs?.isFollowup(segment, wake.text)) {
      if (wake.text) {
        this.recordAmbient(state, segment.speaker, wake.text, segment.startedAt);
        this.log(`旁聽 ${segment.speaker}（未含喚醒詞，ASR ${asrMs}ms）：「${wake.text}」`);
      }
      // 若先前有人因等這段 ASR 而暫緩送出，現在已無其他進行中語音則提早送出
      if (
        state.pendingUtterances.length > 0 &&
        !state.activeTurn &&
        !this.hasOtherSpeechInProgress(segment.guildId, state)
      ) {
        this.clearCoalesceTimer(state);
        await this.flushPending(segment.guildId);
      }
      return;
    }

    const utterance: VoiceUtterance = {
      speechId: segment.speechId,
      guildId: segment.guildId,
      channelId: segment.channelId,
      userId: segment.userId,
      speaker: segment.speaker,
      text: wake.text,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      asrMs,
    };

    if (state.activeTurn) {
      const sameSpeaker = state.activeTurn.userIds.has(segment.userId);
      const explicitInterrupt = isExplicitInterrupt(wake.text, this.wakeWords, this.interruptWords);
      if (sameSpeaker || explicitInterrupt) {
        // 同一發話者改口或有人明確喚醒／叫停：立刻中止舊生成與舊播音，優先回應最新這句
        this.cancelGuild(segment.guildId);
        this.enqueuePending(state, utterance);
        if (this.hasOtherSpeechInProgress(segment.guildId, state)) {
          this.scheduleCoalesceFlush(segment.guildId, state);
          return;
        }
        await this.flushPending(segment.guildId);
        return;
      }

      // 其他人在大肥魚講話時順口搭話（未喊喚醒詞或打斷詞）：不硬切斷，先收進下一批排隊
      this.enqueuePending(state, utterance);
      this.log(`收錄 ${segment.speaker} 的發言，待本輪說完後接續回應：「${wake.text}」`);
      return;
    }

    // 目前閒置：加入待送批次；沒其他人正在說話／辨識就 0ms 立刻送出，否則最多等 multiSpeakerCoalesceMs 合併
    this.enqueuePending(state, utterance);
    if (this.hasOtherSpeechInProgress(segment.guildId, state)) {
      this.scheduleCoalesceFlush(segment.guildId, state);
      return;
    }
    this.clearCoalesceTimer(state);
    await this.flushPending(segment.guildId);
  }

  private async flushPending(guildId: string): Promise<void> {
    const { tts, replier, voice } = this.options;
    const state = this.getState(guildId);
    this.clearCoalesceTimer(state);
    if (state.activeTurn || state.pendingUtterances.length === 0) return;

    const batchItems = state.pendingUtterances.splice(0, state.pendingUtterances.length);
    const batch = formatVoiceBatchPrompt(batchItems);
    const ids = batchItems.flatMap(item => item.speechId ? ["#" + item.speechId] : []);
    const trace = ids.length ? ids.join(",") + " " : "";
    const lastEnd = Math.max(...batchItems.map(item => item.endedAt));
    const { gen, signal, turn } = this.startNewGeneration(guildId, batch.userIds);

    this.options.onOverlayEvent?.({
      state: "thinking",
      speaker: batch.overlaySpeaker,
      userText: batch.overlayUserText,
      replyText: "",
      guildId,
      channelId: batch.channelId,
    });

    const owner = batchItems[0]!;
    const songs = state.songs;
    const action = batch.userIds.size === 1 && batchItems.every(item => item.channelId === owner.channelId)
      ? songs?.action(owner, batch.combinedText) : undefined;
    if (songs && action && tts) {
      turn.singing = true;
      const show = (replyText: string, mode: "speaking" | "thinking",
        heard = { speaker: batch.overlaySpeaker, userText: batch.overlayUserText }) => {
        this.options.onOverlayEvent?.({ state: mode, ...heard, replyText, guildId, channelId: batch.channelId });
      };
      const request = action.kind === "sing" ? songRequest(action.song.title, batch.overlaySpeaker) : undefined;
      const say = async (text: string, taggedText = text) => {
        const pcm = await tts.synthesizeToPcm48k(tts.speechLangTags ? taggedText : text, { signal });
        if (signal.aborted) return false;
        show(text, "speaking");
        return voice.playPcmAndWait(guildId, pcm, signal);
      };
      try {
        let renderStart = 0;
        const announce = async (text: string, taggedText?: string) => {
          const ok = await say(text, taggedText);
          if (ok && !signal.aborted && action.kind === "sing") {
            show("正在準備伴奏和歌聲…", "thinking", request);
            renderStart = Date.now();
          }
          return ok;
        };
        await songs.perform(action, owner, signal, announce, async (title, pcm) => {
          this.log("Giant + RVC C 歌曲準備耗時 " + (Date.now() - renderStart) + " ms");
          show("♪ " + title, "speaking", { speaker: "", userText: "" });
          try {
            await voice.playPcmAndWait(guildId, pcm, signal, this.options.stagePlayerEnabled ? playback => {
              turn.voiceSong = {
                videoId: action.kind === "sing" && "videoId" in action.song ? action.song.videoId : undefined,
                id: randomUUID(), title, owner: owner.userId, channel: owner.channelId, bytes: pcm.length, playback,
              };
            } : undefined);
          } finally {
            turn.voiceSong = undefined;
          }
        }, (stage, eta, retryAt) => {
          if (signal.aborted) return;
          const status = preparingText(stage, eta, retryAt);
          this.log("唱歌 " + status);
          show(status, "thinking", request);
        });
      } catch (error) {
        if (!signal.aborted) {
          this.log("點歌或轉唱失敗，已結束本次請求。");
          await say(songMessage(error) ?? "這次沒辦法準備好這首歌，等一下再試吧。").catch(() => false);
        }
      } finally {
        if (!signal.aborted) this.options.onOverlayEvent?.({ state: "idle", guildId, channelId: batch.channelId });
        this.finishTurnAndContinue(guildId, state, gen);
      }
      return;
    }

    // 會自行依語系標記分段的 Provider（fish-rvc、gpt-sovits）：請主模型輸出 [ja]／[en] 標記
    const useSpeechLangTags = tts?.speechLangTags === true;
    // 可切換情緒的 Provider（目前是有設定 TTS_GSV_EMOTIONS 的 gpt-sovits）：請主模型用 [tone:名稱] 標出語氣
    const speechEmotions = tts?.speechEmotions ?? [];
    const useTaggedReply = useSpeechLangTags || speechEmotions.length > 0;
    const llmStart = Date.now();
    let answer: string;
    let taggedAnswer: string | undefined;
    const synthOptions = (sentence: TaggedSpokenSentence): { signal: AbortSignal; emotion?: string } =>
      sentence.emotion ? { signal, emotion: sentence.emotion } : { signal };
    let early: { prefix: string; sentence: TaggedSpokenSentence; playback: Promise<boolean>; ready: number; start: number } | undefined;
    const preview = (text: string) => {
      if (!tts || early || signal.aborted) return;
      const first = firstPlayableSpeech(stripLeadingMoodTags(text), speechEmotions);
      if (!first) return;
      const { prefix, sentence } = first;
      const start = Date.now();
      const playback = tts.synthesizeToPcm48k(sentence.ttsInput, synthOptions(sentence)).then(pcm => {
        if (this.isStale(guildId, gen, signal)) return false;
        early!.ready = Date.now();
        this.options.onOverlayEvent?.({
          state: "speaking", speaker: batch.overlaySpeaker, userText: batch.overlayUserText,
          replyText: sentence.displayText, guildId, channelId: batch.channelId,
        });
        return voice.playPcmAndWait(guildId, pcm, signal);
      });
      early = { prefix, sentence, playback, ready: 0, start };
      void playback.catch(() => undefined);
    };
    try {
      // 取用任何脈絡之前先記下逐字稿世代：在佇列等待期間若有 /reset、記憶或人設指令，引擎就不提交這一輪。
      const transcriptEpoch = replier.getTranscriptEpoch?.();
      const guildPersonaSection = this.options.getGuildPersonaSection?.(guildId);
      const ambient = this.consumeAmbientNote(state);
      const textBridge = this.options.getRecentTextContext?.(guildId, batch.combinedText) ?? {};
      const isPart = (part: string | undefined): part is string => Boolean(part);
      const activityContext = this.options.getActivityContext?.(guildId, batch.channelId);
      const langTagSection = useSpeechLangTags ? SPEECH_LANG_TAG_PROMPT_SECTION : undefined;
      // 語氣標記指引只由 Provider 的情緒清單決定，跨輪不變，與語系標記指引一樣放在 system 的固定段落。
      const emotionTagSection = buildSpeechEmotionPromptSection(speechEmotions);
      const cacheLayout = this.options.promptCacheLayout ?? true;
      // 各段獨立計算預算。快取友善配置：system 只放固定段落（語音辨識提醒在最前），
      // 每輪變動的旁聽／文字銜接／活動感知放「本輪脈絡」，單人／多人風格指示固定放最後、緊貼生成位置。
      // 舊配置（回退）：全部依原順序放 extraSystemPrompt。
      const extraSystemPrompt = (
        cacheLayout
          ? [VOICE_ASR_NOTE, guildPersonaSection, langTagSection, emotionTagSection]
          : [
              VOICE_ASR_NOTE,
              guildPersonaSection,
              ambient?.note,
              textBridge.systemNote,
              activityContext,
              langTagSection,
              emotionTagSection,
              batch.styleInstruction,
            ]
      ).filter(isPart);
      // 旁聽內容與文字頻道近況是「這一輪剛發生的事」：有內容就送、沒有也不必撤回（always）；
      // 成員活動狀態只在文字有變時重送。
      const turnContext = cacheLayout
        ? [
            { key: "語音旁聽內容", text: ambient?.note, always: true },
            { key: "文字頻道近況", text: textBridge.systemNote, always: true },
            { key: "成員活動狀態", text: activityContext },
          ].filter((section) => Boolean(section.text))
        : [];
      // 本輪模型看得到的人名：發話者、旁聽背景與文字頻道銜接的作者（大肥魚自己的名字由 unwrapSpeakerBrackets 預設加入）
      const knownNames = [
        ...batch.speakerNames,
        ...(ambient?.speakers ?? []),
        ...(textBridge.speakers ?? []).map(voiceSpeakerName),
      ];
      const preferences = this.options.workingMemory && this.options.memoryChannels
        ? await voicePreferences(this.options.workingMemory, this.options.memoryChannels, guildId, batch.channelId, batch.userIds)
        : {};
      signal.throwIfAborted();
      answer = await replier.reply(
        `voice:${batch.channelId}`,
        batch.userPrompt,
        batch.replySpeaker,
        {
          ...preferences,
          moodOwner: batch.userIds.size === 1 ? owner.userId : null,
          priority: "high",
          ...(tts && useTaggedReply ? { stream: { signal, preview } } : {}),
          ...(transcriptEpoch !== undefined ? { transcriptEpoch } : {}),
          extraSystemPrompt,
          ...(turnContext.length > 0 ? { turnContext } : {}),
          ...(cacheLayout
            ? { turnContextTail: [{ key: "語音回覆風格", text: batch.styleInstruction, always: true }] }
            : {}),
          ...(batch.userTurns ? { userTurns: batch.userTurns } : {}),
          onRawReply: (raw) => unwrapSpeakerBrackets(raw, knownNames),
          ...(textBridge.images && textBridge.images.length > 0 ? { images: textBridge.images } : {}),
          ...(useTaggedReply
            ? {
                onFormattedReply: (formatted) => {
                  taggedAnswer = formatted;
                },
              }
            : {}),
        },
      );
    } catch (error) {
      if (!this.isStale(guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle", guildId, channelId: batch.channelId });
        if (early) {
          state.abortController?.abort();
          voice.stopPlayback(guildId);
        }
        this.log(`語音回覆生成失敗：${error instanceof Error ? error.message : String(error)}`);
      }
      this.finishTurnAndContinue(guildId, state, gen);
      return;
    }
    const llmMs = Date.now() - llmStart;

    if (this.isStale(guildId, gen, signal)) {
      this.log(`丟棄過期語音回覆（已有新提問或已中止）：「${answer.slice(0, 30)}」`);
      this.finishTurnAndContinue(guildId, state, gen);
      return;
    }

    // 本機多語 TTS（fish-rvc、gpt-sovits）推論時間與句長近似線性相關，縮短單句切分上限以壓低首音等待時間，並保留語系標記給 TTS
    // 語氣標記在這裡解析成每一句的 emotion 並從文字剝除；沒有宣告情緒的 Provider 拿到的句子不會帶 emotion。
    const tagged = taggedAnswer ?? answer;
    // 只在已送交合成的首段後補分界，整段一起解析以延續語氣，後文保留原有句數額度。
    const split = early && tagged.startsWith(early.prefix) && !/[。！？!?\n]$/u.test(early.prefix)
      ? early.prefix.length : 0;
    const spoken = split ? tagged.slice(0, split) + "\n" + tagged.slice(split) : tagged;
    const spokenSentences: TaggedSpokenSentence[] = useTaggedReply
      ? splitTaggedSpeechSentences(spoken, 45, speechEmotions).slice(0, MAX_SPOKEN_SENTENCES + (split ? 1 : 0))
      : splitSpeechSentences(answer, 90)
          .slice(0, MAX_SPOKEN_SENTENCES)
          .map((s) => ({ displayText: s, ttsInput: s }));
    if (!tts || spokenSentences.length === 0) {
      this.options.onOverlayEvent?.({
        state: "idle",
        speaker: batch.overlaySpeaker,
        userText: batch.overlayUserText,
        replyText: answer,
        guildId,
        channelId: batch.channelId,
      });
      this.log(
        `${trace}${batch.speakerLabel}：「${batch.logUserText}」→「${answer}」（ASR ${batch.maxAsrMs}ms｜LLM ${llmMs}ms｜未啟用 TTS）`,
      );
      this.finishTurnAndContinue(guildId, state, gen);
      return;
    }

    // 按句合成與播放：播放第 i 句的同時在背景預合成第 i+1 句，縮短句間停頓
    let firstTtsMs = 0;
    let nextPcmPromise: Promise<Buffer> | null = null;

    try {
      for (let i = 0; i < spokenSentences.length; i++) {
        if (this.isStale(guildId, gen, signal)) return;
        const currentSentence = spokenSentences[i]!;
        if (i === 0 && early) {
          const first = early;
          if (first.sentence.ttsInput === currentSentence.ttsInput && first.sentence.emotion === currentSentence.emotion) {
            const second = spokenSentences[1];
            if (second) {
              nextPcmPromise = tts.synthesizeToPcm48k(second.ttsInput, synthOptions(second));
              void nextPcmPromise.catch(() => undefined);
            }
            if (!await first.playback || this.isStale(guildId, gen, signal)) return;
            this.log(`${trace}${batch.speakerLabel}：「${batch.logUserText}」→「${answer}」（ASR ${batch.maxAsrMs}ms｜LLM首句 ${first.start - llmStart}ms｜LLM全段 ${llmMs}ms｜TTS首句 ${first.ready - first.start}ms｜最後收音結束至首句就緒 ${first.ready - lastEnd}ms）`);
            continue;
          }
          if (!await first.playback || this.isStale(guildId, gen, signal)) return;
          // 完稿若只修正語氣或語系，不重播已經聽過的文字。
          if (first.sentence.displayText === currentSentence.displayText) continue;
        }
        const ttsStart = Date.now();
        const pcm = nextPcmPromise
          ? await nextPcmPromise
          : await tts.synthesizeToPcm48k(currentSentence.ttsInput, synthOptions(currentSentence));
        nextPcmPromise = null;

        if (i === 0) {
          firstTtsMs = Date.now() - ttsStart;
          const totalFirstAudioMs = Date.now() - lastEnd;
          this.log(
            `${trace}${batch.speakerLabel}：「${batch.logUserText}」→「${answer}」（ASR ${batch.maxAsrMs}ms｜LLM ${llmMs}ms｜TTS首句 ${firstTtsMs}ms｜最後收音結束至首句就緒 ${totalFirstAudioMs}ms）`,
          );
        }

        if (this.isStale(guildId, gen, signal)) return;

        // 預先合成下一句，減少句間空檔（若插話中止則靜默吸收，避免成為未處理拒絕）
        const upcoming = spokenSentences[i + 1];
        if (upcoming) {
          nextPcmPromise = tts.synthesizeToPcm48k(upcoming.ttsInput, synthOptions(upcoming)).catch((err) => {
            if (signal.aborted || isAbortError(err)) return Buffer.alloc(0);
            throw err;
          });
          void nextPcmPromise.catch(() => undefined);
        }

        this.options.onOverlayEvent?.({
          state: "speaking",
          speaker: batch.overlaySpeaker,
          userText: batch.overlayUserText,
          replyText: currentSentence.displayText,
          guildId,
          channelId: batch.channelId,
        });
        const played = await voice.playPcmAndWait(guildId, pcm, signal);
        if (!played || this.isStale(guildId, gen, signal)) return;
      }
      if (!this.isStale(guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle", guildId, channelId: batch.channelId });
      }
    } catch (error) {
      if (!isAbortError(error) && !this.isStale(guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle", guildId, channelId: batch.channelId });
        this.log(`語音合成或播放失敗：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      // 若提前中止離開迴圈，確保尚未取用的背景預合成不會觸發 unhandledRejection
      nextPcmPromise?.catch(() => undefined);
      this.finishTurnAndContinue(guildId, state, gen);
    }
  }

  private finishTurnAndContinue(guildId: string, state: GuildTurnState, gen: number): void {
    if (state.activeTurn?.gen === gen) {
      state.activeTurn = null;
    }
    if (state.activeTurn !== null || state.pendingUtterances.length === 0) return;

    if (this.hasOtherSpeechInProgress(guildId, state)) {
      this.scheduleCoalesceFlush(guildId, state);
    } else {
      void this.flushPending(guildId);
    }
  }

  /** 背景預熱常駐 TTS 模型（例如加入語音頻道時先行載入，不阻斷互動流程）。 */
  warmUpTts(): void {
    const tts = this.options.tts;
    if (!tts?.warmUp) return;
    void tts.warmUp().catch((error: unknown) => {
      this.log(`TTS 背景預熱失敗：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** 在目前語音頻道輪流或指定試聽中文聲線（可隨時以 /stop 中止；單一聲線異常時略過不中斷整輪）。 */
  async previewVoices(
    guildId: string,
    selectedVoiceId?: string,
  ): Promise<{ played: string[]; failed: string[] }> {
    const { tts, voice } = this.options;
    if (!tts) {
      throw new Error("TTS 語音合成目前已停用。");
    }
    if (!voice.getStatus(guildId)) {
      throw new Error("大肥魚目前不在語音頻道裡，請先使用 `/join`。");
    }

    const list =
      tts.previewLabel && !selectedVoiceId
        ? [
            {
              id: tts.defaultVoice,
              label: tts.previewLabel,
              sample: "你好，我是大肥魚。Hello, nice to meet you. こんにちは。",
            },
          ]
        : (() => {
            const targets = selectedVoiceId
              ? TAIWAN_PREVIEW_VOICES.filter((v) => v.id === selectedVoiceId)
              : [...TAIWAN_PREVIEW_VOICES];
            return targets.length > 0
              ? targets
              : [
                  {
                    id: selectedVoiceId!,
                    label: selectedVoiceId!,
                    sample: "哈囉，這是你指定聲線的大肥魚測試語音。",
                  },
                ];
          })();

    this.cancelGuild(guildId);
    const { gen, signal } = this.startNewGeneration(guildId, new Set());
    const played: string[] = [];
    const failed: string[] = [];

    try {
      for (const item of list) {
        if (this.isStale(guildId, gen, signal)) break;
        try {
          const pcm = await tts.synthesizeToPcm48k(item.sample, { voice: item.id, signal });
          if (this.isStale(guildId, gen, signal)) break;
          const ok = await voice.playPcmAndWait(guildId, pcm, signal);
          if (!ok) break;
          played.push(`${item.label}（\`${item.id}\`）`);
        } catch (error) {
          if (isAbortError(error)) break;
          this.log(`試聽聲線 ${item.id} 失敗：${error instanceof Error ? error.message : String(error)}`);
          failed.push(`${item.label}（\`${item.id}\`）`);
        }
      }
    } finally {
      const state = this.getState(guildId);
      if (state.activeTurn?.gen === gen) {
        state.activeTurn = null;
      }
    }
    return { played, failed };
  }
}
