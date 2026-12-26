import type { StageCommand } from "../voice/song-queue.js";
import type { VoiceChatPipeline } from "../voice/voice-chat.js";
import type { RoomSessionPayload } from "./activity-server.js";

export type ActivityPlayer = VoiceChatPipeline["activityPlayer"];

export function playbackCommand(raw: string): StageCommand | undefined {
  let data;
  try { data = JSON.parse(raw); } catch { return; }
  if (!data || typeof data !== "object" || typeof data.songId !== "string" || !data.songId ||
      Object.keys(data).some(k => k !== "action" && k !== "value" && k !== "songId")) return;
  const { action, songId, value } = data;
  switch (action) {
    case "back": case "forward": case "restart": case "pause": case "resume": case "skip":
      if (value === undefined) return { action, songId };
      return;
    case "seek": case "volume":
      if (!Number.isFinite(value) || value < 0 || (action === "volume" && value > 100)) return;
      return { action, songId, value };
  }
}

/** 觀眾可以先進舞台再點歌。收起控制列時保留訂閱，讓下一首也能自動顯示。 */
export function subscribeStagePlayer(
  session: RoomSessionPayload,
  player: ActivityPlayer,
  inVoice: (guild: string, channel: string, user: string) => boolean | undefined,
  send: (message: object) => void,
  thumbnail?: (id: string) => Promise<string | undefined>,
) {
  const { guildId, channelId, userId, exp } = session;
  // 僅在換曲時讀圖。隨下一次合格的舞台快照傳一次，避免跨曲或重複傳輸。
  let artwork: { videoId: string; songId?: string; jpeg?: string } | undefined;
  let visible = false;
  let stopped = false;
  let resetAt = 0;
  let count = 0;

  function sync(command?: StageCommand) {
    if (stopped || Date.now() >= exp) return;
    let state;
    try {
      // 即使一般舞台允許旁觀，歌曲資訊與操作仍要求語音頻道成員身分。
      if (inVoice(guildId, channelId, userId) === true) {
        state = player(guildId, userId, channelId, command);
      }
    } catch {
      if (command) send({ type: "player_error", error: "無法同步播放狀態，請稍後再試。" });
    }
    if (!state) {
      if (visible) send({ type: "player_end" });
      visible = false;
      artwork = undefined;
    } else if (!("title" in state)) {
      send({ type: "player_error", error: state.error });
    } else {
      visible = true;
      const songId = state.canControl ? state.songId : undefined;
      if (!state.videoId || !thumbnail) {
        artwork = undefined;
      } else if (!artwork || artwork.videoId !== state.videoId || artwork.songId !== songId) {
        const next = { videoId: state.videoId, songId };
        artwork = next;
        void thumbnail(next.videoId).then(jpeg => {
          if (jpeg && !stopped && artwork === next) {
            artwork.jpeg = jpeg;
            sync();
          }
        }).catch(() => {});
      }
      send({ type: "player", ...state, ...(artwork?.jpeg ? { cover: artwork.jpeg } : {}) });
      if (artwork) artwork.jpeg = undefined;
    }
  }

  sync();
  const timer = setInterval(sync, 1000);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    command(raw: string) {
      const now = Date.now();
      if (stopped || now >= exp) return;
      if (now >= resetAt) {
        resetAt = now + 1000;
        count = 0;
      }
      if (++count > 12) {
        if (count === 13) send({ type: "player_error", error: "操作太頻繁，請稍候再試。" });
        return;
      }
      const command = playbackCommand(raw);
      if (!command) return send({ type: "player_error", error: "無效的播放操作。" });
      sync(command);
    },
  };
}
