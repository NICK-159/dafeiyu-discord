import { vocalAt } from "./vocal-envelope.js";
import { lyricsAt, type LyricLine } from "./song-lyrics.js";
import { performanceAt, type SongPerformance } from "./song-performance.js";
import { Readable } from "node:stream";
import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from "@discordjs/voice";
import { PermissionFlagsBits, type VoiceBasedChannel, type VoiceState } from "discord.js";
import { detectorPool, SpeechEndpoint } from "./endpoint.js";
import prism from "prism-media";

export const PCM_SAMPLE_RATE = 48000;
export const PCM_CHANNELS = 2;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_BYTES_PER_SECOND = PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;

const CONNECT_TIMEOUT_MS = 15000;
const RECONNECT_GRACE_MS = 5000;
const MIN_SPEECH_DURATION_MS = 250;
/** 單幀 20ms PCM（960 frames × 2ch × 2 bytes = 3840 bytes），對應 Discord Opus 幀長。 */
export const PCM_FRAME_BYTES = 960 * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;
const DEFAULT_FADE_IN_MS = 5;
const DEFAULT_NORMAL_FADE_OUT_MS = 8;
const DEFAULT_INTERRUPT_FADE_OUT_MS = 60;
const DEFAULT_TRAILING_SILENCE_FRAMES = 3; // 60ms 純靜音收尾，避免 Discord Opus PLC 卡住爆音
const PCM_FRAME_MS = 20;
// 跳轉會在大音量中途換新 Opus 編碼器，接收端解碼器卻留著舊狀態，首幀可能解出滿刻度。先送一幀數位靜音讓兩端狀態一致。
const SEEKABLE_LEADING_SILENCE_FRAMES = 1;

export interface VoiceSegment {
  guildId: string;
  channelId: string;
  userId: string;
  speaker: string;
  /** 48kHz / 16-bit signed LE / stereo PCM（只存在記憶體，預設不保存原始錄音檔）。 */
  speechId?: number;
  liveTranscript?: Promise<string>;
  pcm48kStereo: Buffer;
  durationMs: number;
  startedAt: number;
  endedAt: number;
}

export interface VoiceGuildStatus {
  guildId: string;
  channelId: string;
  channelName: string;
  connected: boolean;
  listening: boolean;
  playing: boolean;
  daveEnabled: boolean;
}

export interface VoiceHooks {
  beginSpeech?: (guildId: string, channelId: string) => import("./gemini-live.js").LiveSpeech;
  onSpeechSegment?: (segment: VoiceSegment) => void | Promise<void>;
  onPlaybackStateChange?: (guildId: string, playing: boolean) => void;
  onPlaybackAudioStart?: (guildId: string, pcm48kStereo: Buffer, vocals?: Float32Array,
    performance?: SongPerformance, lyrics?: LyricLine[]) => void;
  onPlaybackAudioEnd?: (guildId: string) => void;
  onStopRequested?: (guildId: string) => void;
  onSessionClosed?: (guildId: string) => void;
  onLog?: (message: string) => void;
}

export interface VoiceManagerOptions {
  silenceMs?: number;
  vadModel?: string;
  maxSegmentSec?: number;
  hooks?: VoiceHooks;
}

/** 只綁定到這一首歌的音訊資源。時間單位為秒。 */
export interface SongPlayback {
  readonly position: number;
  readonly paused: boolean;
  readonly volume: number;
  pause(): boolean;
  resume(): boolean;
  seek(seconds: number): void;
  setVolume(percent: number): void;
}

export interface VoiceController {
  join(channel: VoiceBasedChannel): Promise<{ channelName: string; testTonePlayed: boolean }>;
  leave(guildId: string): boolean;
  stopPlayback(guildId: string): boolean;
  playTestTone(guildId: string): boolean;
  playPcmAndWait(guildId: string, pcm: Buffer, signal?: AbortSignal, controls?: (player: SongPlayback) => void): Promise<boolean>;
  getStatus(guildId: string): VoiceGuildStatus | null;
  hasActiveConnection?(guildId?: string): boolean;
  /** 回傳目前該伺服器語音頻道內正在說話（尚未靜音結束）的使用者人數。 */
  getActiveSpeakerCount?(guildId: string): number;
  handleBotVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void;
  destroyAll(): void;
}

/**
 * 合成柔和的雙音「叮咚」測試音（48kHz / 16-bit signed LE / stereo PCM），
 * 無需外部音訊檔案或 FFmpeg，即可直接驗證語音播放與 DAVE 連線。
 */
export function generateTestTonePcm(durationMs: number = 420, amplitude: number = 0.18): Buffer {
  const totalFrames = Math.max(1, Math.floor((PCM_SAMPLE_RATE * durationMs) / 1000));
  const splitFrame = Math.floor(totalFrames * 0.45);
  const buf = Buffer.alloc(totalFrames * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE);
  const clampedAmp = Math.min(0.5, Math.max(0.01, amplitude));

  for (let i = 0; i < totalFrames; i++) {
    const freq = i < splitFrame ? 523.25 : 659.25; // C5 -> E5
    const localIdx = i < splitFrame ? i : i - splitFrame;
    const localLen = i < splitFrame ? splitFrame : totalFrames - splitFrame;
    // 前後淡入淡出避免爆音（click）
    const fadeSamples = Math.min(480, Math.floor(localLen / 4));
    let env = 1;
    if (localIdx < fadeSamples) env = localIdx / fadeSamples;
    else if (localIdx > localLen - fadeSamples) env = (localLen - localIdx) / fadeSamples;

    const sample = Math.round(
      Math.sin((2 * Math.PI * freq * i) / PCM_SAMPLE_RATE) * 32767 * clampedAmp * Math.max(0, env),
    );
    const offset = i * 4;
    buf.writeInt16LE(sample, offset);
    buf.writeInt16LE(sample, offset + 2);
  }
  return buf;
}

/** 在記憶體內累積單段 PCM 並強制限制最長秒數，不寫入任何磁碟檔。 */
export class PcmSegmentCollector {
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  private readonly maxBytes: number;
  private readonly minBytes: number;

  constructor(maxSegmentSec: number = 30, minDurationMs: number = MIN_SPEECH_DURATION_MS) {
    this.maxBytes = Math.max(1, maxSegmentSec) * PCM_BYTES_PER_SECOND;
    this.minBytes = Math.floor((Math.max(0, minDurationMs) / 1000) * PCM_BYTES_PER_SECOND);
  }

  push(chunk: Buffer): boolean {
    if (this.totalBytes >= this.maxBytes || chunk.length === 0) return false;
    const remaining = this.maxBytes - this.totalBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    this.chunks.push(slice);
    this.totalBytes += slice.length;
    return this.totalBytes < this.maxBytes;
  }

  get durationMs(): number {
    return Math.round((this.totalBytes / PCM_BYTES_PER_SECOND) * 1000);
  }

  /** 若長度低於最小有效時間則回傳 null（過濾極短雜音）。 */
  finalize(): Buffer | null {
    if (this.totalBytes < this.minBytes) return null;
    return Buffer.concat(this.chunks, this.totalBytes);
  }
}

/**
 * 可即時平滑淡出的 48kHz / 16-bit LE / stereo PCM 串流：
 * - 逐 20ms 幀送出（高水位僅 1 幀），插話中斷幾乎零延遲生效
 * - 起音 5ms 淡入、正常句尾 8ms 淡出，消除起止爆音（click/pop）
 * - 呼叫 fadeOutAndEnd() 時以 60ms 餘弦曲線平滑淡出並補 60ms 全靜音自然結束，避免 Discord Opus PLC 卡頓爆音
 * - leadingSilenceFrames 會在所有內容之前先送出全零幀，不佔用 pcm 的位置，淡入仍從 pcm 第一個樣本算起
 */
export class FadeablePcmStream extends Readable {
  private offset = 0;
  private fadingOut = false;
  private fadeOutBytesSent = 0;
  private leadingSilenceLeft: number;
  private trailingSilenceLeft: number;
  private readonly fadeInBytes: number;
  private readonly normalFadeOutBytes: number;
  private readonly interruptFadeOutBytes: number;

  constructor(
    private readonly pcm: Buffer,
    options: {
      fadeInMs?: number;
      normalFadeOutMs?: number;
      interruptFadeOutMs?: number;
      leadingSilenceFrames?: number;
      trailingSilenceFrames?: number;
    } = {},
  ) {
    super({ highWaterMark: PCM_FRAME_BYTES });
    const align4 = (ms: number): number =>
      Math.max(0, Math.floor((ms / 1000) * PCM_BYTES_PER_SECOND) & ~3);
    this.fadeInBytes = align4(options.fadeInMs ?? DEFAULT_FADE_IN_MS);
    this.normalFadeOutBytes = align4(options.normalFadeOutMs ?? DEFAULT_NORMAL_FADE_OUT_MS);
    this.interruptFadeOutBytes = Math.max(
      4,
      align4(options.interruptFadeOutMs ?? DEFAULT_INTERRUPT_FADE_OUT_MS),
    );
    this.leadingSilenceLeft = Math.max(0, options.leadingSilenceFrames ?? 0);
    this.trailingSilenceLeft = Math.max(
      0,
      options.trailingSilenceFrames ?? DEFAULT_TRAILING_SILENCE_FRAMES,
    );
  }

  /** 觸發平滑淡出並於補完靜音收尾幀後自然結束（供插話或 /stop 呼叫）。 */
  fadeOutAndEnd(): void {
    if (this.destroyed || this.readableEnded) return;
    this.fadingOut = true;
  }

  override _read(): void {
    if (this.destroyed) return;

    // 排在淡出判斷之前：剛跳轉就被中止時，淡出的內容同樣是新編碼器的第一批有聲幀。
    if (this.leadingSilenceLeft > 0) {
      this.leadingSilenceLeft -= 1;
      this.push(Buffer.alloc(PCM_FRAME_BYTES));
      return;
    }

    if (this.fadingOut) {
      if (this.fadeOutBytesSent < this.interruptFadeOutBytes && this.offset < this.pcm.length) {
        const remainingFade = this.interruptFadeOutBytes - this.fadeOutBytesSent;
        const remainingPcm = this.pcm.length - this.offset;
        const len = Math.min(PCM_FRAME_BYTES, remainingFade, remainingPcm) & ~3;
        if (len > 0) {
          const out = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i += 4) {
            const progress = (this.fadeOutBytesSent + i) / this.interruptFadeOutBytes;
            // 餘弦平方曲線：起終斜率皆為 0，聽感最滑順無斷裂聲
            const gain = 0.5 * (1 + Math.cos(Math.PI * Math.min(1, progress)));
            const l = Math.round(this.pcm.readInt16LE(this.offset + i) * gain);
            const r = Math.round(this.pcm.readInt16LE(this.offset + i + 2) * gain);
            out.writeInt16LE(l, i);
            out.writeInt16LE(r, i + 2);
          }
          this.offset += len;
          this.fadeOutBytesSent += len;
          this.push(out);
          return;
        }
      }

      if (this.trailingSilenceLeft > 0) {
        this.trailingSilenceLeft -= 1;
        this.push(Buffer.alloc(PCM_FRAME_BYTES));
        return;
      }
      this.push(null);
      return;
    }

    if (this.offset >= this.pcm.length) {
      if (this.trailingSilenceLeft > 0) {
        this.trailingSilenceLeft -= 1;
        this.push(Buffer.alloc(PCM_FRAME_BYTES));
        return;
      }
      this.push(null);
      return;
    }

    const len = Math.min(PCM_FRAME_BYTES, this.pcm.length - this.offset) & ~3;
    if (len <= 0) {
      this.offset = this.pcm.length;
      this.push(null);
      return;
    }

    const startByte = this.offset;
    const endByte = startByte + len;
    const tailStart = Math.max(0, this.pcm.length - this.normalFadeOutBytes);
    const needsFadeIn = this.fadeInBytes > 0 && startByte < this.fadeInBytes;
    const needsFadeOut = this.normalFadeOutBytes > 0 && endByte > tailStart;

    if (!needsFadeIn && !needsFadeOut) {
      const slice = this.pcm.subarray(startByte, endByte);
      this.offset = endByte;
      this.push(slice);
      return;
    }

    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i += 4) {
      const pos = startByte + i;
      let gain = 1;
      if (needsFadeIn && pos < this.fadeInBytes) {
        gain *= pos / this.fadeInBytes;
      }
      if (needsFadeOut && pos >= tailStart && this.normalFadeOutBytes > 0) {
        const tailProgress = (pos - tailStart) / this.normalFadeOutBytes;
        gain *= Math.max(0, 1 - tailProgress);
      }
      out.writeInt16LE(Math.round(this.pcm.readInt16LE(pos) * gain), i);
      out.writeInt16LE(Math.round(this.pcm.readInt16LE(pos + 2) * gain), i + 2);
    }
    this.offset = endByte;
    this.push(out);
  }
}

interface GuildVoiceSession {
  guildId: string;
  channelId: string;
  channelName: string;
  connection: VoiceConnection;
  player: AudioPlayer;
  playing: boolean;
  activeStream: FadeablePcmStream | null;
  activeSpeakers: Set<string>;
  cleanupStreams: Set<() => void>;
  resolveSpeaker: (userId: string) => string;
  isBotUser: (userId: string) => boolean;
}

/** 正式 Bot 語音傳輸管理器（支援 DAVE E2EE，共用既有正式 Client，無 self-bot）。 */
export class DiscordVoiceManager implements VoiceController {
  private readonly sessions = new Map<string, GuildVoiceSession>();
  private readonly acquireVad?: ReturnType<typeof detectorPool>;
  private readonly silenceMs: number;
  private readonly maxSegmentSec: number;
  private readonly hooks: VoiceHooks;

  constructor(options: VoiceManagerOptions = {}) {
    this.silenceMs = options.silenceMs ?? 1000;
    if (options.vadModel) {
      try {
        this.acquireVad = detectorPool(options.vadModel);
        console.log("[voice] Silero VAD 動態切句已啟用");
      } catch {
        console.warn("[voice] Silero VAD 載入失敗，使用固定停頓");
      }
    }
    this.maxSegmentSec = options.maxSegmentSec ?? 30;
    this.hooks = options.hooks ?? {};
  }

  private log(message: string): void {
    if (this.hooks.onLog) this.hooks.onLog(message);
    else console.log(`[voice] ${message}`);
  }

  async join(channel: VoiceBasedChannel): Promise<{ channelName: string; testTonePlayed: boolean }> {
    const me = channel.guild.members.me;
    if (me) {
      const perms = channel.permissionsFor(me);
      const missing: string[] = [];
      if (!perms?.has(PermissionFlagsBits.ViewChannel)) missing.push("檢視頻道");
      if (!perms?.has(PermissionFlagsBits.Connect)) missing.push("連線");
      if (!perms?.has(PermissionFlagsBits.Speak)) missing.push("說話");
      if (missing.length > 0) {
        throw new Error(`大肥魚在「${channel.name}」缺少語音權限：${missing.join("、")}`);
      }
    }

    const existing = this.sessions.get(channel.guild.id);
    if (existing && existing.channelId === channel.id) {
      const testTonePlayed = this.playTestTone(channel.guild.id);
      return { channelName: existing.channelName, testTonePlayed };
    }
    if (existing) {
      this.cleanupSession(channel.guild.id, true);
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
      daveEncryption: true,
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, CONNECT_TIMEOUT_MS);
    } catch {
      try {
        connection.destroy();
      } catch {
        // 忽略已銷毀錯誤
      }
      throw new Error(`無法在 ${CONNECT_TIMEOUT_MS / 1000} 秒內連上語音頻道「${channel.name}」（請確認網路與語音權限）`);
    }

    const player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Stop },
    });
    connection.subscribe(player);

    const guild = channel.guild;
    const session: GuildVoiceSession = {
      guildId: guild.id,
      channelId: channel.id,
      channelName: channel.name,
      connection,
      player,
      playing: false,
      activeStream: null,
      activeSpeakers: new Set(),
      cleanupStreams: new Set(),
      resolveSpeaker: (userId) => guild.members.cache.get(userId)?.displayName ?? userId,
      isBotUser: (userId) => guild.members.cache.get(userId)?.user.bot ?? false,
    };
    this.sessions.set(guild.id, session);

    player.on(AudioPlayerStatus.Playing, () => {
      session.playing = true;
      this.hooks.onPlaybackStateChange?.(guild.id, true);
    });
    player.on(AudioPlayerStatus.Idle, () => {
      if (session.playing) {
        session.playing = false;
        this.hooks.onPlaybackStateChange?.(guild.id, false);
        this.hooks.onPlaybackAudioEnd?.(guild.id);
      }
    });
    player.on("error", (error) => {
      session.playing = false;
      this.hooks.onPlaybackStateChange?.(guild.id, false);
      this.hooks.onPlaybackAudioEnd?.(guild.id);
      this.log(`音訊播放錯誤（${session.channelName}）：${error.message}`);
    });

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      void (async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, RECONNECT_GRACE_MS),
            entersState(connection, VoiceConnectionStatus.Connecting, RECONNECT_GRACE_MS),
          ]);
          this.log(`語音連線正在重連或切換頻道（${session.channelName}）…`);
        } catch {
          this.log(`語音連線已中斷或被移出頻道（${session.channelName}），釋放資源`);
          this.cleanupSession(guild.id, true);
        }
      })();
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      this.cleanupSession(guild.id, false);
    });

    // 收音監聽：只處理非機器人發言，純記憶體解碼，預設不保存原始錄音檔。
    connection.receiver.speaking.on("start", (userId) => {
      this.handleUserSpeakingStart(session, userId);
    });

    this.log(`已加入語音頻道「${channel.name}」（DAVE 加密已啟用、收音中、預設不保存原始錄音）`);
    const testTonePlayed = this.playTestTone(guild.id);
    return { channelName: channel.name, testTonePlayed };
  }

  private handleUserSpeakingStart(session: GuildVoiceSession, userId: string): void {
    if (session.isBotUser(userId)) return;
    if (session.activeSpeakers.has(userId)) return;
    session.activeSpeakers.add(userId);

    const startedAt = Date.now();
    const opusStream = session.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: this.silenceMs },
    });
    const decoder = new prism.opus.Decoder({
      rate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      frameSize: 960,
    });
    const collector = new PcmSegmentCollector(this.maxSegmentSec);
    let live = this.hooks.beginSpeech?.(session.guildId, session.channelId);
    const vad = this.acquireVad?.();
    let heard = !vad;
    let lead: Buffer[] = [];
    let cleaned = false;
    const endpoint = vad ? new SpeechEndpoint(this.silenceMs, () => live?.interimText ?? "", () => {
      if (cleaned || decoder.writableEnded) return;
      opusStream.unpipe(decoder);
      opusStream.destroy();
      decoder.end();
    }) : undefined;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      endpoint?.stop();
      vad?.release();
      live?.cancel();
      session.activeSpeakers.delete(userId);
      session.cleanupStreams.delete(cleanup);
      opusStream.unpipe(decoder);
      opusStream.destroy();
      decoder.destroy();
    };
    session.cleanupStreams.add(cleanup);

    opusStream.on("error", () => cleanup());
    decoder.on("error", () => cleanup());
    decoder.on("data", (chunk: Buffer) => {
      const speaking = vad?.speech(chunk);
      if (!heard && speaking) {
        heard = true;
        for (const frame of lead) live?.write(frame);
        lead = [];
      }
      if (speaking) endpoint?.heard();
      if (heard) live?.write(chunk);
      else {
        lead.push(chunk);
        if (lead.length > 15) lead.shift();
      }
      if (!collector.push(chunk)) {
        // 達到單段最長秒數上限，主動結束本次收音避免記憶體膨脹
        opusStream.destroy();
        decoder.end();
      }
    });
    decoder.on("end", () => {
      const pcm = heard ? collector.finalize() : null;
      const durationMs = collector.durationMs;
      const speechId = live?.id;
      const liveTranscript = pcm && this.hooks.onSpeechSegment ? live?.finish(pcm) : undefined;
      if (liveTranscript) live = undefined;
      cleanup();
      if (!pcm) return;
      const speaker = session.resolveSpeaker(userId);
      const endedAt = Date.now();
      this.log(`${speechId ? "#" + speechId + " " : ""}收到 ${speaker} 的語音片段（${(durationMs / 1000).toFixed(1)} 秒，僅記憶體處理、未存檔）`);
      if (this.hooks.onSpeechSegment) {
        Promise.resolve(
          this.hooks.onSpeechSegment({
            guildId: session.guildId,
            channelId: session.channelId,
            userId,
            speaker,
            speechId,
            liveTranscript,
            pcm48kStereo: pcm,
            durationMs,
            startedAt,
            endedAt,
          }),
        ).catch((error: unknown) => {
          this.log(`處理語音片段失敗：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    });

    opusStream.pipe(decoder);
  }

  /** 播放一段 48kHz / 16-bit LE / stereo PCM 串流（供測試音與未來 TTS 輸出共用）。 */
  playPcmStream(guildId: string, stream: Readable): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    const resource = createAudioResource(stream, { inputType: StreamType.Raw });
    session.player.play(resource);
    return true;
  }

  /** 播放一段 48kHz / 16-bit LE / stereo PCM 並等待播完；若中止或連線離開會立即返回 false，同時底層以 60ms 淡出自然收尾避免爆音。 */
  playPcmAndWait(guildId: string, pcm: Buffer, signal?: AbortSignal, controls?: (player: SongPlayback) => void): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    const session = this.sessions.get(guildId);
    if (!session || pcm.length === 0) return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      let stream: FadeablePcmStream;

      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        session.player.off(AudioPlayerStatus.Idle, onIdle);
        session.player.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
        if (session.activeStream === stream) {
          session.activeStream = null;
        }
        this.hooks.onPlaybackAudioEnd?.(guildId);
        resolve(ok);
      };

      const onIdle = (): void => done(true);
      const onError = (): void => done(false);
      const onAbort = (): void => {
        // 暫停時沒有讀取端能跑完淡出，直接釋放資源。正常播放沿用淡出。
        const paused = session.player.state.status === AudioPlayerStatus.Paused;
        if (!paused) stream.fadeOutAndEnd();
        done(false);
        if (paused) session.player.stop(true);
      };

      session.player.once(AudioPlayerStatus.Idle, onIdle);
      session.player.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });

      const duration = pcm.length / PCM_BYTES_PER_SECOND;
      const hooks = this.hooks;
      let offset = 0;
      let volume = 100;
      let pendingSeek: number | undefined;
      let resource: ReturnType<typeof createAudioResource>;
      // 只有可操作的播放（唱歌）能跳轉。語音句子接在上一句的靜音收尾之後，不必多等一幀。
      const leadFrames = controls ? SEEKABLE_LEADING_SILENCE_FRAMES : 0;
      const part = (seconds: number) => pcm.subarray(Math.floor(seconds * PCM_SAMPLE_RATE) * 4);
      // 更換資源會丟棄編碼器已緩衝的舊音訊，沿用同一次播放的結束事件。
      const start = (seconds: number) => {
        offset = seconds;
        pendingSeek = undefined;
        const audio = part(seconds);
        stream = new FadeablePcmStream(audio, { leadingSilenceFrames: leadFrames });
        session.activeStream = stream;
        resource = createAudioResource(stream, { inputType: StreamType.Raw, inlineVolume: !!controls });
        resource.volume?.setVolume(volume / 100);
        hooks.onPlaybackAudioStart?.(guildId, audio, vocalAt(pcm, seconds), performanceAt(pcm, seconds),
          lyricsAt(pcm, seconds));
        session.player.play(resource);
      };
      start(0);
      controls?.({
        // playbackDuration 把開頭的靜音幀也算進去，扣掉後才是歌曲內的位置。
        get position() {
          return pendingSeek ?? Math.min(duration, offset + Math.max(0, resource.playbackDuration - leadFrames * PCM_FRAME_MS) / 1000);
        },
        get paused() { return session.player.state.status === AudioPlayerStatus.Paused; },
        get volume() { return volume; },
        pause() {
          if (settled || !session.player.pause()) return false;
          hooks.onPlaybackAudioEnd?.(guildId);
          return true;
        },
        resume() {
          if (settled || !this.paused) return false;
          if (pendingSeek !== undefined) start(pendingSeek);
          else {
            if (!session.player.unpause()) return false;
            const position = this.position;
            hooks.onPlaybackAudioStart?.(guildId, part(position), vocalAt(pcm, position),
              performanceAt(pcm, position), lyricsAt(pcm, position));
          }
          return true;
        },
        seek(seconds) {
          if (settled || !Number.isFinite(seconds)) return;
          const target = Math.max(0, Math.min(duration - 0.02, seconds));
          if (this.paused) pendingSeek = target;
          else start(target);
        },
        setVolume(percent) {
          if (settled || !Number.isFinite(percent)) return;
          volume = Math.min(100, Math.max(0, percent));
          resource.volume?.setVolume(volume / 100);
        },
      });
    });
  }

  /** 允許建構後補掛語音事件處理器（供雙向語音閉環管線綁定）。 */
  setHooks(hooks: VoiceHooks): void {
    Object.assign(this.hooks, hooks);
  }

  playTestTone(guildId: string): boolean {
    if (this.sessions.get(guildId)?.activeStream) return false;
    const pcm = generateTestTonePcm();
    const ok = this.playPcmStream(guildId, new FadeablePcmStream(pcm));
    if (ok) this.hooks.onPlaybackAudioStart?.(guildId, pcm);
    return ok;
  }

  stopPlayback(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    if (session.activeStream) {
      // 有可控 PCM 串流時走 60ms 平滑淡出＋靜音收尾，不硬切爆音
      session.activeStream.fadeOutAndEnd();
      session.activeStream = null;
    } else {
      // 其他情況使用溫和停止（stop(false) 會補 5 幀 Opus 靜音收尾）
      session.player.stop(false);
    }
    this.hooks.onPlaybackAudioEnd?.(guildId);
    if (session.playing) {
      session.playing = false;
      this.hooks.onPlaybackStateChange?.(guildId, false);
    }
    return true;
  }

  leave(guildId: string): boolean {
    if (!this.sessions.has(guildId)) return false;
    this.hooks.onStopRequested?.(guildId);
    const channelName = this.sessions.get(guildId)?.channelName ?? guildId;
    this.cleanupSession(guildId, true);
    this.log(`已離開語音頻道「${channelName}」並釋放資源`);
    return true;
  }

  getStatus(guildId: string): VoiceGuildStatus | null {
    const session = this.sessions.get(guildId);
    if (!session) return null;
    return {
      guildId: session.guildId,
      channelId: session.channelId,
      channelName: session.channelName,
      connected: session.connection.state.status === VoiceConnectionStatus.Ready,
      listening: session.connection.state.status === VoiceConnectionStatus.Ready,
      playing: session.playing,
      daveEnabled: true,
    };
  }

  /** 檢查目前是否在語音頻道中（傳入 guildId 則檢查指定伺服器，省略則檢查是否有任何進行中的語音連線）。 */
  hasActiveConnection(guildId?: string): boolean {
    if (guildId) return this.sessions.has(guildId);
    return this.sessions.size > 0;
  }

  /** 回傳該伺服器目前仍在說話中的成員數（結束收音者已移除，不含機器人）。 */
  getActiveSpeakerCount(guildId: string): number {
    return this.sessions.get(guildId)?.activeSpeakers.size ?? 0;
  }

  /** 追蹤 Bot 本人被管理員移動頻道或踢出語音頻道。 */
  handleBotVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    const session = this.sessions.get(newState.guild.id);
    if (!session) return;
    if (!newState.channelId) {
      this.log(`偵測到已離開語音頻道「${session.channelName}」，清理連線狀態`);
      this.cleanupSession(newState.guild.id, true);
      return;
    }
    if (oldState.channelId !== newState.channelId && newState.channel) {
      session.channelId = newState.channelId;
      session.channelName = newState.channel.name;
      this.log(`語音頻道已切換至「${newState.channel.name}」`);
    }
  }

  destroyAll(): void {
    for (const guildId of [...this.sessions.keys()]) {
      this.cleanupSession(guildId, true);
    }
  }

  private cleanupSession(guildId: string, destroyConnection: boolean): void {
    const session = this.sessions.get(guildId);
    if (!session) return;
    this.sessions.delete(guildId);

    for (const fn of [...session.cleanupStreams]) {
      fn();
    }
    session.cleanupStreams.clear();
    session.activeSpeakers.clear();
    session.activeStream?.destroy();
    session.activeStream = null;

    try {
      session.player.stop(true);
    } catch {
      // 忽略
    }
    if (session.playing) {
      session.playing = false;
      this.hooks.onPlaybackStateChange?.(guildId, false);
    }
    this.hooks.onPlaybackAudioEnd?.(guildId);
    this.hooks.onSessionClosed?.(guildId);
    if (destroyConnection && session.connection.state.status !== VoiceConnectionStatus.Destroyed) {
      try {
        session.connection.destroy();
      } catch {
        // 忽略
      }
    }
  }
}
