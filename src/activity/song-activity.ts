import type { PlaybackCommand } from "../voice/song-queue.js";
import type { VoiceChatPipeline } from "../voice/voice-chat.js";

export interface PlayerRoom {
  guildId: string;
  channelId: string;
  userId: string;
  songId: string;
}
export type ActivityPlayer = VoiceChatPipeline["activityPlayer"];
export type LaunchPlayer = (room: PlayerRoom, source: string, launch: () => Promise<string | null>) => Promise<boolean>;

interface Launch {
  room: PlayerRoom;
  source: string;
  instance: Promise<string | null>;
  expires: number;
}

/** Discord 按鈕與 iframe 的身分由不同管道取得，必須同時核對啟動實例與 OAuth 使用者。 */
export class SongActivity {
  private readonly launches = new Map<string, Launch>();

  constructor(private readonly player: ActivityPlayer,
    private readonly inVoice: (guild: string, channel: string, user: string) => boolean | undefined) {}

  state(room: PlayerRoom, command?: PlaybackCommand) {
    const { guildId, channelId, userId, songId } = room;
    if (this.inVoice(guildId, channelId, userId) !== true) return;
    return this.player(guildId, userId, channelId, songId, command);
  }

  readonly launch: LaunchPlayer = async (room, source, launch) => {
    if (!this.state(room)) return false;
    for (const [key, entry] of this.launches) if (entry.expires <= Date.now()) this.launches.delete(key);
    const key = room.guildId + "/" + room.userId;
    // iframe 可能在 Discord 的啟動回應抵達之前就開始授權。
    const entry = { room, source, instance: launch(), expires: Date.now() + 30 * 60000 };
    this.launches.set(key, entry);
    try {
      if (await entry.instance) return true;
    } catch {
      // 不記錄互動錯誤原文，避免夾帶憑證。
    }
    if (this.launches.get(key) === entry) this.launches.delete(key);
    return false;
  };

  async match(guild: string, user: string, channel: string, instance: unknown) {
    if (!instance || typeof instance !== "string") return;
    const key = guild + "/" + user;
    const entry = this.launches.get(key);
    if (!entry || (channel !== entry.source && channel !== entry.room.channelId)) return;
    if (await entry.instance.catch(() => null) !== instance || this.launches.get(key) !== entry) return;
    if (entry.expires <= Date.now() || !this.state(entry.room)) return;
    return entry;
  }
}

export function playbackCommand(raw: string): PlaybackCommand | undefined {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  if (!data || typeof data !== "object" || Object.keys(data).some(k => k !== "action" && k !== "value")) return;
  switch (data.action) {
    case "back": case "forward": case "restart": case "pause": case "resume":
      return { action: data.action };
    case "seek": case "volume":
      if (!Number.isFinite(data.value) || data.value < 0 || data.value > (data.action === "volume" ? 100 : 360)) return;
      return { action: data.action, value: data.value };
  }
}
