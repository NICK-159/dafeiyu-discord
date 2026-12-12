import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Member } from "../../../src/memory/working.js";
import type { WorkingProfiles } from "./working.ts";
import { skip } from "./extract.ts";

export function valid(id: string) { return /^\d{17,20}$/.test(id); }
export function owner(member: Member) {
  if (!valid(member.guildId) || !valid(member.userId)) throw new Error("缺少 Discord 成員身分");
  return member.guildId + ":" + member.userId;
}

type ReplayTurn = Parameters<WorkingProfiles["turn"]>[1];
type Verified = {
  profiles: WorkingProfiles;
  guilds: ReadonlyMap<string, string>;
  before?: number;
  process?: (member: Member, turn: ReplayTurn) => Promise<string>;
  stopped?: () => boolean;
};

// 封存序號與發言時間都可能反序。只記已完成的訊息，不因較新的訊息已處理而忽略後補的舊頁。
export function processedMessages(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS working_memory_processed (
    channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
    PRIMARY KEY(channel_id, message_id)
  ) WITHOUT ROWID`);
  const mark = db.prepare("INSERT OR IGNORE INTO working_memory_processed VALUES (?, ?)");
  return (channel: string, messageId: string) => mark.run(channel, messageId);
}

export async function replayArchive(
  db: DatabaseSync, channels: ReadonlySet<string>, botId: string, verified?: Verified,
  onProgress?: (count: number) => void,
) {
  if (!valid(botId)) throw new Error("無效機器人身分");
  if (!channels.size) throw new Error("缺少記憶頻道");
  for (const id of channels) {
    if (!valid(id) || (verified && !valid(verified.guilds.get(id) ?? ""))) throw new Error("缺少頻道歸屬");
  }
  const stats = { candidates: 0, processed: 0, stale: 0, saved: 0 };
  // 舊訊息回填的 seq 可能反序。Discord ID 以長度、數字字串排序，跨頻道依發言先後處理。
  // 分頁讀完即釋放 SQLite 讀取鎖，等待推論時不占用長交易。
  const mark = verified ? processedMessages(db) : undefined;
  // 分頁查詢使用相同的排序鍵，避免每 500 筆都重排整份歷史。純預覽不修改資料庫。
  if (verified) db.exec("CREATE INDEX IF NOT EXISTS idx_wm_replay_order ON channel_messages(length(message_id), message_id)");
  const ids = [...channels];
  const page = db.prepare(`
    SELECT channel_id, message_id, created_at, author_id, content
      ${verified ? ", EXISTS(SELECT 1 FROM working_memory_processed p WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id) AS done" : ""}
    FROM channel_messages m ${verified ? "INDEXED BY idx_wm_replay_order" : ""}
    WHERE channel_id IN (${ids.map(() => "?").join(",")}) AND author_id <> ?
      AND message_id NOT GLOB '*[^0-9]*'
      AND created_at < ? AND (length(message_id), message_id) > (?, ?)
    ORDER BY length(message_id), message_id LIMIT 500`);
  let after = "";
  const now = Date.now();
  while (true) {
    await yieldLoop();
    if (verified?.stopped?.()) break;
    const rows = page.all(...ids, botId, verified?.before ?? now + 1, after.length, after);
    if (!rows.length) break;
    for (const row of rows) {
      after = String(row.message_id);
      const at = Number(row.created_at);
      if (!valid(after) || !valid(String(row.author_id)) ||
          !Number.isSafeInteger(at) || at <= 0 || at > now || typeof row.content !== "string") continue;
      const text = row.content.trim();
      // 不重播短答、管理指令或其他人的轉述。只送出單則可獨立判斷的自述。
      if (!/^(?:我(?!們)|(?:以後|請|可以)?叫我|(?:請)?用.{1,12}回[覆答]我)/u.test(text) || skip(text)) continue;
      stats.candidates++;
      if (!verified) continue;
      const channel = String(row.channel_id);
      if (row.done) { stats.stale++; continue; }
      if (verified.stopped?.()) return stats;
      const member = { guildId: verified.guilds.get(channel)!, userId: String(row.author_id) };
      const turn = { id: after, at, text, channel, auto: true, replay: true };
      const status = verified.process ? await verified.process(member, turn)
        : (await verified.profiles.turn(owner(member), turn)).status;
      if (status === "interrupted") return stats;
      if (status === "failed") continue;
      mark!(channel, after);
      if (status === "stale") stats.stale++;
      else stats.processed++;
      if (status === "saved") stats.saved++;
      if (stats.candidates % 100 === 0) onProgress?.(stats.candidates);
    }
  }
  return stats;
}
