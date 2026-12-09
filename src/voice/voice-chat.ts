import type { AsrProvider } from "./asr.js";
import type { Replier } from "../core/chat.js";
import type { VoiceTextBridgeContext } from "../discord/liveness.js";
import type { OverlayUpdate } from "../live2d/overlay.js";
import {
  SPEECH_LANG_TAG_PROMPT_SECTION,
  splitTaggedSpeechSentences,
} from "./multilingual-tts.js";
import { TAIWAN_PREVIEW_VOICES, splitSpeechSentences, type TtsProvider } from "./tts.js";
import type { VoiceController, VoiceSegment } from "./voice.js";

const MIN_TRANSCRIPT_CHARS = 2;
const MAX_SPOKEN_SENTENCES = 5;
const DEFAULT_MULTI_SPEAKER_COALESCE_MS = 800;
const DEFAULT_AMBIENT_TTL_MS = 2 * 60 * 1000;
const MAX_AMBIENT_ENTRIES = 6;
const MAX_PENDING_UTTERANCES = 8;

const VOICE_STYLE_PREFIX =
  "（語音頻道對話中，請用 1 到 2 句自然台灣口語直接回答，不超過 80 字，不要條列、不要附網址，也不要複誦對方台詞或加上 [名字：...] 標記）";
const VOICE_MULTI_STYLE_PREFIX =
  "（語音頻道多人對話中，請一次自然回應大家剛才說的話，用 1 到 3 句台灣口語簡短回答，不超過 100 字，點出名字讓大家知道你在回誰，不要條列、不要附網址，也不要加上 [名字：...] 標記）";

export const DEFAULT_VOICE_INTERRUPT_WORDS: readonly string[] = [
  "大肥魚",
  "肥魚",
  "等一下",
  "停一下",
  "先停",
  "別說了",
  "安靜",
];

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
  if (Array.from(cleaned).length < MIN_TRANSCRIPT_CHARS) {
    return { matched: false, text: cleaned };
  }
  if (wakeWords.length === 0) {
    return { matched: true, text: cleaned };
  }
  const lower = cleaned.toLowerCase();
  const matched = wakeWords.some((word) => word.length > 0 && lower.includes(word.toLowerCase()));
  return { matched, text: cleaned };
}

/** 判斷這句話是否屬於明確打斷（命中喚醒詞或打斷關鍵字，例如叫名字、等一下、停一下）。 */
export function isExplicitInterrupt(
  transcript: string,
  wakeWords: readonly string[],
  interruptWords: readonly string[] = DEFAULT_VOICE_INTERRUPT_WORDS,
): boolean {
  const lower = transcript.trim().toLowerCase();
  if (!lower) return false;
  if (wakeWords.some((word) => word.length > 0 && lower.includes(word.toLowerCase()))) {
    return true;
  }
  return interruptWords.some((word) => word.length > 0 && lower.includes(word.toLowerCase()));
}

export interface VoiceUtterance {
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
  speakerLabel: string;
  userPrompt: string;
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

  if (sorted.length === 1) {
    const only = sorted[0]!;
    return {
      channelId,
      speakerLabel: only.speaker,
      userPrompt: `${VOICE_STYLE_PREFIX}\n${only.text}`,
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

  const lines = sorted.map((u) => `[${u.speaker}]: ${u.text}`);
  const combinedText = lines.join("\n");
  const isMultiUser = userIds.size > 1;
  const prefix = isMultiUser ? VOICE_MULTI_STYLE_PREFIX : VOICE_STYLE_PREFIX;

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
    userPrompt: `${prefix}\n${combinedText}`,
    overlaySpeaker,
    overlayUserText,
    logUserText,
    combinedText,
    userIds,
    maxAsrMs,
  };
}

export interface VoiceChatPipelineOptions {
  voice: VoiceController;
  replier: Replier;
  asr: AsrProvider | null;
  tts: TtsProvider | null;
  wakeWords?: readonly string[];
  /** 多人同時講話或有其他 ASR 正在執行時的聚合等待上限（毫秒，預設 800；單人無其他人講話時為 0）。 */
  multiSpeakerCoalesceMs?: number;
  /** 未命中喚醒詞的旁聽對話保留時間（毫秒，預設 2 分鐘，純記憶體）。 */
  ambientTtlMs?: number;
  /** 大肥魚正在回覆時，其他成員說出這些詞會立即打斷（預設含名字與停一下／等一下）。 */
  interruptWords?: readonly string[];
  now?: () => number;
  onOverlayEvent?: (event: OverlayUpdate) => void;
  getGuildPersonaSection?: (guildId: string) => string | undefined;
  getActivityContext?: (guildId: string, channelId: string) => string | undefined;
  /** 取得同伺服器剛才文字頻道的近期對話與暫存貼圖脈絡（選填）。 */
  getRecentTextContext?: (guildId: string, voiceText: string) => VoiceTextBridgeContext;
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
}

interface GuildTurnState {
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

  private consumeAmbientNote(state: GuildTurnState): string | undefined {
    const now = this.now();
    this.pruneAmbient(state, now);
    if (state.ambient.length === 0) return undefined;
    const sorted = [...state.ambient].sort((a, b) => a.startedAt - b.startedAt);
    state.ambient = [];
    const lines = sorted.map((item) => `- ${item.speaker}：${item.text}`);
    return (
      "【剛才語音頻道大家聊到的背景（僅供銜接話題，未對你說的話不必逐句回應）】\n" +
      lines.join("\n")
    );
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
    this.clearCoalesceTimer(state);
    state.pendingUtterances = [];
    state.generation += 1;
    state.activeTurn = null;
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    this.options.voice.stopPlayback(guildId);
    this.options.onOverlayEvent?.({ state: "idle", guildId });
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
  ): { gen: number; signal: AbortSignal } {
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
    return { gen: state.generation, signal: controller.signal };
  }

  private isStale(guildId: string, gen: number, signal: AbortSignal): boolean {
    return signal.aborted || this.getState(guildId).generation !== gen;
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
      transcript = await asr.transcribe(segment.pcm48kStereo);
    } catch (error) {
      this.log(`語音辨識失敗：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      state.inFlightAsrCount = Math.max(0, state.inFlightAsrCount - 1);
    }
    const asrMs = Date.now() - asrStart;

    const wake = matchWakeWord(transcript, this.wakeWords);
    if (!wake.matched) {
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
    const { gen, signal } = this.startNewGeneration(guildId, batch.userIds);

    this.options.onOverlayEvent?.({
      state: "thinking",
      speaker: batch.overlaySpeaker,
      userText: batch.overlayUserText,
      replyText: "",
      guildId,
      channelId: batch.channelId,
    });

    const useFishRvcLangTags = tts?.name === "fish-rvc";
    const llmStart = Date.now();
    let answer: string;
    let taggedAnswer: string | undefined;
    try {
      const guildPersonaSection = this.options.getGuildPersonaSection?.(guildId);
      const ambientNote = this.consumeAmbientNote(state);
      const textBridge = this.options.getRecentTextContext?.(guildId, batch.combinedText) ?? {};
      const extraSystemPrompt =
        [
          guildPersonaSection,
          ambientNote,
          textBridge.systemNote,
          this.options.getActivityContext?.(guildId, batch.channelId),
          useFishRvcLangTags ? SPEECH_LANG_TAG_PROMPT_SECTION : undefined,
        ]
          .filter(Boolean)
          .join("\n\n") || undefined;
      answer = await replier.reply(
        `voice:${batch.channelId}`,
        batch.userPrompt,
        batch.speakerLabel,
        {
          priority: "high",
          ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
          ...(textBridge.images && textBridge.images.length > 0 ? { images: textBridge.images } : {}),
          ...(useFishRvcLangTags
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

    // fish-rvc 推論時間與句長近似線性相關，縮短單句切分上限以壓低首音等待時間，並保留語系標記給 TTS
    const spokenSentences = useFishRvcLangTags
      ? splitTaggedSpeechSentences(taggedAnswer ?? answer, 45).slice(0, MAX_SPOKEN_SENTENCES)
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
        `${batch.speakerLabel}：「${batch.logUserText}」→「${answer}」（ASR ${batch.maxAsrMs}ms｜LLM ${llmMs}ms｜未啟用 TTS）`,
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
        const ttsStart = Date.now();
        const pcm = nextPcmPromise
          ? await nextPcmPromise
          : await tts.synthesizeToPcm48k(currentSentence.ttsInput, { signal });
        nextPcmPromise = null;

        if (i === 0) {
          firstTtsMs = Date.now() - ttsStart;
          const totalFirstAudioMs = batch.maxAsrMs + llmMs + firstTtsMs;
          this.log(
            `${batch.speakerLabel}：「${batch.logUserText}」→「${answer}」（ASR ${batch.maxAsrMs}ms｜LLM ${llmMs}ms｜TTS首句 ${firstTtsMs}ms｜首音合計 ${totalFirstAudioMs}ms）`,
          );
        }

        if (this.isStale(guildId, gen, signal)) return;

        // 預先合成下一句，減少句間空檔（若插話中止則靜默吸收，避免成為未處理拒絕）
        const upcoming = spokenSentences[i + 1];
        if (upcoming) {
          nextPcmPromise = tts.synthesizeToPcm48k(upcoming.ttsInput, { signal }).catch((err) => {
            if (signal.aborted || isAbortError(err)) return Buffer.alloc(0);
            throw err;
          });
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
      tts.name === "fish-rvc" && !selectedVoiceId
        ? [
            {
              id: tts.defaultVoice,
              label: "大肥魚多語一致聲線（Fish Speech → RVC）",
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
