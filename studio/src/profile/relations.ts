import type { DatabaseSync } from "node:sqlite";
import type { ChatCompleter } from "../../../src/core/llm.js";
import type { Member } from "../../../src/memory/working.js";
import { approveRelations, parseRelations, relationCue, tokenize, validPeer, type Candidate, type Peer } from "./relation-extract.ts";

export const pairKey="成員關係", groupKey="群組關係";
const dimensions="guild,channel,area,a,b,tag,scope";
const statusSQL=`CASE WHEN area='group' AND max(CASE WHEN author=a THEN ended END)=1 THEN '已結束'
          WHEN area='group' AND max(CASE WHEN author=a THEN ended END)=0 THEN '本人確認'
          WHEN min(ended)<>max(ended) THEN '說法不一致'
          WHEN min(ended)=1 THEN '已結束'
          WHEN tag IN ('師徒','親子','上下屬','手足','師生') AND EXISTS(
            SELECT 1 FROM wm_relation_latest opposing WHERE opposing.guild=l.guild AND opposing.channel=l.channel
              AND opposing.area='pair' AND opposing.a=l.b AND opposing.b=l.a
              AND opposing.tag=l.tag AND opposing.scope=l.scope AND opposing.ended=0) THEN '說法不一致'
          WHEN area='pair' AND count(*)=2 THEN '雙方確認'
          WHEN area='group' THEN '團員陳述' ELSE '單方陳述' END`;
export function installRelations(db:DatabaseSync) {
  const archive=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel_messages'").get();
  const display=(alias:"l"|"e",id:"a"|"b"|"author")=>archive?
    `(SELECT m.speaker FROM channel_messages m WHERE m.channel_id=${alias}.channel AND m.author_id=${alias}.${id}
       ORDER BY m.created_at DESC,m.seq DESC LIMIT 1)`:"NULL";
  db.exec(`
    CREATE TABLE IF NOT EXISTS wm_relation_events (
      guild TEXT NOT NULL,channel TEXT NOT NULL,author TEXT NOT NULL,mid TEXT NOT NULL,at INTEGER NOT NULL,
      area TEXT NOT NULL CHECK(area IN ('pair','group')),a TEXT NOT NULL,b TEXT NOT NULL,
      tag TEXT NOT NULL,scope TEXT NOT NULL,display_scope TEXT NOT NULL,
      name_a TEXT NOT NULL,name_b TEXT NOT NULL,role_a TEXT NOT NULL,role_b TEXT NOT NULL,
      ended INTEGER NOT NULL CHECK(ended IN (0,1)),
      PRIMARY KEY(guild,channel,author,mid,area,a,b,tag,scope)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS wm_relation_owner ON wm_relation_events(guild,author,at);
    CREATE INDEX IF NOT EXISTS wm_relation_lookup ON wm_relation_events(${dimensions},author,at DESC);
    CREATE TABLE IF NOT EXISTS wm_relation_undone(
      guild TEXT NOT NULL,author TEXT NOT NULL,channel TEXT NOT NULL,mid TEXT NOT NULL,
      PRIMARY KEY(guild,author,channel,mid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS wm_relation_removed(
      guild TEXT NOT NULL,author TEXT NOT NULL,area TEXT NOT NULL,at INTEGER NOT NULL,
      PRIMARY KEY(guild,author,area)
    ) WITHOUT ROWID;
    CREATE VIEW IF NOT EXISTS working_memory_relation_history AS
      SELECT guild AS 伺服器,channel AS 頻道,author AS 陳述人,${display("e","author")} AS 陳述人名稱,mid AS 訊息ID,
        CASE area WHEN 'pair' THEN '成員' ELSE '群組' END AS 類型,
        a AS 成員甲,COALESCE(NULLIF(name_a,''),${display("e","a")}) AS 甲名稱,
        b AS 成員乙,COALESCE(NULLIF(name_b,''),${display("e","b")}) AS 乙名稱,tag AS 關係,display_scope AS 情境或群組,role_a AS 甲身分,role_b AS 乙身分,
        CASE ended WHEN 1 THEN '已結束' ELSE '建立或更新' END AS 變更,
        datetime(at/1000,'unixepoch','+8 hours') AS 發言時間,
        datetime(lead(at) OVER (PARTITION BY ${dimensions},author ORDER BY at,length(mid),mid)/1000,'unixepoch','+8 hours') AS 下次變更時間
      FROM wm_relation_events e;
    CREATE VIEW IF NOT EXISTS wm_relation_latest AS
      SELECT * FROM (SELECT e.*,row_number() OVER
        (PARTITION BY ${dimensions},author ORDER BY at DESC,length(mid) DESC,mid DESC) AS rn
        FROM wm_relation_events e) WHERE rn=1;
    CREATE VIEW IF NOT EXISTS working_memory_relations AS
      SELECT guild AS 伺服器,channel AS 頻道,area AS 類型,
        a AS 成員甲,COALESCE(${display("l","a")},max(NULLIF(name_a,''))) AS 甲名稱,
        b AS 成員乙,COALESCE(${display("l","b")},max(NULLIF(name_b,''))) AS 乙名稱,tag AS 關係,
        scope AS 情境鍵, max(display_scope) AS 情境或群組,
        COALESCE(max(CASE WHEN a=author THEN NULLIF(role_a,'') END),max(role_a)) AS 甲身分,
        COALESCE(max(CASE WHEN b=author THEN NULLIF(role_b,'') END),max(role_b)) AS 乙身分,
        ${statusSQL} AS 狀態,
        count(*) AS 來源人數,datetime(max(at)/1000,'unixepoch','+8 hours') AS 最後陳述時間
      FROM wm_relation_latest l GROUP BY ${dimensions};
  `);
}

const aliases=new Map([
  ["同僚","同事"],["公司同事","同事"],["好朋友","朋友"],["好友","朋友"],["朋友關係","朋友"],
  ["隊友","遊戲隊友"],["固定團隊友","遊戲隊友"],["上司","主管"],["下屬","部屬"],
  ["師傅","師父"],["老闆","主管"],["姐姐","姊姊"],
]);
const directed=[
  ["師徒","師父","徒弟"],["上下屬","主管","部屬"],["師生","老師","學生"],
  ["手足","哥哥","弟弟"],["手足","姊姊","妹妹"],["親子","父親","子女"],["親子","母親","子女"],["委託","委託人","繪師"],
] as const;
const symmetric=new Set(["朋友","現實朋友","同學","大學同學","同事","室友","遊戲隊友","共同開發者","搭檔","合作夥伴","直播搭檔","互嘴","合夥人"]);
const normalize=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
function edge(author:string,c:Candidate) {
  const peer=c.peer;
  if (c.area==="group") return {a:peer?.id??author,b:"",nameA:peer?.name??"",nameB:"",tag:"成員",roleA:c.role,roleB:""};
  if (!peer) return;
  const label=aliases.get(c.label)??c.label;
  const pair=directed.find(([,first,second])=>first===label || second===label);
  let tag=label,roleA=label,roleB=label,first=author<peer.id;
  if (label==="相識") roleA=roleB="相識"+c.role;
  else if (pair) {
    if (c.side==="together") return;
    tag=pair[0];
    const senior=pair[1]===label;
    first=(c.side==="self")===senior;
    roleA=senior?label:tag==="手足"?"年長手足":tag==="親子"?"家長":pair[1];
    roleB=!senior?label:tag==="手足"?"年幼手足":pair[2];
  } else if (!symmetric.has(label) && !/(?:搭檔|夥伴|拍檔|鄰居|同學|朋友|同好|隊友|同窗)$/.test(label) && c.side!=="together") {
    // 不知道反向稱謂的動態種類保留原方向，不推測對方的身分。
    first=c.side==="self";
    roleB="";
  }
  return {a:first?author:peer.id,b:first?peer.id:author,nameA:first?"":peer.name,
    nameB:first?peer.name:"",tag,roleA,roleB};
}

export interface RelationTurn extends Member {
  channelId:string;id:string;at:number;text:string;memberRefs?:Peer[];botId?:string;
}
export class Relations {
  private readonly db:DatabaseSync;
  private readonly archive:boolean;
  private readonly hasReplies:boolean;
  private readonly cache=new Map<string,Peer[]>();
  private readonly invalidate?:(member:Member)=>void;
  constructor(db:DatabaseSync,install=true,invalidate?:(member:Member)=>void) {
    this.invalidate=invalidate;
    this.db=db;
    if (install) installRelations(db);
    this.hasReplies=db.prepare("PRAGMA table_info(channel_messages)").all().some(r=>r.name==="reply_to_id");
    this.archive=!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='channel_messages'").get();
  }
  private people(channel:string,bot:string,cache:boolean) {
    if (!this.archive) return [];
    const known=cache && this.cache.get(channel);
    if (known) return known;
    const people=this.db.prepare("SELECT DISTINCT author_id,speaker FROM channel_messages WHERE channel_id=? AND author_id<>?")
      .all(channel,bot).map(r=>({id:String(r.author_id),name:String(r.speaker)}));
    if (cache) this.cache.set(channel,people);
    return people;
  }
  // 僅允許由本機目錄唯一解析的對象。代號限當行使用，模型無法指定帳號。
  mask(event:RelationTurn) {
    const mentions=(event.memberRefs??[]).filter(p=>p.id!==event.botId && validPeer.safeParse(p).success);
    return tokenize(event.text,this.people(event.channelId,event.botId??"",true),mentions,event.userId,true);
  }
  confirmedPair(event:RelationTurn,label:string) {
    const {text,refs}=this.mask(event);
    if (refs.length!==1 || !text.includes(label) || !symmetric.has(aliases.get(label)??label) ||
        /不是|不再|以前|曾經|別人|他|她|聽說|如果|反串|開玩笑|[?？]/u.test(text)) return false;
    return this.write(event,[{area:"pair",peer:refs[0],label,scope:"",role:"",side:"together",end:false}]);
  }
  prepare(event:RelationTurn,cache=false) {
    if (!relationCue(event.text)) return;
    const mentions=(event.memberRefs??[]).filter(p=>p.id!==event.botId && validPeer.safeParse(p).success);
    let text=event.text;
    if (this.hasReplies && !mentions.length && /^(?:你是我|我是你|我跟你|我和你|你跟我|你和我)/u.test(text) && event.botId) {
      const to=this.db.prepare(`SELECT q.author_id AS id,q.speaker AS name FROM channel_messages m
        JOIN channel_messages q ON q.channel_id=m.channel_id AND q.message_id=m.reply_to_id
        WHERE m.channel_id=? AND m.message_id=? AND m.author_id=? AND m.content=? AND q.created_at<=m.created_at`)
        .get(event.channelId,event.id,event.userId,event.text);
      const peer=validPeer.safeParse(to);
      if (!peer.success || peer.data.id===event.userId || peer.data.id===event.botId) return;
      mentions.push(peer.data);
      text=text.replace("你","@"+peer.data.name);
    }
    const input=parseRelations(text,event.userId,this.people(event.channelId,event.botId??"",cache),mentions);
    if (!input.candidates.length) return;
    return async(client:ChatCompleter)=>{
      const accepted=await approveRelations(client,input);
      return this.write(event,accepted);
    };
  }
  // 對方補充、撤回或否認時，讓同一對關係與群組的舊提示失效。
  private affected(member:Member) {
    if (!this.invalidate) return [];
    return this.db.prepare(`SELECT DISTINCT x.author FROM wm_relation_events e
      JOIN wm_relation_events x ON x.guild=e.guild AND x.channel=e.channel AND x.area=e.area
        AND ((x.a=e.a AND x.b=e.b) OR (x.a=e.b AND x.b=e.a)) AND x.tag=e.tag AND x.scope=e.scope
      WHERE e.guild=? AND e.author=? AND x.author<>e.author`).all(member.guildId,member.userId);
  }
  private notify(member:Member,others:ReturnType<Relations["affected"]>) {
    for(const row of others) this.invalidate?.({guildId:member.guildId,userId:String(row.author)});
  }

  private write(event:RelationTurn,items:Candidate[]) {
    if (!items.length) return false;
    const {guildId:g,channelId:ch,userId:u,id,at}=event;
    if (this.db.prepare("SELECT 1 FROM wm_relation_undone WHERE guild=? AND author=? AND channel=? AND mid=?").get(g,u,ch,id)) return false;
    const insert=this.db.prepare(`INSERT OR IGNORE INTO wm_relation_events
      SELECT ?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,? WHERE NOT EXISTS(
        SELECT 1 FROM wm_relation_removed WHERE guild=? AND author=? AND area=? AND at>=?)`);
    let changed=false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for(const c of items) {
        const e=edge(u,c);
        if (!e || (c.area==="pair" && (e.a===e.b || e.a!==u && e.b!==u))) continue;
        const r=insert.run(g,ch,u,id,at,c.area,e.a,e.b,e.tag,normalize(c.scope),c.scope,
          e.nameA,e.nameB,e.roleA,e.roleB,Number(c.end),g,u,c.area,at);
        if (r.changes) changed=true;
      }
      this.db.exec("COMMIT");
    } catch(e) {this.db.exec("ROLLBACK");throw e;}
    if (changed) this.notify(event,this.affected(event));
    return changed;
  }

  forget(member:Member,at:number,key?:string) {
    const {guildId:g,userId:u}=member;
    const others=this.affected(member);
    let deleted=false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const area of key===pairKey?["pair"]:key===groupKey?["group"]:["pair","group"]) {
        this.db.prepare(`INSERT INTO wm_relation_removed VALUES(?,?,?,?) ON CONFLICT(guild,author,area)
          DO UPDATE SET at=max(at,excluded.at)`).run(g,u,area,at);
        if (this.db.prepare("DELETE FROM wm_relation_events WHERE guild=? AND author=? AND area=? AND at<=?").run(g,u,area,at).changes) deleted=true;
      }
      this.db.exec("COMMIT");
    } catch(e) {this.db.exec("ROLLBACK");throw e;}
    if (deleted) this.notify(member,others);
    return deleted;
  }

  undo(member:Member,lastProfileAt:number,now:number) {
    const latest=this.db.prepare("SELECT at,mid,channel,area FROM wm_relation_events WHERE guild=? AND author=? ORDER BY at DESC,length(mid) DESC,mid DESC LIMIT 1")
      .get(member.guildId,member.userId);
    if (!latest || Number(latest.at)<=lastProfileAt || Number(latest.at)>=now) return false;
    const others=this.affected(member);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM wm_relation_events WHERE guild=? AND author=? AND channel=? AND mid=?")
        .run(member.guildId,member.userId,String(latest.channel),String(latest.mid));
      this.db.prepare("INSERT OR IGNORE INTO wm_relation_undone VALUES(?,?,?,?)")
        .run(member.guildId,member.userId,String(latest.channel),String(latest.mid));
      this.db.exec("COMMIT");
    } catch(e) {this.db.exec("ROLLBACK");throw e;}
    this.notify(member,others);
    return true;
  }

  // 僅讀當事人自己說過的資料。另一方的說法只用來判斷是否相符，不把原文、其他頻道或其他人的私下記憶帶進回覆。
  facts(member:Member,allowed:ReadonlySet<string>,channel?:string) {
    if (channel && !allowed.has(channel)) return [];
    // 熱路徑先限制本人及頻道，再以複合索引查該對象的最新說法。管理介面的全庫檢視不放進每輪回覆。
    const rows=this.db.prepare(`SELECT * FROM (SELECT e.*,row_number() OVER
      (PARTITION BY ${dimensions} ORDER BY at DESC,length(mid) DESC,mid DESC) AS rn
      FROM wm_relation_events e WHERE guild=? AND author=? AND (? IS NULL OR channel=?))
      WHERE rn=1 ORDER BY at DESC`)
      .all(member.guildId,member.userId,channel??null,channel??null)
      .filter(r=>allowed.has(String(r.channel)));
    if (!rows.length) return [];
    const status=this.db.prepare(`SELECT ${statusSQL} AS state,max(at) AS at FROM wm_relation_latest l
      WHERE guild=? AND channel=? AND area=? AND a=? AND b=? AND tag=? AND scope=? GROUP BY ${dimensions}`);
    const result=new Map<string,{key:string;label:string;lines:string[];summary:string[]}>();
    for(const row of rows) {
      const combined=status.get(member.guildId,row.channel!,row.area!,row.a!,row.b!,row.tag!,row.scope!);
      if (!combined) continue;
      const state=String(combined.state);
      if (channel && state==="說法不一致") continue;
      const pair=row.area==="pair",first=row.a===member.userId;
      const other=first?row.b:row.a;
      const name=String(first?row.name_b:row.name_a);
      const scope=String(row.display_scope);
      const bucket=JSON.stringify([row.channel,row.area,pair?other:row.scope]);
      const group=result.get(bucket)??{key:pair?pairKey:groupKey,label:pair?name:scope,lines:[] as string[],summary:[] as string[]};
      const who=pair?"":first?"本人":String(row.name_a);
      const mine=first?row.role_a:row.role_b, theirs=first?row.role_b:row.role_a;
      const direction=mine===theirs?String(mine):[mine?"本人為"+mine:"",theirs?"對方為"+theirs:""].filter(Boolean).join("，");
      const description=pair?(scope?scope+"／":"")+direction:who+(row.role_a?"（"+row.role_a+"）":"");
      const date=new Date(Number(combined.at)+28800000).toISOString().slice(0,10);
      group.lines.push(description+"（"+state+"，"+date+"）");
      // 每次按來源與狀態組合摘要。更正或撤回立即生效，不再請模型重述。
      const detail=pair
        ? state==="已結束"?"已結束的關係為"+description:
          (state==="雙方確認"?"雙方都提過":"僅本人提過")+description
        : description+(state==="已結束"?"已離開":state==="本人確認"?"已自行確認加入":"由團員提及");
      group.summary.push(detail+"（"+date+"）");
      result.set(bucket,group);
    }
    return [...result.values()].map(r=>({
      key:r.key,source:"channel" as const,value:r.label+"｜"+r.lines.join("、"),
      summary:(r.key===pairKey?"關於":"群組「")+r.label+(r.key===pairKey?"，":"」，")+r.summary.join("，")+"。",
    }));
  }
}
