import type { AsrProvider } from "./asr.js";
import type { Replier } from "./chat.js";
import type { OverlayUpdate } from "./overlay.js";
import { TAIWAN_PREVIEW_VOICES, splitSpeechSentences, type TtsProvider } from "./tts.js";
import type { VoiceController, VoiceSegment } from "./voice.js";

const MIN_TRANSCRIPT_CHARS = 2;
const MAX_SPOKEN_SENTENCES = 5;
const VOICE_STYLE_PREFIX =
  "（語音頻道對話中，請用 1 到 2 句自然台灣口語簡短直接回答，不超過 80 字，不要條列、不要附網址）";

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

export interface VoiceChatPipelineOptions {
  voice: VoiceController;
  replier: Replier;
  asr: AsrProvider | null;
  tts: TtsProvider | null;
  wakeWords?: readonly string[];
  onOverlayEvent?: (event: OverlayUpdate) => void;
  getGuildPersonaSection?: (guildId: string) => string | undefined;
  onLog?: (message: string) => void;
}

interface GuildTurnState {
  generation: number;
  abortController: AbortController | null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

/**
 * 中文雙向語音閉環控制器：
 * 收音片段 → ASR 辨識 → 喚醒判斷 → 插話中止舊生成 → LLM 簡短口語回覆 → 按句 TTS 合成與播放。
 */
export class VoiceChatPipeline {
  private readonly guildStates = new Map<string, GuildTurnState>();
  private readonly wakeWords: readonly string[];

  constructor(private readonly options: VoiceChatPipelineOptions) {
    this.wakeWords = (options.wakeWords ?? []).map((w) => w.trim()).filter(Boolean);
  }

  private log(message: string): void {
    if (this.options.onLog) this.options.onLog(message);
    else console.log(`[voice-chat] ${message}`);
  }

  private getState(guildId: string): GuildTurnState {
    let state = this.guildStates.get(guildId);
    if (!state) {
      state = { generation: 0, abortController: null };
      this.guildStates.set(guildId, state);
    }
    return state;
  }

  /** 立即中止該伺服器進行中的生成、TTS 合成與語音播放（供 /stop、/leave 或插話呼叫）。 */
  cancelGuild(guildId: string): void {
    const state = this.getState(guildId);
    state.generation += 1;
    if (state.abortController) {
      state.abortController.abort();
      state.abortController = null;
    }
    this.options.voice.stopPlayback(guildId);
    this.options.onOverlayEvent?.({ state: "idle" });
  }

  private startNewGeneration(guildId: string): { gen: number; signal: AbortSignal } {
    this.cancelGuild(guildId);
    const state = this.getState(guildId);
    const controller = new AbortController();
    state.abortController = controller;
    return { gen: state.generation, signal: controller.signal };
  }

  private isStale(guildId: string, gen: number, signal: AbortSignal): boolean {
    return signal.aborted || this.getState(guildId).generation !== gen;
  }

  /** 處理單段收音：辨識 → 判斷觸發 → 打斷舊句 → 產生回覆 → 按句播音。 */
  async handleSpeechSegment(segment: VoiceSegment): Promise<void> {
    const { asr, tts, replier, voice } = this.options;
    if (!asr) return;

    const asrStart = Date.now();
    let transcript: string;
    try {
      transcript = await asr.transcribe(segment.pcm48kStereo);
    } catch (error) {
      this.log(`語音辨識失敗：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const asrMs = Date.now() - asrStart;

    const wake = matchWakeWord(transcript, this.wakeWords);
    if (!wake.matched) {
      if (wake.text) {
        this.log(`略過 ${segment.speaker}（未含喚醒詞，ASR ${asrMs}ms）：「${wake.text}」`);
      }
      return;
    }

    // 確認為有效語音提問：立即中止舊播放與舊生成，改回應最新問題
    const { gen, signal } = this.startNewGeneration(segment.guildId);
    this.options.onOverlayEvent?.({
      state: "thinking",
      speaker: segment.speaker,
      userText: wake.text,
      replyText: "",
    });
    const llmStart = Date.now();
    let answer: string;
    try {
      const guildPersonaSection = this.options.getGuildPersonaSection?.(segment.guildId);
      answer = await replier.reply(
        `voice:${segment.channelId}`,
        `${VOICE_STYLE_PREFIX}\n${wake.text}`,
        segment.speaker,
        guildPersonaSection ? { extraSystemPrompt: guildPersonaSection } : undefined,
      );
    } catch (error) {
      if (!this.isStale(segment.guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle" });
        this.log(`語音回覆生成失敗：${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    const llmMs = Date.now() - llmStart;

    if (this.isStale(segment.guildId, gen, signal)) {
      this.log(`丟棄過期語音回覆（已有新提問或已中止）：「${answer.slice(0, 30)}」`);
      return;
    }

    const sentences = splitSpeechSentences(answer).slice(0, MAX_SPOKEN_SENTENCES);
    if (!tts || sentences.length === 0) {
      this.options.onOverlayEvent?.({
        state: "idle",
        speaker: segment.speaker,
        userText: wake.text,
        replyText: answer,
      });
      this.log(
        `${segment.speaker}：「${wake.text}」→「${answer}」（ASR ${asrMs}ms｜LLM ${llmMs}ms｜未啟用 TTS）`,
      );
      return;
    }

    // 按句合成與播放：播放第 i 句的同時在背景預合成第 i+1 句，縮短句間停頓
    let firstTtsMs = 0;
    let nextPcmPromise: Promise<Buffer> | null = null;

    try {
      for (let i = 0; i < sentences.length; i++) {
        if (this.isStale(segment.guildId, gen, signal)) return;
        const currentSentence = sentences[i]!;
        const ttsStart = Date.now();
        const pcm = nextPcmPromise
          ? await nextPcmPromise
          : await tts.synthesizeToPcm48k(currentSentence, { signal });
        nextPcmPromise = null;

        if (i === 0) {
          firstTtsMs = Date.now() - ttsStart;
          const totalFirstAudioMs = asrMs + llmMs + firstTtsMs;
          this.log(
            `${segment.speaker}：「${wake.text}」→「${answer}」（ASR ${asrMs}ms｜LLM ${llmMs}ms｜TTS首句 ${firstTtsMs}ms｜首音合計 ${totalFirstAudioMs}ms）`,
          );
        }

        if (this.isStale(segment.guildId, gen, signal)) return;

        // 預先合成下一句，減少句間空檔（若插話中止則靜默吸收，避免成為未處理拒絕）
        const upcoming = sentences[i + 1];
        if (upcoming) {
          nextPcmPromise = tts.synthesizeToPcm48k(upcoming, { signal }).catch((err) => {
            if (signal.aborted || isAbortError(err)) return Buffer.alloc(0);
            throw err;
          });
        }

        this.options.onOverlayEvent?.({
          state: "speaking",
          speaker: segment.speaker,
          userText: wake.text,
          replyText: currentSentence,
        });
        const played = await voice.playPcmAndWait(segment.guildId, pcm, signal);
        if (!played || this.isStale(segment.guildId, gen, signal)) return;
      }
      if (!this.isStale(segment.guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle" });
      }
    } catch (error) {
      if (!isAbortError(error) && !this.isStale(segment.guildId, gen, signal)) {
        this.options.onOverlayEvent?.({ state: "idle" });
        this.log(`語音合成或播放失敗：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      // 若提前中止離開迴圈，確保尚未取用的背景預合成不會觸發 unhandledRejection
      nextPcmPromise?.catch(() => undefined);
    }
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

    const targets = selectedVoiceId
      ? TAIWAN_PREVIEW_VOICES.filter((v) => v.id === selectedVoiceId)
      : [...TAIWAN_PREVIEW_VOICES];
    const list =
      targets.length > 0
        ? targets
        : [{ id: selectedVoiceId!, label: selectedVoiceId!, sample: "哈囉，這是你指定聲線的大肥魚測試語音。" }];

    const { gen, signal } = this.startNewGeneration(guildId);
    const played: string[] = [];
    const failed: string[] = [];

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
    return { played, failed };
  }
}
