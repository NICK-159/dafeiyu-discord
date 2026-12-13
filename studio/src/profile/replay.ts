import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Member } from "../../../src/memory/working.js";
import type { WorkingProfiles } from "./working.ts";
import { skip } from "./extract.ts";
import { hasMemoryCue } from "./evidence.ts";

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

type Progress = { total: number; done: number; failed: number; final: boolean };

// 包含上次完成的進度，估時只採計本輪實際完成的數量。
export function replayProgressLog(write: (line: string) => void = console.log, now = () => performance.now()) {
  let start: number | undefined;
  let baseline = 0;
  let lastTime = 0;
  let lastDone = -1;
  let lastFailed = 0;
  return ({ total, done, failed, final }: Progress) => {
    const time = now();
    if (start === undefined) {
      start = time;
      baseline = done;
    } else {
      if (done === lastDone && failed === lastFailed) return;
      if (!final && done - lastDone < 50 && time - lastTime < 10_000) return;
    }
    lastDone = done;
    lastFailed = failed;
    lastTime = time;
    const remaining = total - done;
    const percent = remaining ? Math.min(99.9, done / total * 100) : 100;
    let text = total ? `已處理 ${done} / ${total} 則（${percent.toFixed(1)}%）` : "沒有符合條件的歷史自述";
    text += `｜剩餘 ${remaining} 則`;
    if (failed) text += `（含 ${failed} 則待重試）`;
    const completed = done - baseline;
    if (!final && !failed && remaining && completed >= 5 && time - start >= 1000) {
      const seconds = Math.ceil((time - start) * remaining / completed / 1000);
      text += `｜預估還需 ${seconds < 60 ? seconds + " 秒" : Math.ceil(seconds / 60) + " 分鐘"}`;
    }
    write("[memory] 歷史整理進度｜" + text);
  };
}

export function candidateText(content: unknown) {
  if (typeof content !== "string") return;
  const text = content.trim();
  if (text.length>400 || /^(?:請)?(?:記住|忘記|略過|還原上一筆|待確認|記憶歷史)/u.test(text)) return;
  if (hasMemoryCue(text)) return text;
  if (/^(?:我(?!們)|(?:以後|請|可以)?叫我|(?:請)?用.{1,12}回[覆答]我)/u.test(text) && !skip(text)) return text;
}

export async function replayArchive(
  db: DatabaseSync, channels: ReadonlySet<string>, botId: string, verified?: Verified,
  onProgress?: (progress: Progress) => void,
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
  const hasMarks = verified || db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='working_memory_processed'").get();
  const ids = [...channels];
  // 先統計本輪符合條件的訊息，只保留待處理的封存序號，不讓整批聊天原文常駐記憶體。
  const pending: number[] = [];
  const page = db.prepare(`
    SELECT seq, message_id, created_at, author_id, content
      ${hasMarks ? ", EXISTS(SELECT 1 FROM working_memory_processed p WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id) AS done" : ""}
    FROM channel_messages m ${verified ? "INDEXED BY idx_wm_replay_order" : ""}
    WHERE channel_id IN (${ids.map(() => "?").join(",")}) AND author_id <> ?
      AND message_id NOT GLOB '*[^0-9]*'
      AND created_at < ? AND (length(message_id), message_id) > (?, ?)
    ORDER BY length(message_id), message_id LIMIT 500`);
  let after = "";
  const now = Date.now();
  while (true) {
    await yieldLoop();
    if (verified?.stopped?.()) return stats;
    const rows = page.all(...ids, botId, verified?.before ?? now + 1, after.length, after);
    if (!rows.length) break;
    for (const row of rows) {
      after = String(row.message_id);
      const at = Number(row.created_at);
      if (!valid(after) || !valid(String(row.author_id)) ||
          !Number.isSafeInteger(at) || at <= 0 || at > now || typeof row.content !== "string") continue;
      if (!candidateText(row.content)) continue;
      stats.candidates++;
      if (row.done) stats.stale++;
      else if (verified) pending.push(Number(row.seq));
    }
  }
  let failed = 0;
  const report = (final: boolean) => onProgress?.({
    total: stats.candidates, done: stats.stale + stats.processed, failed, final,
  });
  report(!pending.length);
  if (!verified || !mark || !pending.length) return stats;

  const read = db.prepare(`SELECT channel_id, message_id, author_id, created_at, content,
    EXISTS(SELECT 1 FROM working_memory_processed p WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id) AS done
    FROM channel_messages m WHERE seq=?`);
  try {
    for (const seq of pending) {
      if (verified.stopped?.()) break;
      const row = read.get(seq);
      const text = candidateText(row?.content);
      if (!row || !text || row.done) {
        // 排隊期間可能已完成、被刪除或編輯成不再符合條件的內容。
        stats.stale++;
        report(false);
        continue;
      }
      const channel = String(row.channel_id);
      const member = { guildId: verified.guilds.get(channel)!, userId: String(row.author_id) };
      const turn = { id: String(row.message_id), at: Number(row.created_at), text, channel, auto: true, replay: true };
      const status = verified.process ? await verified.process(member, turn)
        : (await verified.profiles.turn(owner(member), turn)).status;
      if (status === "interrupted") break;
      if (status === "failed") failed++;
      else {
        mark(channel, turn.id);
        if (status === "stale") stats.stale++;
        else stats.processed++;
        if (status === "saved") stats.saved++;
      }
      report(false);
    }
  } finally {
    report(true);
  }
  return stats;
}
