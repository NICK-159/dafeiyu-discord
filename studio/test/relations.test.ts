import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {ChannelArchiveStore} from "../../src/memory/archive.ts";
import {buildTextReplyContext} from "../../src/discord/reply-context.ts";
import type {ChatCompleter} from "../../src/core/llm.ts";
import {openProfiles} from "../bot-memory.ts";
import {processedMessages} from "../src/profile/replay.ts";
import {parseRelations,approveRelations} from "../src/profile/relation-extract.ts";

const id=(n:number)=>String(100000000000000001n+BigInt(n));
const guildId=id(10),room=id(11),botId=id(12),second=id(13);
const a={guildId,userId:id(1)},b={guildId,userId:id(2)},c={guildId,userId:id(3)};
const names=["","小白","阿明","小黑","阿明"];
const client:ChatCompleter={async complete(messages) {
  const {candidates}=JSON.parse(String(messages[1]!.content));
  assert.doesNotMatch(String(messages[1]!.content),/阿明|小白|小黑|\d{17}/);
  if (!candidates) return "[]";
  return JSON.stringify({accept:candidates.map((p:{id:number})=>p.id)});
}};
async function setup(t:TestContext) {
  const db=new DatabaseSync(":memory:");
  const archive=new ChannelArchiveStore(db);
  const changes:string[]=[];
  const wm=await openProfiles(".",{database:db,client,auto:true,replayEnabled:true,ttlDays:0,
    channels:new Set([room,second]),isIdle:()=>true,changed:m=>changes.push(m.userId)});
  t.after(async()=>{await wm.close();db.close();});
  let seq=30;
  const since=Date.now()-300000;
  function record(who:number,content:string,n=seq++,channelId=room) {
    const row={authorId:id(who),speaker:names[who]!,content,channelId,createdAt:since+n,messageId:id(n)};
    archive.upsertMany([row]);
    return row;
  }
  record(1,"早");record(2,"嗨");record(3,"安");
  const send=async(who:number,text:string,n=seq++,refs:number[]=[],channelId=room)=>{
    const m={guildId,userId:id(who)};
    await wm.learn({...m,session:wm.observe(m,channelId),text,answer:"",channelId,botId,at:since+n,id:id(n),
      relationOnly:true,memberRefs:refs.map(i=>({name:names[i]!,id:id(i)}))});
  };
  const facts=(member=a,ch=room)=>wm.relations!(member,ch).map(r=>r.value).join(" ");
  const current=()=>db.prepare("SELECT * FROM working_memory_relations").all();
  return {db,wm,current,send,facts,record,changes};
}

test("多重關係依時間、情境及方向合併，雙方各自陳述，否認後不送出有爭議的內容",async t=>{
  const {send,current,facts,wm,db,changes}=await setup(t);
  await send(1,"阿明是我同事，也是我 FF14 的固定團隊友",70);
  assert.equal(current().length,2);
  assert.equal(current()[0]?.甲名稱,"小白");
  assert.equal(current()[0]?.乙名稱,"阿明");
  assert.equal(facts(b),"");
  await send(1,"我和阿明是朋友",71);
  await send(2,"小白是我的好友",72);
  assert.equal(current().length,3);
  assert.match(facts(),/朋友（雙方確認/);
  assert.match(facts(b),/朋友（雙方確認/);
  assert.doesNotMatch(facts(b),/同事|FF14/);
  await send(1,"阿明是我的師父",73);
  await send(2,"小白是我的徒弟",74);
  assert.match(facts(),/本人為徒弟，對方為師父（雙方確認/);
  assert.match(facts(b),/本人為師父，對方為徒弟（雙方確認/);
  await send(1,"阿明已經不是我同事了",80);
  await send(1,"阿明是我同事",60);
  assert.match(facts(),/同事（已結束/);
  assert.match(facts(),/FF14／遊戲隊友/);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_relation_history WHERE 關係='同事'").get()?.n,3);
  changes.length=0;
  await send(2,"小白已經不是我朋友了",81);
  assert.ok(changes.includes(a.userId));
  assert.match(wm.relations!(a)[0]!.value,/說法不一致/);
  assert.doesNotMatch(facts(),/朋友/);
  assert.equal(facts(a,second),"");
  assert.equal(facts({...a,guildId:id(55)}),"");
  const reply=async(isMemoryChannel:boolean)=>(await buildTextReplyContext({workingMemory:wm},{
    guildId,channelId:room,authorId:a.userId,speaker:"小白",baseText:"阿明",isMemoryChannel,
  })).replyOptions.formatMemory?.(800)??"";
  assert.match(await reply(true),/FF14/);
  assert.doesNotMatch(await reply(false),/FF14/);
  assert.equal(await wm.manage(b,"undo"),"restored");
  assert.match(facts(),/朋友（雙方確認/);
  await send(2,"小白已經不是我朋友了",81);
  assert.match(facts(),/朋友（雙方確認/);
});

test("群組存成員與角色，不產生成員兩兩關係。本人退出優先於他人舊說法",async t=>{
  const {send,current,facts,wm}=await setup(t);
  await send(1,"我、阿明、小黑是同一個 FF14 固定團");
  await send(1,"我在 FF14 固定團擔任團長");
  await send(2,"我在 FF14 固定團當坦克");
  assert.equal(current().length,3);
  assert.ok(current().every(x=>x.類型==="group"));
  assert.match(facts(),/本人（團長）/);
  assert.match(facts(b),/本人（坦克）/);
  assert.equal(facts(c),"");
  await send(3,"我退出 FF14 固定團了");
  assert.match(facts(),/小黑（已結束/);
  await send(3,"我加入 FF14 固定團了");
  assert.match(facts(),/小黑（本人確認/);
  await send(1,"阿明是我師父");
  await wm.manage(a,"forget","群組關係");
  assert.doesNotMatch(facts(),/固定團/);
  assert.match(facts(),/師父/);
  assert.match(facts(b),/坦克/);
});

test("舊封存補判、Discord 提及可消歧、明確忘記和重播進度各自有效",async t=>{
  const {db,wm,record,facts,current}=await setup(t);
  record(4,"午安");
  record(1,"阿明是我的主管",80);
  const row=record(1,"@阿明 是我的師父",81);
  const archive=new ChannelArchiveStore(db);
  archive.upsertMany([{...row,memberRefs:[{id:b.userId,name:"阿明"}]}]);
  record(1,"小黑是我朋友",82);
  processedMessages(db)(room,id(82));
  const replay=()=>wm.replay(new Map([[room,guildId]]),botId,Date.now());
  await replay();
  assert.match(facts(),/師父/);
  assert.match(facts(),/小黑/);
  assert.doesNotMatch(facts(),/主管/);
  assert.equal(current().length,2);
  assert.ok(current().some(x=>x.成員甲===b.userId && x.關係==="師徒"));
  await replay();
  assert.equal(current().length,2);
  await wm.manage(a,"clear");
  db.exec("DELETE FROM working_memory_processed");
  await replay();
  assert.equal(current().length,0);
});

test("動態關係必須逐字來自當事人，模型僅能選有效編號，拒絕玩笑、主觀感受與第三方",async t=>{
  const {send,facts,wm}=await setup(t);
  await send(1,"我覺得阿明很討厭");
  await send(1,"阿明是我的兒子 XD");
  await send(1,"阿明是小黑的室友");
  await send(1,"阿明是我的主管嗎？");
  await send(1,"我朋友說阿明是我主管");
  assert.equal(facts(),"");
  await send(1,"阿明是我的羽球搭檔");
  assert.match(facts(),/羽球搭檔/);
  const p=parseRelations("我和阿明是登山夥伴",a.userId,[{name:"阿明",id:b.userId}],[]);
  assert.deepEqual(await approveRelations({complete:async()=>'{"accept":[]}'},p),[]);
  await assert.rejects(approveRelations({complete:async()=>'{"accept":[123]}'},p));
  await wm.manage(a,"forget","成員關係");
  await send(1,"阿明是我的羽球搭檔");
  assert.equal(facts(),"");
});

test("明確回覆用原作者辨識你，未指定對象及對 Bot 的回覆都不建立；認識年數不能當成友情",async t=>{
  const {db,wm,record,facts,current}=await setup(t);
  const source=record(2,"最近如何",90);
  const reply=record(1,"你是我的同學",91);
  record(1,"你是我的朋友",92);
  const toBot=record(1,"你是我的主管",93);
  const archive=new ChannelArchiveStore(db);
  archive.upsertMany([{...reply,replyToId:source.messageId},
    {...source,authorId:botId,messageId:id(89),createdAt:source.createdAt-1},
    {...toBot,replyToId:id(89)}]);
  record(1,"我跟阿明認識十年了",94);
  await wm.replay(new Map([[room,guildId]]),botId,Date.now());
  assert.equal(current().length,2);
  assert.match(facts(),/同學/);
  assert.match(facts(),/相識十年/);
  assert.doesNotMatch(facts(),/主管|朋友/);
});

test("相反的師徒說法均暫緩，不把身分推給另一人；不同遊戲可以有各自隊友關係",async t=>{
  const {send,facts,current}=await setup(t);
  await send(1,"阿明是我的師父");
  await send(2,"小白是我的師父");
  assert.equal(facts(),"");
  assert.equal(facts(b),"");
  assert.ok(current().every(r=>r.狀態==="說法不一致"));
  await send(1,"阿明是我 FF14 的隊友");
  await send(1,"阿明是我 APEX 的隊友");
  assert.match(facts(),/FF14／遊戲隊友/);
  assert.match(facts(),/APEX／遊戲隊友/);
});
