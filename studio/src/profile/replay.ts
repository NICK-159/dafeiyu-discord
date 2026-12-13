import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Member } from "../../../src/memory/working.js";
import type { WorkingProfiles } from "./working.ts";
import { skip } from "./extract.ts";
import { hasMemoryCue } from "./evidence.ts";
import { Relations } from "./relations.ts";
import { relationCue,validPeer } from "./relation-extract.ts";
import { affirmative, confirmation } from "./confirmation.ts";
import { declaredInteraction, InteractionHistory, type Signal } from "./interaction.ts";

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
  invalidate?:(member:Member)=>void;
  process?: (member: Member, turn: ReplayTurn) => Promise<string>;
  stopped?: () => boolean;
};

// 封存序號與發言時間都可能反序。只記已完成的訊息，不因較新的訊息已處理而忽略後補的舊頁。
export function processedMessages(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS working_memory_processed (
    channel_id TEXT NOT NULL, message_id TEXT NOT NULL, interaction INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(channel_id, message_id)
  ) WITHOUT ROWID`);
  if (!hasInteraction(db)) db.exec("ALTER TABLE working_memory_processed ADD COLUMN interaction INTEGER NOT NULL DEFAULT 0");
  if (!hasRelations(db)) db.exec("ALTER TABLE working_memory_processed ADD COLUMN relations INTEGER NOT NULL DEFAULT 0");
  const mark = db.prepare(`INSERT INTO working_memory_processed(channel_id,message_id,interaction,relations) VALUES (?,?,?,?)
    ON CONFLICT(channel_id,message_id) DO UPDATE SET interaction=max(interaction,excluded.interaction),relations=max(relations,excluded.relations)`);
  return (channel: string, messageId: string, interaction=false,relations=false) => mark.run(channel,messageId,Number(interaction),Number(relations));
}

function hasRelations(db:DatabaseSync) {
  return db.prepare("PRAGMA table_info(working_memory_processed)").all().some(c=>c.name==="relations");
}
function hasInteraction(db:DatabaseSync) {
  return db.prepare("PRAGMA table_info(working_memory_processed)").all().some(c=>c.name==="interaction");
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
  if (declaredInteraction(text,0) || hasMemoryCue(text)) return text;
  if (/^(?:我(?!們)|(?:以後|請|可以)?叫我|(?:請)?用.{1,12}回[覆答]我)/u.test(text) && !skip(text)) return text;
}

// 短答只查看同頻道前一則，並透過 Bot 的 Discord 回覆 ID 查證原發言者。
// 由後往前回填的封存不能以 seq 判斷相鄰。舊資料庫的唯讀預覽也不能執行遷移。
function replayCandidate(db: DatabaseSync, botId: string) {
  const linked = db.prepare("PRAGMA table_info(channel_messages)").all().some(c => c.name === "reply_to_id");
  const previous = linked ? db.prepare(`
    SELECT q.content, q.created_at
    FROM channel_messages a
    JOIN channel_messages q ON q.channel_id=a.channel_id AND q.message_id=(
      SELECT m.message_id FROM channel_messages m
      WHERE m.channel_id=a.channel_id AND m.created_at BETWEEN a.created_at-120000 AND a.created_at
        AND (length(m.message_id),m.message_id)<(length(a.message_id),a.message_id)
      ORDER BY m.created_at DESC, length(m.message_id) DESC, m.message_id DESC LIMIT 1)
    JOIN channel_messages origin ON origin.channel_id=q.channel_id AND origin.message_id=q.reply_to_id
    WHERE a.seq=? AND q.author_id=? AND origin.author_id=a.author_id
      AND (length(origin.message_id),origin.message_id)<(length(q.message_id),q.message_id)
      AND (a.reply_to_id IS NULL OR a.reply_to_id=q.message_id)`) : undefined;
  return (row: Record<string,unknown>) => {
    const text = candidateText(row.content);
    if (text) return { text, question: undefined };
    if (!previous || typeof row.content !== "string" || !affirmative(row.content)) return;
    const q = previous.get(Number(row.seq), botId);
    if (!q || typeof q.content !== "string") return;
    const question = { text:q.content, at:Number(q.created_at) };
    if (confirmation(question,row.content,Number(row.created_at))) return { text:row.content.trim(), question };
  };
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
  // 共用進度表，舊版已讀的訊息只需補判新增的互動線索。
  const candidates=new Map<number,{id:string; done:boolean; interaction:boolean; relation?:boolean; pattern?:Signal}>();
  const history=new InteractionHistory();
  const candidate = replayCandidate(db,botId);
  const doneSQL=hasMarks?`(SELECT ${hasInteraction(db)?"p.interaction":"0"} FROM working_memory_processed p
    WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id)`:"NULL";
  const relationStore=new Relations(db,!!verified,verified?.invalidate);
  const refSQL=db.prepare("PRAGMA table_info(channel_messages)").all().some(c=>c.name==="member_refs")?"member_refs":"NULL";
  const relationSQL=hasMarks && hasRelations(db)?`(SELECT p.relations FROM working_memory_processed p
    WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id)`:"NULL";
  const relationFor=(row:Record<string,unknown>)=>{
    const text=String(row.content),channelId=String(row.channel_id);
    if (!relationCue(text)) return;
    const refs=row.refs?validPeer.array().parse(JSON.parse(String(row.refs))):[];
    return relationStore.prepare({text,channelId,guildId:verified?.guilds.get(channelId)??"",userId:String(row.author_id),
      at:Number(row.created_at),id:String(row.message_id),botId,memberRefs:refs},true);
  };
  const page = db.prepare(`
    SELECT seq, channel_id, message_id, created_at, author_id, content, ${doneSQL} AS processed,${refSQL} AS refs,${relationSQL} AS rel_done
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
      const seq=Number(row.seq);
      if (row.rel_done===1 || relationFor(row)) {
        candidates.set(seq,{id:after,done:row.rel_done===1,interaction:false,relation:true});
        continue;
      }
      const declared=!!declaredInteraction(row.content,at);
      if (!declared) history.add(row.channel_id+":"+row.author_id,row.content,at,seq,after,row.processed===1);
      if (candidate(row)) candidates.set(seq,{id:after,done:declared?row.processed===1:row.processed!==null,interaction:declared});
    }
  }
  for (const {last,signal} of history.results(now)) {
    candidates.set(last.seq,{id:last.id,done:last.done,interaction:true,pattern:signal});
  }
  stats.candidates=candidates.size;
  const pending=[...candidates].filter(([,job])=>!job.done).sort(([,a],[,b])=>
    a.id.length-b.id.length || (a.id<b.id?-1:a.id>b.id?1:0));
  stats.stale=stats.candidates-pending.length;
  let failed = 0;
  const report = (final: boolean) => onProgress?.({
    total: stats.candidates, done: stats.stale + stats.processed, failed, final,
  });
  report(!pending.length);
  if (!verified || !mark || !pending.length) return stats;

  const read = db.prepare(`SELECT seq, channel_id, message_id, author_id, created_at, content,
    ${doneSQL} AS processed,${refSQL} AS refs,${relationSQL} AS rel_done
    FROM channel_messages m WHERE seq=?`);
  try {
    for (const [seq,job] of pending) {
      if (verified.stopped?.()) break;
      const row = read.get(seq);
      const match = row && candidate(row);
      const relation=job.relation && row?relationFor(row):undefined;
      if (!row || String(row.message_id)!==job.id || (job.relation?!relation:!match && !job.pattern) ||
          (job.relation?row.rel_done===1:job.interaction?row.processed===1:row.processed!==null)) {
        // 排隊期間可能已完成、被刪除或編輯成不再符合條件的內容。
        stats.stale++;
        report(false);
        continue;
      }
      const channel = String(row.channel_id);
      const member = { guildId: verified.guilds.get(channel)!, userId: String(row.author_id) };
      const turn = { id: String(row.message_id), at: Number(row.created_at), text:match?.text??String(row.content),
        question:match?.question,relation,channel,auto:true,replay:true,pattern:job.pattern,
        interactionOnly:row.processed!==null || !match };
      const status = verified.process ? await verified.process(member, turn)
        : (await verified.profiles.turn(owner(member), turn)).status;
      if (status === "interrupted") break;
      if (status === "failed") failed++;
      else {
        mark(channel,turn.id,job.interaction,job.relation);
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
