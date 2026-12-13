import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { ChannelArchiveStore } from "../../src/memory/archive.ts";
import { openProfiles, openProfileStore, owner } from "../bot-memory.ts";
import { replayArchive, processedMessages } from "../src/profile/replay.ts";
import { resetProfile } from "../src/profile/state.ts";
import { WorkingProfiles } from "../src/profile/working.ts";
import type { ChatCompleter } from "../../src/core/llm.js";

const id=(n:number)=>String(700000000000000000n+BigInt(n));
const guildId=id(1),channelId=id(2),bot=id(3),userId=id(4),peer=id(5),other=id(6);
const member={guildId,userId},account=owner(member);
const channels=new Set([channelId,other]),guilds=new Map([...channels].map(ch=>[ch,guildId]));
const day=86400000,now=Date.now();
const phrase="今日摸魚（1/1）";
function message(i:number,content:string,authorId=userId,ch=channelId) {
  return {channelId:ch,messageId:id(i+200),createdAt:now-(1300-i%20)*day,authorId,speaker:authorId===userId?"本人":"他人",content};
}
const lines=Array.from({length:12},(_,i)=>message(i,i<3?phrase:"來看水獺先生"+i));
const pick:ChatCompleter={async complete(messages){
  const data=JSON.parse(String(messages[1]!.content));
  if (data.candidates) return JSON.stringify({accept:[data.candidates[0].id]});
  const term=data.styles.find((c:{term:string})=>c.term.includes("水獺先生"));
  const joke=data.jokes.find((c:{term:string})=>c.term.includes("摸魚"));
  return JSON.stringify({styles:[term?.id??0],jokes:joke?[joke.id]:[]});
}};

async function setup(t:TestContext,client=pick,ttl=0) {
  const db=new DatabaseSync(":memory:");
  const archive=new ChannelArchiveStore(db);
  const mark=processedMessages(db);
  function insert(rows:typeof lines) {
    archive.upsertMany(rows);
    for (const r of rows) mark(r.channelId,r.messageId,false,false,true);
  }
  insert(lines);
  const store=await openProfileStore(".",db);
  t.after(async()=>{await store.close();db.close();});
  let calls=0;
  const profiles=new WorkingProfiles(store,{async complete(messages){calls++;return client.complete(messages);}},()=>now,"discord",ttl);
  const run=()=>replayArchive(db,channels,bot,{profiles,guilds});
  return {db,insert,profiles,run,calls:()=>calls,read:()=>profiles.read(account)};
}

test("已完成的自述補算歷史用語，跨日舉證、同日比較、複核、快取及重設",async t=>{
  const {db,run,calls,read,insert}=await setup(t,{async complete(m){
    assert.doesNotMatch(String(m[1]!.content),/單獨的私句|密碼|別頻道|\d{17}/);
    return pick.complete(m);
  }});
  insert([message(20,"單獨的私句",peer),message(23,"水獺先生",peer),message(24,"另一個",bot),
    message(25,"密碼不可記"),message(26,"別頻道",userId,other)]);
  const stats=await run();
  assert.equal(stats.processed,0);
  assert.equal(calls(),2);
  const {profile}=await read();
  const style=profile.說話習慣![0]!;
  assert.match(style.value,/20\d\d\/\d\d\/\d\d～.+水獺先生/);
  assert.equal(style.observation?.total,12);
  assert.equal(style.observation?.recent,0);
  assert.equal(style.observation?.peerTotal,2);
  assert.equal(style.observation?.matchedTotal,2);
  assert.equal(profile.專屬玩笑![0]!.observation?.days,3);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_style_evidence WHERE 發言者='本人' AND 原始發言 IS NOT NULL").get()?.n,6);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_facts WHERE 欄位類型='固定'").get()?.n,2);
  await run();
  assert.equal(calls(),2);
  const raw=String(db.prepare("SELECT workingMemory FROM mastra_resources").get()?.workingMemory);
  const reset=JSON.parse(resetProfile(raw).json);
  assert.deepEqual(reset.profile,{});
  assert.equal(reset.styleChecks,undefined);
});

test("手動與忘記阻擋歷史回灌，還原可撤回整次統計，期限外不送審",async t=>{
  const {profiles,run,read,calls}=await setup(t);
  await run();
  assert.equal((await profiles.turn(account,{text:"還原上一筆",at:now+1,id:id(50)})).status,"restored");
  await run();
  assert.deepEqual((await read()).profile,{});
  await profiles.turn(account,{text:"記住 說話習慣=有時使用語助詞",at:now+2,id:id(51)});
  await profiles.turn(account,{text:"忘記 專屬玩笑",at:now+3,id:id(52)});
  await run();
  assert.equal((await read()).profile.說話習慣?.[0]?.source,"manual");
  assert.equal(calls(),2);
  const expired=await setup(t,pick,365);
  await expired.run();
  assert.equal(expired.calls(),0);
});

test("拒絕玩笑、無效編號、推論期間來源異動不會留下錯誤結果或完成標記",async t=>{
  let phase=0;
  const s=await setup(t,{async complete(m){
    if (!phase) return '{"styles":[99],"jokes":[]}';
    if (phase===1) s.db.prepare("UPDATE channel_messages SET content=? WHERE message_id=?").run("改過",lines[11]!.messageId);
    if (JSON.parse(String(m[1]!.content)).candidates) return '{"accept":[]}';
    return pick.complete(m);
  }});
  await assert.rejects(s.run(),/編號/);
  phase++;
  await assert.rejects(s.run(),/變更/);
  assert.equal((await s.read()).styleChecks,undefined);
  phase++;
  await s.run();
  assert.equal((await s.read()).profile.專屬玩笑,undefined);
  assert.ok((await s.read()).profile.說話習慣);
});

test("即時訊息只更新已同步頻道的作者，未寫入逐則進度，也不帶到其他頻道",async t=>{
  const db=new DatabaseSync(":memory:");
  const archive=new ChannelArchiveStore(db);
  const profiles=await openProfiles(".",{database:db,auto:true,replayEnabled:true,ttlDays:0,channels,
    changed:()=>{},isIdle:()=>true,client:pick},Date.now,15000,10);
  t.after(async()=>{await profiles.close();db.close();});
  await profiles.replay(guilds,bot,now);
  for (const row of lines) profiles.observe(member,row.channelId);
  archive.upsertMany([...lines,...lines.map((r,i)=>message(i+40,r.content,peer))]);
  for (let i=0;i<100 && !(await profiles.view(member)).facts.length;i++) await wait(20);
  assert.equal((await profiles.view(member,channelId)).facts.length,2);
  assert.equal((await profiles.view(member,other)).facts.length,0);
  assert.equal((await profiles.view({...member,userId:peer})).facts.length,0);
  assert.equal((await profiles.view({...member,guildId:other})).facts.length,0);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_processed").get()?.n,0);
});

test("複核期間本人要求忘記，舊推論不能覆蓋新決定",async t=>{
  const s=await setup(t,{async complete(m){
    if (JSON.parse(String(m[1]!.content)).candidates)
      await s.profiles.turn(account,{text:"忘記 專屬玩笑",id:id(66),at:now});
    return pick.complete(m);
  }});
  await assert.rejects(s.run(),/依據已變更/);
  await s.run();
  assert.equal(s.calls(),2);
  assert.deepEqual((await s.read()).profile,{});
});

test("跨日句式保留三段變化的原文，群內共用梗不宣稱歸屬",async t=>{
  const s=await setup(t,{async complete(m){
    const data=JSON.parse(String(m[1]!.content));
    if (data.candidates) return JSON.stringify({accept:[data.candidates[0].id]});
    const choice=data.jokes.find((c:{term:string})=>c.term==="今日任務");
    assert.equal(new Set(choice.examples.map((x:{text:string})=>x.text)).size,3);
    return JSON.stringify({styles:[],jokes:[choice.id]});
  }});
  s.insert([message(40,"今日任務吃魚"),message(41,"今日任務睡覺"),message(42,"今日任務下班"),
    message(60,"今日任務看海",peer)]);
  await s.run();
  const joke=(await s.read()).profile.專屬玩笑![0]!;
  assert.match(joke.value,/群內的梗「今日任務」/);
  assert.equal(joke.observation?.peerHits,1);
});
