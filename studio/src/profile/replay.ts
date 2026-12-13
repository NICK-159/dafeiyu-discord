import type { DatabaseSync } from "node:sqlite";
import { setImmediate as yieldLoop } from "node:timers/promises";
import type { Member } from "../../../src/memory/working.js";
import type { WorkingProfiles } from "./working.ts";
import type { ChatCompleter } from "../../../src/core/llm.js";
import { judgeBatch, batchSize, safeText, type BatchLine } from "./batch.ts";
import { Relations, type RelationTurn } from "./relations.ts";
import { validPeer } from "./relation-extract.ts";
import { affirmative, confirmation } from "./confirmation.ts";
import { collectSamples } from "./style.ts";
import { declaredInteraction } from "./interaction.ts";

export function valid(id: string) { return /^\d{17,20}$/.test(id); }
export function owner(member: Member) {
  if (!valid(member.guildId) || !valid(member.userId)) throw new Error("缺少 Discord 成員身分");
  return member.guildId + ":" + member.userId;
}

type Verified = {
  profiles: WorkingProfiles;
  guilds: ReadonlyMap<string, string>;
  before?: number;
  onlyStyles?:ReadonlySet<string>;
  styleProgress?:(checked:number,total:number,updated:number)=>void;
  invalidate?:(member:Member)=>void;
  run?: (task:(client:ChatCompleter)=>Promise<void>) => Promise<"done"|"failed"|"interrupted">;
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
  if (!hasBatch(db)) db.exec("ALTER TABLE working_memory_processed ADD COLUMN batch INTEGER NOT NULL DEFAULT 0");
  const mark = db.prepare(`INSERT INTO working_memory_processed(channel_id,message_id,interaction,relations,batch) VALUES (?,?,?,?,?)
    ON CONFLICT(channel_id,message_id) DO UPDATE SET interaction=max(interaction,excluded.interaction),relations=max(relations,excluded.relations),batch=max(batch,excluded.batch)`);
  return (channel: string, messageId: string, interaction=false,relations=false,batch=false) => mark.run(channel,messageId,Number(interaction),Number(relations),Number(batch));
}

function hasBatch(db:DatabaseSync) {
  return db.prepare("PRAGMA table_info(working_memory_processed)").all().some(c=>c.name==="batch");
}
function hasRelations(db:DatabaseSync) {
  return db.prepare("PRAGMA table_info(working_memory_processed)").all().some(c=>c.name==="relations");
}
function hasInteraction(db:DatabaseSync) {
  return db.prepare("PRAGMA table_info(working_memory_processed)").all().some(c=>c.name==="interaction");
}

export function styleProgressLog(checked:number,total:number,updated:number) {
  if (checked===total || checked%5===0)
    console.log("[memory] 說話習慣與梗｜已檢查 "+checked+" / "+total+" 位｜更新 "+updated+" 位");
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
    let text = total ? `已處理 ${done} / ${total} 則（${percent.toFixed(1)}%）` : "沒有符合條件的歷史對話";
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

// 短答只查看同頻道前一則，並透過 Bot 的 Discord 回覆 ID 查證原發言者。
// 由後往前回填的封存不能以 seq 判斷相鄰。舊資料庫的唯讀預覽也不能執行遷移。
function confirmedAnswer(db: DatabaseSync, botId: string) {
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
    if (!previous || typeof row.content !== "string" || !affirmative(row.content)) return;
    const q = previous.get(Number(row.seq), botId);
    if (!q || typeof q.content !== "string") return;
    const question = { text:q.content, at:Number(q.created_at) };
    if (confirmation(question,row.content,Number(row.created_at))) return question;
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
  const mark=verified && processedMessages(db);
  const relations=new Relations(db,!!verified,verified?.invalidate);
  const questionFor=confirmedAnswer(db,botId);
  const columns=db.prepare("PRAGMA table_info(channel_messages)").all().map(c=>c.name);
  const progress=hasBatch(db)?`(SELECT p.batch FROM working_memory_processed p
    WHERE p.channel_id=m.channel_id AND p.message_id=m.message_id)`:"0";
  const ids=[...channels];
  if (verified) db.exec("CREATE INDEX IF NOT EXISTS idx_wm_replay_order ON channel_messages(length(message_id),message_id)");
  const page=db.prepare(`SELECT seq,channel_id,message_id,author_id,created_at,content,
    ${columns.includes("member_refs")?"member_refs":"NULL"} AS refs,
    ${columns.includes("reply_to_id")?"reply_to_id":"NULL"} AS reply,${progress} AS done
    FROM channel_messages m WHERE channel_id IN (${ids.map(()=>"?").join(",")})
    AND created_at<? AND message_id NOT GLOB '*[^0-9]*' AND (length(message_id),message_id)>(?,?)
    ORDER BY length(message_id),message_id LIMIT 500`);
  type Row={seq:number;event:RelationTurn;raw:string;masked:string;reply:string;done:boolean};
  const rows:Row[]=[];
  const now=Date.now();
  let after="";
  while (true) {
    await yieldLoop();
    if (verified?.stopped?.()) return stats;
    const items=page.all(...ids,verified?.before??now+1,after.length,after);
    if (!items.length) break;
    for (const r of items) {
      after=String(r.message_id);
      const seq=Number(r.seq),at=Number(r.created_at),channelId=String(r.channel_id),userId=String(r.author_id);
      if (!valid(after) || !valid(userId) || !Number.isSafeInteger(at) || at<=0 || at>now ||
          typeof r.content!=="string" || r.content.includes("§")) continue;
      const raw=r.content,text=raw.replace(/[\r\n\t]+/g," ").trim();
      if (!text || text.length>400) continue;
      let memberRefs;
      try { memberRefs=r.refs?validPeer.array().parse(JSON.parse(String(r.refs))):[]; }
      catch { continue; }
      const event={channelId,userId,at,id:after,text,botId,guildId:verified?.guilds.get(channelId)??"",memberRefs};
      const masked=safeText(relations.mask(event).text);
      if (!masked || !safeText(text.replaceAll("@",""))) continue;
      const done=r.done===1;
      rows.push({seq,event,masked,raw,reply:String(r.reply??""),done});
      if (userId===botId) continue;
      stats.candidates++;
      if (done) stats.stale++;
    }
  }
  let failed=0;
  const report=(final:boolean)=>onProgress?.({total:stats.candidates,done:stats.stale+stats.processed,failed,final});
  report(stats.candidates===stats.stale);
  if (!verified || !mark) return stats;

  const current=db.prepare(`SELECT 1 FROM channel_messages m WHERE seq=? AND channel_id=? AND message_id=?
    AND author_id=? AND content=? AND created_at=?`);
  const unchanged=({seq,event:e,raw}:Row)=>!!current.get(seq,e.channelId,e.id,e.userId,raw,e.at);
  const run=verified.run??(async task=>{await task(verified.profiles.client);return "done" as const;});
  // 依 Discord 時序分批。同頻道前後各三行只供理解跨邊界的問答，不重複寫入。
  const prior=new Map<string,Row[]>();
  try {
    for (let start=0;!verified.onlyStyles && start<rows.length && !verified.stopped?.();) {
      const channel=rows[start]!.event.channelId;
      let end=start;
      while (end<rows.length && end-start<batchSize && rows[end]!.event.channelId===channel) end++;
      const chunk=rows.slice(start,end);
      const before=prior.get(channel)??[];
      prior.set(channel,[...before,...chunk].slice(-3));
      start=end;
      const targets=new Set(chunk.filter(r=>!r.done && r.event.userId!==botId));
      if (!targets.size) continue;
      const batch=[...before,...chunk,...rows.slice(end,end+3).filter(r=>r.event.channelId===channel)];
      const result=await run(async client=>{
        const active=batch.filter(unchanged);
        const names=new Map<string,string>([[botId,"Bot"]]);
        const chat:BatchLine[]=active.map(row=>{
          const {userId,at}=row.event;
          if (!names.has(userId)) names.set(userId,"U"+names.size);
          const reply=active.findIndex(r=>r.event.id===row.reply);
          return {speaker:names.get(userId)!,at,text:row.masked,target:targets.has(row),...(reply<0?{}:{reply})};
        });
        const findings=await judgeBatch(chat,client);
        if (!active.every(unchanged)) throw Error("歷史發言已變更");
        for (const [line,row] of active.entries()) {
          if (!targets.has(row)) continue;
          if (verified.stopped?.()) return;
          const e=row.event,member={guildId:e.guildId,userId:e.userId};
          const account=owner(member);
          const found=findings.get(line);
          const relation=relations.prepare(e,true)??(found?.pair?async()=>relations.confirmedPair(e,found.pair!):undefined);
          const question=questionFor({seq:row.seq,content:row.raw,created_at:e.at});
          const declared=declaredInteraction(e.text,e.at);
          const base={channel,auto:true,replay:true,id:e.id,text:e.text,at:e.at};
          let status="ignored";
          if (question || declared || found?.facts.length) {
            const assessed=question || declared?undefined:found?.facts.filter(f=>e.text.includes(f.evidence.value));
            const outcome=await verified.profiles.turn(account,{...base,question,assessed,
              interactionOnly:!question && !declared && !assessed},client);
            status=outcome.status;
          }
          if (relation && (await verified.profiles.turn(account,{...base,relation},client)).status==="saved") status="saved";
          mark(channel,e.id,!!declared,!!relation,true);
          targets.delete(row);
          if (status==="stale") stats.stale++;
          else stats.processed++;
          if (status==="saved") {
            stats.saved++;
            verified.invalidate?.(member);
          }
        }
      });
      if (result==="interrupted") break;
      if (result==="failed") failed+=targets.size;
      else stats.stale+=targets.size;
      report(false);
    }
  } finally { report(true); }

  // 習慣依整段歷史判斷，與逐則自述的 batch 進度分開。已完成的封存也能補算。
  for (const channel of channels) {
    const guildId=verified.guilds.get(channel)!;
    const group=rows.filter(r=>r.event.channelId===channel && r.event.userId!==botId);
    const index=new Map(group.map(r=>[r.event.id,r]));
    const users=[...new Set(group.map(r=>r.event.userId))].filter(id=>
      !verified.onlyStyles || verified.onlyStyles.has(channel+":"+id));
    if (!users.length) continue;
    const samples=collectSamples(group.map(r=>({...r.event,text:r.masked})).sort((a,b)=>a.at-b.at));
    const current=(ids:Set<string>)=>!verified.stopped?.() && [...ids].every(id=>unchanged(index.get(id)!));
    let checked=0,updated=0;
    verified.styleProgress?.(0,users.length,0);
    for (const userId of users) {
      await yieldLoop();
      if (verified.stopped?.()) return stats;
      const member={guildId,userId};
      const status=await run(async client=>{
        if (await verified.profiles.refreshStyle(owner(member),userId,channel,samples,client,current)) {
          updated++;
          verified.invalidate?.(member);
        }
      });
      if (status==="interrupted") return stats;
      verified.styleProgress?.(++checked,users.length,updated);
    }
  }
  return stats;
}
