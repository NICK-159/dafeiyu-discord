import { randomUUID } from "node:crypto";
import type { Song, SongRenderer } from "./song-renderer.js";
import type { SongPlayback, VoiceController } from "./voice.js";
import { preparingText, progressTime, songStep } from "./song-eta.js";
import { songMessage } from "./song-error.js";

export interface SongView {
  id: string;
  title: string;
  phase: "waiting" | "preparing" | "ready" | "playing" | "ended";
  status: string;
  ahead: number;
  current?: string;
  waitSeconds?: number;
  duration?: number;
  position?: number;
  paused?: boolean;
  volume?: number;
  completed?: boolean;
}

export interface SongPanel {
  key: string;
  send(view: SongView): Promise<unknown>;
}

export interface SongUI {
  memberChannel(): Promise<string | undefined>;
  confirm(title: string, signal: AbortSignal): Promise<"yes" | "no" | "expired">;
  update(content: string): Promise<unknown>;
  panel?: SongPanel;
}

export type PlayerAction = "refresh" | "queue" | "cancel" | "skip" | "pause" | "resume" | "back" |
  "forward" | "seek" | "volume" | "restart" | "again";

export type PlaybackCommand = {
  action: Extract<PlayerAction, "pause" | "resume" | "back" | "forward" | "seek" | "volume" | "restart">;
  value?: number;
};

export type StageCommand = (PlaybackCommand | { action: "skip" }) & { songId: string };

export interface PlayerCommand {
  action: PlayerAction;
  slot?: number;
  id?: string;
  value?: number;
  panel?: SongPanel;
  memberChannel(): Promise<string | undefined>;
}

interface Entry {
  id: string;
  owner: string;
  channel: string;
  song: Song;
  ui: Pick<SongUI, "memberChannel" | "update">;
  panels: SongPanel[];
  controller: AbortController;
  done: (result: string) => void;
  phase: SongView["phase"];
  status: string;
  eta?: number;
  retryAt?: number;
  started: number;
  timer?: ReturnType<typeof setInterval>;
  pcm?: Buffer;
  playback?: SongPlayback;
  editing?: Promise<unknown>;
  lastPublicStatus?: string;
}

export const maxSongsPerUser = 10;
const preparedSongCount = 3; // 含播放中的歌曲
const pcmBytesPerSecond = 48000 * 2 * 2;
const moved = "請和我在同一個語音頻道，再用 /sing 點歌。";
const expired = "這首歌的控制已結束，請用 /player 查看自己的點歌。";
const songKey = (song: Song) => "file" in song ? song.file : song.videoId;

export interface StageTrack {
  id: string;
  owner: string;
  channel: string;
  title: string;
  videoId?: string;
  bytes: number;
  playback: SongPlayback;
}

// 文字與語音點歌共用權限檢查。每次操作核對歌曲 ID，避免舊的滑桿影響下一首。
export function stagePlayback(track: StageTrack, viewer: string, command?: StageCommand, requester?: string) {
  const canControl = track.owner === viewer;
  const duration = track.bytes / pcmBytesPerSecond;
  if (command) {
    if (!canControl || command.songId !== track.id) return { error: "只有目前這首歌的點歌者可以操作。" };
    if (command.action === "skip") return { error: "目前無法跳過這首歌。" };
    const error = adjust(track.playback, duration, command);
    if (error) return { error };
  }
  const { position, volume, paused } = track.playback;
  const info = {
    title: track.title, duration, position, paused,
    ...(track.videoId ? { videoId: track.videoId } : {}),
    ...(requester ? { requester } : {}),
  };
  return canControl ? { ...info, canControl, songId: track.id, volume } : { ...info, canControl };
}

function adjust(player: SongPlayback, duration: number, cmd: PlaybackCommand) {
  switch (cmd.action) {
    case "pause": if (!player.pause()) return "目前無法暫停。"; break;
    case "resume": if (!player.resume()) return "目前無法繼續。"; break;
    case "back": player.seek(player.position - 10); break;
    case "forward": player.seek(player.position + 10); break;
    case "restart": player.seek(0); break;
    case "seek":
      if (cmd.value === undefined || !Number.isFinite(cmd.value) || cmd.value < 0 || cmd.value >= duration) return "時間超出歌曲範圍。";
      player.seek(cmd.value);
      break;
    case "volume":
      if (cmd.value === undefined || !Number.isFinite(cmd.value) || cmd.value < 0 || cmd.value > 100) return "音量範圍為 0 到 100。";
      player.setVolume(cmd.value);
      break;
  }
}

/** 每個伺服器一份。只有前三首可以持有整首 PCM。 */
export class GuildSongQueue {
  private readonly items: Entry[] = [];
  private readonly recent = new Map<string, {
    owner: string; channel: string; song: Song; view: SongView; expires: number;
  }>();
  private release?: () => void;

  constructor(private readonly guild: string, private readonly voice: VoiceController, private readonly renderer: SongRenderer,
    private readonly occupy: (user: string) => (() => void) | undefined,
    // request 只在準備階段帶入；沒帶時舞台要清掉「誰點了什麼」。
    private readonly show: (channel: string, state: "thinking" | "speaking", text: string,
      request?: { owner: string; title: string }) => void) {}

  private waitSeconds(ahead: number) {
    const head = this.items[0];
    if (ahead <= 0 || !head?.playback || head.playback.paused || !head.pcm) return;
    let seconds = Math.max(0, head.pcm.length / pcmBytesPerSecond - head.playback.position);
    for (const prior of this.items.slice(1, ahead)) {
      if (!prior.pcm) return;
      seconds += prior.pcm.length / pcmBytesPerSecond;
    }
    return seconds;
  }

  private view(item: Entry): SongView {
    const ahead = this.items.indexOf(item);
    const head = this.items[0];
    const player = item.playback;
    let status = item.status;
    if (item.phase === "preparing") {
      const elapsed = Math.floor((Date.now() - item.started) / 1000);
      status = progressTime(item.eta, item.retryAt) + "｜已用 " + elapsed + " 秒\n" + status;
    }
    return {
      id: item.id, title: item.song.title, phase: item.phase, status, ahead,
      current: ahead > 0 && head?.phase === "playing" ? head.song.title : undefined,
      waitSeconds: item.phase === "ready" ? this.waitSeconds(ahead) : undefined,
      duration: item.pcm && item.pcm.length / pcmBytesPerSecond,
      position: player?.position, paused: player?.paused, volume: player?.volume,
    };
  }

  private publish(item: Entry) {
    const view = this.view(item);
    if (item.panels.length) {
      for (const panel of item.panels) void panel.send(view).catch(() => {});
    } else if (!item.editing && item.phase !== "ended" && view.status !== item.lastPublicStatus) {
      // 一般文字提及沿用原來的狀態訊息，不發布播放器或其他人的曲目。
      item.lastPublicStatus = view.status;
      item.editing = item.ui.update(view.status).catch(() => {}).finally(() => { item.editing = undefined; });
    }
  }

  private tick(item: Entry, ms: number) {
    clearInterval(item.timer);
    item.timer = setInterval(() => this.publish(item), ms);
    item.timer.unref?.();
  }

  private async together(item: Entry) {
    const member = await item.ui.memberChannel();
    const bot = this.voice.getStatus(this.guild);
    return member === item.channel && bot?.connected && bot.channelId === item.channel;
  }

  capacity(owner: string) {
    if (this.items.filter(item => item.owner === owner).length >= maxSongsPerUser) return "每人最多同時點 " + maxSongsPerUser + " 首歌。";
    if (this.items.length >= 20) return "播放清單已滿 20 首，請稍後再試。";
  }

  enqueue(owner: string, channel: string, song: Song, ui: Omit<SongUI, "confirm">): Promise<string> | string {
    const full = this.capacity(owner);
    if (full) return full;
    if (this.items.some(item => item.owner === owner && songKey(item.song) === songKey(song))) {
      return "你已點了這首歌，請稍後再試。";
    }
    if (!this.items.length) {
      this.release = this.occupy(owner);
      if (!this.release) return "目前有其他語音播放正在進行，請稍後再試。";
    }
    return new Promise<string>(done => {
      const item: Entry = {
        id: randomUUID(), owner, channel, song, ui, done, panels: ui.panel ? [ui.panel] : [],
        phase: "waiting", status: "已加入播放清單。", started: 0, controller: new AbortController(),
      };
      this.items.push(item);
      if (this.items.length > 1) this.publish(item);
      this.pump();
    });
  }

  private pump() {
    const first = this.items[0];
    if (!first) {
      const release = this.release;
      this.release = undefined;
      release?.();
      return;
    }
    if (first.phase === "waiting") void this.prepare(first);
    else if (first.phase === "ready") void this.play(first);
    else if (first.phase === "playing") {
      // 前一首準備完成後才處理下一首，避免多個轉唱工作同時搶用 GPU。
      const next = this.items.slice(1, preparedSongCount).find(item => item.phase !== "ready");
      if (next?.phase === "waiting") void this.prepare(next);
    }
  }

  private async prepare(item: Entry) {
    item.phase = "preparing";
    item.started = Date.now();
    item.status = "檢查歌曲快取";
    const { signal } = item.controller;
    try {
      if (!await this.together(item)) return this.finish(item, moved);
      if (signal.aborted) return;
      this.publish(item);
      if (item.editing) await item.editing;
      if (signal.aborted) return;
      this.tick(item, 3000);
      const pcm = await this.renderer.render(item.song, signal, (step, eta, retryAt) => {
        if (signal.aborted) return;
        const retryChanged = item.retryAt !== retryAt;
        item.status = songStep(step);
        item.eta = eta;
        item.retryAt = retryAt;
        // 等待開始、結束時立即更新私人訊息，其餘倒數沿用三秒更新。
        if (retryChanged && item.panels.length) this.publish(item);
        if (item === this.items[0]) {
          this.show(item.channel, "thinking", preparingText(step, eta, retryAt), { owner: item.owner, title: item.song.title });
        }
      });
      if (signal.aborted) return;
      clearInterval(item.timer);
      item.pcm = pcm;
      item.phase = "ready";
      item.status = item.status === "讀取已轉唱的快取" ? "已讀取快取" : "轉唱完成";
      if (item !== this.items[0]) {
        this.publish(item);
        this.tick(item, 15000);
      }
      this.pump();
    } catch (error) {
      this.finish(item, "「" + item.status + "」失敗。" + (songMessage(error) ?? "請稍後再試。"));
    }
  }

  private async play(item: Entry) {
    item.phase = "playing";
    const { signal } = item.controller;
    try {
      if (!await this.together(item)) return this.finish(item, moved);
      if (signal.aborted) return;
      item.status += "。正在語音頻道唱歌。";
      this.show(item.channel, "speaking", "♪ " + item.song.title);
      const playing = this.voice.playPcmAndWait(this.guild, item.pcm!, signal, controls => { item.playback = controls; });
      this.publish(item);
      this.tick(item, 5000);
      this.advance();
      const ok = await playing;
      this.finish(item, ok ? "唱完了！" : "播放失敗，請檢查語音連線。", ok);
    } catch {
      this.finish(item, "播放失敗，請檢查語音連線。");
    }
  }

  private finish(item: Entry, result: string, completed = false, advance = true) {
    if (item.phase === "ended") return;
    clearInterval(item.timer);
    item.phase = "ended";
    item.status = result;
    item.controller.abort();
    const view = { ...this.view(item), completed };
    this.items.splice(this.items.indexOf(item), 1);
    if (item.panels.length) {
      this.recent.set(item.id, { owner: item.owner, channel: item.channel, song: item.song, view, expires: Date.now() + 1800000 });
      if (this.recent.size > 40) this.recent.delete(this.recent.keys().next().value!);
      for (const panel of item.panels) void panel.send(view).catch(() => {});
    }
    item.pcm = undefined;
    item.playback = undefined;
    if (item.editing) void item.editing.then(() => item.done(result));
    else item.done(result);
    if (advance) this.advance();
  }

  private advance() {
    this.pump();
    for (const pending of this.items) if (pending.phase === "waiting" || pending.phase === "ready") this.publish(pending);
  }

  leave(owner: string, channel: string) {
    const removed = this.items.filter(item => item.owner === owner && item.channel === channel);
    for (const item of removed) this.finish(item, "已離開語音頻道，這次點歌已結束。", false, false);
    if (removed.length) this.advance();
  }

  hasOtherOwners(user: string) {
    return this.items.some(item => item.owner !== user);
  }

  /** 語音停止只影響本人正在唱的這一首，不會清空別人的點歌。 */
  stopCurrent(user: string) {
    const first = this.items[0];
    if (!first) return false;
    if (first.owner === user) this.finish(first, "已停止這次點歌。");
    return true;
  }

  /** 舞台「跳過」按鈕：只允許本人跳過正在播放中的這一首。 */
  skipCurrent(owner: string, channel: string, songId: string) {
    const first = this.items[0];
    if (!first || first.id !== songId || first.owner !== owner || first.channel !== channel || first.phase !== "playing") {
      return false;
    }
    this.finish(first, "已跳過這首歌。");
    return true;
  }

  stop() {
    for (const item of [...this.items]) this.finish(item, "已停止這次點歌。", false, false);
    this.release = undefined;
  }

  currentTrack(): StageTrack | undefined {
    const item = this.items[0];
    if (!item || item.phase !== "playing" || !item.playback || !item.pcm) return;
    return {
      id: item.id, owner: item.owner, channel: item.channel, title: item.song.title,
      videoId: "videoId" in item.song ? item.song.videoId : undefined,
      bytes: item.pcm.length, playback: item.playback,
    };
  }

  async control(owner: string, cmd: PlayerCommand): Promise<string | undefined> {
    const channel = await cmd.memberChannel();
    const bot = this.voice.getStatus(this.guild);
    if (!channel || !bot?.connected || bot.channelId !== channel) return moved;
    const { action, panel, id } = cmd;
    if (action === "queue") {
      if (!this.items.length) return "目前沒有排隊歌曲。";
      return this.items.map((entry, i) => (i + 1) + ". " + entry.song.title.slice(0, 60) +
        (entry.owner === owner ? "（你的歌）" : "") + (i ? "" : entry.phase === "playing" ? " ▶" : "（準備中）")).join("\n");
    }
    const item = id ? this.items.find(entry => entry.id === id) : action === "skip" ? this.items[0]
      : this.items.filter(entry => entry.owner === owner)[(cmd.slot ?? 1) - 1];
    if (!item) {
      const last = id && this.recent.get(id);
      if (!last || last.owner !== owner || last.channel !== channel || last.expires < Date.now() || !panel) {
        return id ? expired : "目前沒有你的點歌。請用 /sing 點歌，或用 /queue 查看清單。";
      }
      if (action === "refresh") { await panel.send(last.view); return; }
      if (action !== "again" || !last.view.completed) return expired;
      const result = this.enqueue(owner, channel, last.song, { panel, memberChannel: cmd.memberChannel, update: async () => {} });
      if (typeof result === "string") return result;
      this.recent.delete(id!);
      return;
    }
    if (item.owner !== owner || item.channel !== channel) return "只能控制自己在同一語音頻道點的歌。";
    if (action === "again") return expired;
    if (action === "refresh" && !panel) return this.view(item).status;
    if (panel) {
      const index = item.panels.findIndex(current => current.key === panel.key);
      if (index >= 0) item.panels[index] = panel;
      else if (item.panels.length >= 2) item.panels[1] = panel;
      else item.panels.push(panel);
    }
    if (action === "cancel" || action === "skip") {
      if (action === "cancel" && item.phase === "playing") return "歌曲已開始播放，請使用跳過。";
      if (action === "skip" && item.phase !== "playing") return "歌曲還沒開始播放。";
      const result = item.phase === "playing" ? "已跳過這首歌。" : "已取消點歌。";
      this.finish(item, result);
      return panel ? undefined : result;
    }
    if (action !== "refresh") {
      if (!item.playback || !item.pcm) return "還沒開始播放，請稍後再試。";
      const error = adjust(item.playback, item.pcm.length / pcmBytesPerSecond, { action, value: cmd.value });
      if (error) return error;
    }
    this.publish(item);
    if (item === this.items[0] && action !== "refresh") {
      for (const pending of this.items) if (pending.phase === "ready") this.publish(pending);
    }
  }
}
