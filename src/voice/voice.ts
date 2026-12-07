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
import prism from "prism-media";

export const PCM_SAMPLE_RATE = 48000;
export const PCM_CHANNELS = 2;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_BYTES_PER_SECOND = PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_BYTES_PER_SAMPLE;

const CONNECT_TIMEOUT_MS = 15000;
const RECONNECT_GRACE_MS = 5000;
const MIN_SPEECH_DURATION_MS = 250;

export interface VoiceSegment {
  guildId: string;
  channelId: string;
  userId: string;
  speaker: string;
  /** 48kHz / 16-bit signed LE / stereo PCM（只存在記憶體，預設不保存原始錄音檔）。 */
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
  onSpeechSegment?: (segment: VoiceSegment) => void | Promise<void>;
  onPlaybackStateChange?: (guildId: string, playing: boolean) => void;
  onPlaybackAudioStart?: (guildId: string, pcm48kStereo: Buffer) => void;
  onPlaybackAudioEnd?: (guildId: string) => void;
  onStopRequested?: (guildId: string) => void;
  onSessionClosed?: (guildId: string) => void;
  onLog?: (message: string) => void;
}

export interface VoiceManagerOptions {
  silenceMs?: number;
  maxSegmentSec?: number;
  hooks?: VoiceHooks;
}

export interface VoiceController {
  join(channel: VoiceBasedChannel): Promise<{ channelName: string; testTonePlayed: boolean }>;
  leave(guildId: string): boolean;
  stopPlayback(guildId: string): boolean;
  playTestTone(guildId: string): boolean;
  playPcmAndWait(guildId: string, pcm: Buffer, signal?: AbortSignal): Promise<boolean>;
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

interface GuildVoiceSession {
  guildId: string;
  channelId: string;
  channelName: string;
  connection: VoiceConnection;
  player: AudioPlayer;
  playing: boolean;
  activeSpeakers: Set<string>;
  cleanupStreams: Set<() => void>;
  resolveSpeaker: (userId: string) => string;
  isBotUser: (userId: string) => boolean;
}

/** 正式 Bot 語音傳輸管理器（支援 DAVE E2EE，共用既有正式 Client，無 self-bot）。 */
export class DiscordVoiceManager implements VoiceController {
  private readonly sessions = new Map<string, GuildVoiceSession>();
  private readonly silenceMs: number;
  private readonly maxSegmentSec: number;
  private readonly hooks: VoiceHooks;

  constructor(options: VoiceManagerOptions = {}) {
    this.silenceMs = options.silenceMs ?? 1000;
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
    let cleaned = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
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
      if (!collector.push(chunk)) {
        // 達到單段最長秒數上限，主動結束本次收音避免記憶體膨脹
        opusStream.destroy();
        decoder.end();
      }
    });
    decoder.on("end", () => {
      const pcm = collector.finalize();
      const durationMs = collector.durationMs;
      cleanup();
      if (!pcm) return;
      const speaker = session.resolveSpeaker(userId);
      const endedAt = Date.now();
      this.log(`收到 ${speaker} 的語音片段（${(durationMs / 1000).toFixed(1)} 秒，僅記憶體處理、未存檔）`);
      if (this.hooks.onSpeechSegment) {
        Promise.resolve(
          this.hooks.onSpeechSegment({
            guildId: session.guildId,
            channelId: session.channelId,
            userId,
            speaker,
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

  /** 播放一段 48kHz / 16-bit LE / stereo PCM 並等待播完；若中止或連線離開會立即返回 false。 */
  playPcmAndWait(guildId: string, pcm: Buffer, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    const session = this.sessions.get(guildId);
    if (!session || pcm.length === 0) return Promise.resolve(false);

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        session.player.off(AudioPlayerStatus.Idle, onIdle);
        session.player.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
        this.hooks.onPlaybackAudioEnd?.(guildId);
        resolve(ok);
      };

      const onIdle = (): void => done(true);
      const onError = (): void => done(false);
      const onAbort = (): void => {
        try {
          session.player.stop(true);
        } catch {
          // 忽略
        }
        done(false);
      };

      session.player.once(AudioPlayerStatus.Idle, onIdle);
      session.player.once("error", onError);
      signal?.addEventListener("abort", onAbort, { once: true });

      const resource = createAudioResource(Readable.from(pcm), { inputType: StreamType.Raw });
      this.hooks.onPlaybackAudioStart?.(guildId, pcm);
      session.player.play(resource);
    });
  }

  /** 允許建構後補掛語音事件處理器（供雙向語音閉環管線綁定）。 */
  setHooks(hooks: VoiceHooks): void {
    Object.assign(this.hooks, hooks);
  }

  playTestTone(guildId: string): boolean {
    const pcm = generateTestTonePcm();
    const ok = this.playPcmStream(guildId, Readable.from(pcm));
    if (ok) this.hooks.onPlaybackAudioStart?.(guildId, pcm);
    return ok;
  }

  stopPlayback(guildId: string): boolean {
    const session = this.sessions.get(guildId);
    if (!session) return false;
    session.player.stop(true);
    this.hooks.onPlaybackAudioEnd?.(guildId);
    if (session.playing) {
      session.playing = false;
      this.hooks.onPlaybackStateChange?.(guildId, false);
    }
    this.hooks.onPlaybackAudioEnd?.(guildId);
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
