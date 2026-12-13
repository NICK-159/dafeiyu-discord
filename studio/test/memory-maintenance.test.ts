import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Client } from "discord.js";
import { syncMemoryChannels } from "../../src/discord/discord.js";
import { ChannelArchiveStore } from "../../src/memory/archive.js";
import { MemoryStore } from "../../src/memory/memory.js";
import { resetDiscordMemory } from "../../src/memory/db-reset.js";
import { openProfiles, openProfileStore, owner } from "../bot-memory.ts";
import { replayProgressLog, processedMessages } from "../src/profile/replay.ts";
import { replayArchive, verifyChannels } from "../memory-replay.ts";
import { WorkingProfiles } from "../src/profile/working.ts";
import { configureProfiles } from "../src/profile/views.ts";
import { collectSamples,planStyle } from "../src/profile/style.ts";
import { declaredInteraction } from "../src/profile/interaction.ts";
import { isField } from "../src/profile/schema.ts";
import type { ChatCompleter } from "../../src/core/llm.js";

const guildId = "111111111111111111";
const channel = "222222222222222222";
const bot = "333333333333333333";
const userId = "444444444444444444";
const second = "555555555555555555";
const account = owner({ guildId, userId });
const channels = new Set([channel]);
const guilds = new Map([[channel, guildId]]);
const id = (n: number) => String(700000000000000000n + BigInt(n));
const client: ChatCompleter = {
  async complete(messages) {
    const input = JSON.parse(String(messages[1]!.content));
    if (input.candidates) return JSON.stringify({accept:input.candidates.map((c:{id:number})=>c.id)});
    if (input.chat) return JSON.stringify(input.chat.split("\n").flatMap((row:string)=>{
      const match=/^(\d+) (U\d+) (.+)/u.exec(row);
      if (!match) return [];
      const line=Number(match[1]),speaker=match[2],text=match[3]!;
      const language=text.match(/英文|日文|中文/)?.[0];
      const value=language??text.match(/游泳|畫畫/)?.[0];
      return value?[{line,speaker,field:language?"偏好語言":"興趣",value}]:[];
    }));
    const text = Array.isArray(input) ? input.at(-1).text : input.本人本輪 ?? input.本人發言;
    const language = text.match(/英文|日文|中文/)?.[0];
    const value = language ?? (text.includes("游泳") ? "游泳" : "畫畫");
    if (Array.isArray(input)) return JSON.stringify([{line:input.length-1,field:language?"偏好語言":"興趣",value}]);
    return JSON.stringify([{field:language ? "偏好語言" : "興趣",op:"ADD",value,evidence:text}]);
  },
};

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),"dafeiyu-maintenance-"));
  const dbPath = join(root, "history.sqlite");
  const file = join(root, "data/studio/discord-profiles.db");
  const db = new DatabaseSync(dbPath);
  t.after(async () => {
    db.close();
    await rm(root, { recursive:true, force:true, maxRetries:4 });
  });
  const archive = new ChannelArchiveStore(db);
  const message = (seq: number, content: string, authorId = userId, channelId = channel) => ({
    messageId:id(seq), channelId, authorId, speaker:"同名", content, createdAt:1000+seq,
  });
  return { root, dbPath, db, file, archive, message };
}

test("兩個檢視表分開標示固定、自訂與手動、自動，移除設備欄位不影響原文、其餘狀態或舊進度",async t=>{
  const {root,db,archive,message}=setup(t);
  const legacy=new MemoryStore(db);
  legacy.set("guild:"+guildId,userId,"喜歡的歌手","A",{source:"manual",ownerName:"同名"});
  archive.upsertMany([message(1,"我的興趣是游泳"),message(2,"我電腦16G")]);
  const store=await openProfileStore(root,db);
  try {
    for (const name of ["RAM","GPU","CPU","作業系統"]) assert.equal(isField(name),false);
    const item={value:"16G",source:"statement",messageId:id(2),updatedAt:1002,expiresAt:null};
    const raw={profile:{RAM:[item],GPU:[item],CPU:[item],作業系統:[item],興趣:[{...item,messageId:id(1),value:"游泳"}],
        稱呼:[{...item,messageId:"manual",source:"manual",value:"魚友"}],
        常用軟體:[{...item,value:"過期",expiresAt:1003}]},
      history:[{at:1002,reason:"自動",actions:["ADD"],before:{},after:{RAM:[item]}}],
      pending:[{field:"RAM",value:"32G",reason:"unclear",at:1002}],removed:[["RAM",12],["GPU",10],["作業系統",9],["CPU",5],["偏好語言",13]],
      lastReplay:{[channel]:id(2)}};
    db.prepare("INSERT INTO mastra_resources VALUES(?,?,'{}','2025','2025')").run("discord:"+"a".repeat(64),JSON.stringify(raw));
    configureProfiles(db);
    configureProfiles(db);
    const state=JSON.parse(String(db.prepare("SELECT workingMemory FROM mastra_resources").get()!.workingMemory));
    for (const name of ["RAM","GPU","CPU","作業系統"]) assert.equal(state.profile[name],undefined);
    assert.deepEqual(state.pending,[]);
    assert.deepEqual(state.history,[]);
    assert.deepEqual(state.removed,[["偏好語言",13]]);
    assert.deepEqual(state.lastReplay,raw.lastReplay);
    assert.equal(archive.count(channel),2);
    const rows=db.prepare("SELECT * FROM working_memory_facts").all();
    assert.deepEqual(rows.map(r=>[r.欄位,r.欄位類型,r.寫入方式].join("/")).sort(),
      ["興趣/固定/自動","稱呼/固定/手動","喜歡的歌手/動態自訂/手動"].sort());
    assert.equal(rows.find(r=>r.欄位==="興趣")?.原始發言,"我的興趣是游泳");
    assert.equal(db.prepare("SELECT 分類 FROM working_memory_fields WHERE 欄位='聊天風格'").get()?.分類,"互動偏好");
    assert.equal(db.prepare("SELECT * FROM working_memory_fields WHERE 欄位 IN ('RAM','GPU','CPU','作業系統')").get(),undefined);
  } finally {await store.close();}
});

test("歷史補讀分開處理個人慣用語、梗與回覆偏好，既有進度只補一次",async t=>{
  const {root,db,archive,message}=setup(t);
  const day=86400000,now=Date.now();
  const msg=(n:number,text:string)=>({...message(n,text),createdAt:now-(20-n)*day});
  const phrase="又到了摸魚任務（1/1）";
  archive.upsertMany([msg(1,phrase),msg(2,phrase),msg(3,phrase),msg(4,"嗨 XD"),msg(5,"XD"),
    msg(6,"啊XD"),msg(7,"XDDD"),msg(8,"XD"),msg(9,"以後跟我聊天直接講重點"),
    msg(10,"我們的梗是「水底放假」"),msg(11,"以後講話不要太正式"),msg(12,"我電腦16G"),msg(13,"吃飯囉"),msg(14,"睡了")].reverse());
  db.exec("CREATE TABLE working_memory_processed(channel_id TEXT,message_id TEXT,PRIMARY KEY(channel_id,message_id)) WITHOUT ROWID");
  db.prepare("INSERT INTO working_memory_processed VALUES(?,?)").run(channel,id(9));
  const store=await openProfileStore(root,db);
  let calls=0;
  const profiles=new WorkingProfiles(store,{async complete(messages){
    const input=JSON.parse(String(messages[1]!.content));
    if (input.chat && !input.candidates) return "[]";
    calls++;
    if (input.styles) return JSON.stringify({styles:[input.styles.find((s:{term:string})=>s.term==="XD").id],jokes:[0]});
    if (!input.text) return '{"accept":[0]}';
    assert.ok(input.candidates);
    return JSON.stringify({accept:input.text.includes("太正式")?[]:[0]});
  }},()=>now,"discord");
  try {
    const run=()=>replayArchive(db,channels,bot,{profiles,guilds});
    const first=await run();
    const state=await profiles.read(account);
    assert.equal(first.saved,2);
    assert.equal(calls,5);
    assert.equal(state.profile.專屬玩笑?.[0]?.value,"水底放假");
    assert.match(state.profile.專屬玩笑?.[1]?.value??"",/摸魚任務/);
    assert.deepEqual(state.profile.聊天風格?.map(x=>x.value),["以後跟我聊天直接講重點"]);
    assert.match(state.profile.說話習慣?.[0]?.value??"",/曾用「XD」/);
    assert.equal((await run()).processed,0);
    assert.equal(calls,5);
    await profiles.turn(account,{id:id(17),text:"忘記 專屬玩笑",at:now-4*day});
    archive.upsertMany([msg(18,phrase)]);
    await run();
    assert.equal((await profiles.read(account)).profile.專屬玩笑,undefined);
  } finally {await store.close();}
});

test("同一天洗頻、換人、跨頻道、敏感訊息和單次抱怨不算個人習慣",()=>{
  const day=86400000;
  const rows=Array.from({length:12},(_,i)=>[
    {userId,at:day+i,id:id(i),text:"又是同一句玩笑"},
    {userId:id(i+30),at:day*i,id:id(i+30),text:"別人的玩笑話"},
    {userId,at:day*i,id:id(i+60),text:"密碼是不可記錄的 XD"},
  ]).flat();
  assert.equal(planStyle(collectSamples(rows),userId,channel,{profile:{},history:[],pending:[],removed:[]},15*day,0),undefined);
  for(const text of ["我偏好用日文回覆","不要廢話","今天跟我說話直接一點","我朋友的口頭禪是測試","我們的梗是密碼123"]) {
    assert.equal(declaredInteraction(text,day),undefined);
  }
});

test("預覽不寫入，重設後保留共用資料庫的手動值、忘記時間、歷史訊息與非 Discord 檔案", async t => {
  const { root, dbPath, db, archive, message } = setup(t);
  const legacy = new MemoryStore(db);
  legacy.set("guild:"+guildId, userId, "備註", "保留", { source:"manual" });
  legacy.set("guild:"+guildId, userId, "興趣", "舊值", { source:"channel" });
  archive.upsertMany([message(1,"我的興趣是游泳")]);
  archive.setExtractSeq(channel,userId,1);
  const store = await openProfileStore(root, db);
  try {
    const profiles = new WorkingProfiles(store,client,()=>2000,"discord");
    await replayArchive(db,channels,bot,{ profiles, guilds });
    await profiles.turn(account,{ id:id(2), at:1002, text:"記住 興趣=閱讀" });
    await profiles.turn(account,{ id:id(3), at:1003, text:"我常用的回覆語言是英文" });
    await profiles.turn(account,{ id:id(4), at:1004, text:"我常用的回覆語言是日文" });
    await profiles.turn(account,{ id:id(5), at:1005, text:"忘記 飲食偏好" });
    const state = await profiles.read(account);
    assert.equal(state.pending.length,1);
    assert.equal(state.profile.興趣?.length,2);
    const lab = new WorkingProfiles(store,client,()=>2000);
    await lab.turn(account,{ id:id(6), at:1006, text:"我的興趣是游泳" });
  } finally { await store.close(); }
  const preview = await resetDiscordMemory(dbPath,root,true);
  assert.equal(preview.clearedFacts,1);
  assert.equal(preview.clearedStates,1);
  assert.equal(preview.profiles.facts,2);
  assert.equal(preview.profiles.pending,1);
  assert.equal(preview.profiles.progress,1);
  assert.ok(preview.profiles.history>0);
  assert.equal(legacy.list("guild:"+guildId,userId).length,2);
  assert.deepEqual(await resetDiscordMemory(dbPath,root),preview);
  assert.equal(archive.count(channel),1);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_processed").get()?.n,0);
  assert.deepEqual(legacy.list("guild:"+guildId,userId),[{key:"備註",value:"保留"}]);
  assert.deepEqual((await resetDiscordMemory(dbPath,root)).profiles,{ facts:0, pending:0, progress:0, history:0 });
  const reopened = await openProfileStore(root, db);
  try {
    const profiles = new WorkingProfiles(reopened,client,()=>2000,"discord");
    const state = await profiles.read(account);
    assert.deepEqual(state.profile.興趣?.map(e=>e.value),["閱讀"]);
    assert.equal(state.profile.偏好語言,undefined);
    assert.equal(state.history.length,0);
    assert.equal(state.pending.length,0);
    assert.equal(state.replayed,undefined);
    assert.equal(state.lastReplay,undefined);
    assert.ok(state.removed.some(([field,at])=>field==="飲食偏好" && at===1005));
    assert.equal((await profiles.turn(account,{ id:id(7),at:1007,text:"還原上一筆" })).status,"unavailable");
    const lab = new WorkingProfiles(reopened,client,()=>2000);
    assert.equal((await lab.read(account)).profile.興趣?.[0]?.value,"游泳");
  } finally { await reopened.close(); }
});

test("Working Memory 格式異常會回滾舊記憶和擷取進度",async t=>{
  const {root,dbPath,db,archive} = setup(t);
  const legacy = new MemoryStore(db);
  legacy.set("guild:"+guildId,userId,"舊","保留",{source:"channel"});
  archive.setExtractSeq(channel,userId,5);
  const store = await openProfileStore(root, db);
  try {
    await new WorkingProfiles(store,client,()=>2000,"discord").turn(account,{id:id(1),at:1001,text:"我的興趣是游泳"});
  } finally { await store.close(); }
  db.exec("UPDATE mastra_resources SET workingMemory='{}'");
  await assert.rejects(resetDiscordMemory(dbPath,root));
  assert.equal(legacy.list("guild:"+guildId,userId).length,1);
  assert.equal(db.prepare("SELECT last_seq FROM memory_extract_state").get()?.last_seq,5);
});

test("重播按原發言順序，排除 Bot、敏感內容、指令與其他頻道，推論失敗後從該批接續",async t=>{
  const { root, db, archive, message } = setup(t);
  archive.upsertMany([message(8,"我的興趣是畫畫"),message(7,"我的興趣是游泳"),
    message(6,"我的興趣是游泳",bot),message(5,"我的密碼是非常秘密"),message(4,"忘記 興趣"),
    message(3,"我的興趣是畫畫",userId,second),message(2,"記住 偏好語言=錯誤"),message(1,"5090 啊")]);
  assert.equal((await replayArchive(db,channels,bot)).candidates,3);
  const store = await openProfileStore(root, db);
  let calls = 0;
  const profiles = new WorkingProfiles(store, {async complete(messages){
    if (++calls===2) throw new Error("暫時中斷");
    return client.complete(messages);
  }},()=>2000,"discord");
  try {
    const run = () => replayArchive(db,channels,bot,{profiles,guilds});
    await assert.rejects(run(),/暫時中斷/);
    assert.equal((await profiles.read(account)).lastReplay?.[channel],undefined);
    assert.deepEqual(await run(),{candidates:3,processed:3,stale:0,saved:2});
    assert.deepEqual((await profiles.read(account)).profile.興趣?.map(e=>e.value),["游泳","畫畫"]);
    assert.equal((await run()).stale,3);
    assert.equal(calls,4);
    await profiles.turn(account,{id:id(9),text:"忘記 興趣",at:1009});
  } finally { await store.close(); }
  await resetDiscordMemory(join(root,"history.sqlite"),root);
  const reopened = await openProfileStore(root, db);
  try {
    const profiles = new WorkingProfiles(reopened,client,()=>2000,"discord");
    assert.equal((await replayArchive(db,channels,bot,{profiles,guilds})).stale,2);
    assert.deepEqual((await profiles.read(account)).profile,{});
  } finally { await reopened.close(); }
});

test("倒序補讀只複核同頻道且由原作者確認的 Bot 問題，記憶來源和進度均指向本人的短答",async t=>{
  const {root,db,archive,message}=setup(t);
  const q="你常用 Krita 嗎？";
  const ask=(n:number,replyTo=1)=>({...message(n,q,bot),replyToId:id(replyTo)});
  archive.upsertMany([
    message(1,"聊聊電腦吧"),ask(2),{...message(3,"對啊"),replyToId:id(2)},
    ask(4),message(5,"是的",second),
    ask(6),message(7,"路過",second),message(8,"對啊"),
    ask(9),{...message(10,"對啊"),replyToId:id(1)},
    message(11,q,bot),message(12,"對啊"),
    ask(13),message(14,"不是"),ask(15),message(16,"嗯",userId,second),
    {...message(17,q,second),replyToId:id(1)},message(18,"沒錯"),
    ask(19),{...message(20,"是"),createdAt:121020},
  ].reverse());
  const store=await openProfileStore(root,db);
  const requests:unknown[]=[];
  try {
    const profiles=new WorkingProfiles(store,{async complete(messages){
      const data=JSON.parse(String(messages[1]!.content));
      if (!data.candidates) return "[]";
      requests.push(data);
      return '{"accept":[0]}';
    }},()=>2000,"discord");
    const run=()=>replayArchive(db,channels,bot,{profiles,guilds});
    assert.equal((await replayArchive(db,channels,bot)).candidates,11);
    assert.deepEqual(await run(),{candidates:11,processed:11,stale:0,saved:1});
    const item=(await profiles.read(account)).profile.常用軟體?.[0];
    assert.equal(item?.value,"Krita");
    assert.equal(item?.messageId,id(3));
    assert.equal(item?.updatedAt,1003);
    assert.equal((await run()).stale,11);
    assert.deepEqual(requests,[{chat:[{speaker:"Bot",text:q},{speaker:"A",text:"對啊"}],
      candidates:[{id:0,field:"常用軟體",value:"Krita"}]}]);
    assert.deepEqual(db.prepare("SELECT message_id FROM working_memory_processed").all().map(m=>m.message_id),[1,3,5,7,8,10,12,14,17,18,20].map(id));
  } finally {await store.close();}
});

test("只信任正式 Bot 回傳的伺服器對照，不接受私訊或頻道錯置", async () => {
  const verify = (isBot:boolean,record:unknown) => verifyChannels(channels, async route =>
    route==="/users/@me" ? {id:bot,bot:isBot} : record);
  const valid = {id:channel,guild_id:guildId};
  assert.deepEqual(await verify(true,valid),{botId:bot,guilds});
  await assert.rejects(verify(false,valid));
  await assert.rejects(verify(true,{id:channel}));
  await assert.rejects(verify(true,{...valid,id:second}));
});

test("自動整理僅限成功同步的允許頻道，即時已記錄的值不重複寫入，後補舊頁仍會處理",async t=>{
  const { root,db,archive,message } = setup(t);
  archive.upsertMany([message(7,"我的興趣是游泳"),message(8,"我的興趣是畫畫",userId,second),
    message(9,"我的興趣是畫畫",second),message(10,"我的興趣是游泳",second)]);
  let calls = 0;
  const changed:string[] = [];
  const profiles = await openProfiles(root,{
    channels, auto:true, ttlDays:0, database:db,replayEnabled:true, isIdle:()=>true, changed:m=>changed.push(m.userId),
    client:{complete(messages){calls++;return client.complete(messages);}},
  },()=>2000);
  try {
    const member = {guildId,userId:second};
    await profiles.learn({...member,channelId:channel,id:id(9),text:"我的興趣是畫畫",answer:"",at:1009,
      session:profiles.observe(member,channel)});
    const sync = new Map([[channel,guildId],[second,guildId]]);
    await profiles.replay(new Map([[second,guildId]]),bot,1010);
    assert.equal(calls,2);
    await Promise.all([profiles.replay(sync,bot,1010),profiles.replay(sync,bot,1010)]);
    assert.equal(calls,4);
    assert.deepEqual(changed,[second,userId]);
    assert.deepEqual((await profiles.view({guildId,userId})).facts.map(f=>f.value),["游泳"]);
    await profiles.replay(sync,bot,1010);
    assert.equal(calls,4);
    archive.upsertMany([message(3,"我的回覆語言是中文")]);
    await profiles.replay(sync,bot,2000);
    assert.equal(calls,6);
    assert.ok((await profiles.view({guildId,userId})).facts.some(f=>f.value==="中文"));
    assert.equal((await profiles.view(member)).facts.length,2);
    await profiles.replay(sync,bot,2000);
    assert.equal(calls,6);
  } finally {await profiles.close();}
});

test("前景接手時中止歷史推論，閒置後重試同一則；關閉時保留未完成工作", {timeout:5000}, async t=>{
  const {root,db,archive,message}=setup(t);
  archive.upsertMany([message(1,"我的興趣是游泳")]);
  let idle=true;
  let attempts=0;
  const event = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  };
  const started=event();
  const resumed=event();
  const aborted=event();
  const profiles=await openProfiles(root,{
    channels,auto:true,ttlDays:0,database:db,replayEnabled:true,client,isIdle:()=>idle,changed:()=>{},
    replayClient:signal=>({async complete(messages) {
      attempts++;
      if (attempts===2 || attempts===3) return client.complete(messages);
      if (attempts===1) started.resolve(); else resumed.resolve();
      await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
      aborted.resolve();
      throw new Error("cancelled");
    }}),
  });
  const job=profiles.replay(guilds,bot,2000);
  await started.promise;
  idle=false;
  await aborted.promise;
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_processed").get()?.n,0);
  idle=true;
  await job;
  assert.equal(attempts,3);
  assert.equal((await profiles.view({guildId,userId})).facts[0]?.value,"游泳");
  archive.upsertMany([message(2,"我的興趣是畫畫")]);
  const next=profiles.replay(guilds,bot,2000);
  await resumed.promise;
  await profiles.close();
  await next;
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_processed").get()?.n,1);
});

test("模擬 Discord 頻道同步會自動整理歷史，缺少讀取權限的頻道即使已有封存也不會送出", {timeout:5000}, async t=>{
  const {root,db,archive,message}=setup(t);
  archive.upsertMany([message(7,"我的興趣是游泳"),message(8,"我的興趣是畫畫",userId,second)]);
  const allowed=new Set([channel,second]);
  const profiles=await openProfiles(root,{
    channels:allowed,auto:true,ttlDays:0,database:db,replayEnabled:true,client,isIdle:()=>true,changed:()=>{},
  });
  const discord = { channels: { fetch: async (id:string) => ({
    name:"測試",guild:{id:guildId,members:{me:{roles:{}}}},
    isTextBased:()=>true,permissionsFor:()=>({has:()=>id===channel}),
    messages:{fetch:async()=>new Map()},
  }) } } as unknown as Client;
  try {
    await syncMemoryChannels(discord,bot,{
      memoryChannels:allowed,workingMemory:profiles,archiveStore:archive,
    },2000);
    assert.deepEqual((await profiles.view({guildId,userId})).facts.map(f=>f.value),["游泳"]);
  } finally { await profiles.close(); }
});

test("模擬 Discord 同步保留 Bot 的回覆關係，未標記 Bot 的本人短答也能接續", async t => {
  const {root,db,archive}=setup(t);
  const profiles=await openProfiles(root,{
    channels,auto:true,ttlDays:0,database:db,replayEnabled:true,client,isIdle:()=>true,changed:()=>{},
  },()=>2000);
  const entries = ["來聊聊繪圖吧","你常用 Krita，對嗎？","對啊"].map((content,i)=>({
    id:id(i+1),channelId:channel,createdTimestamp:1000+i,content,system:false,webhookId:null,
    author:{id:i===1?bot:userId,bot:i===1,displayName:"測試"},
    reference:i===1?{channelId:channel,messageId:id(1)}:null,
    channel:{isDMBased:()=>false},
  }));
  let fetched=false;
  const discord={channels:{fetch:async()=>({
    name:"測試",guild:{id:guildId,members:{me:{roles:{}}}},
    isTextBased:()=>true,permissionsFor:()=>({has:()=>true}),
    messages:{fetch:async()=>{
      if (fetched) return new Map();
      fetched=true;
      return new Map(entries.reverse().map(item=>[item.id,item]));
    }},
  })}} as unknown as Client;
  try {
    await syncMemoryChannels(discord,bot,{memoryChannels:channels,workingMemory:profiles,archiveStore:archive},2000);
    assert.equal(archive.count(channel),3);
    assert.deepEqual((await profiles.view({guildId,userId})).facts.map(f=>f.value),["Krita"]);
  } finally { await profiles.close(); }
});

test("終端機進度會延續上輪，正確排除非候選、已完成與待重試訊息", async t => {
  const { root, db, archive, message } = setup(t);
  const lines: string[] = [];
  const log = () => replayProgressLog(line => lines.push(line));
  await replayArchive(db, channels, bot, undefined, log());
  assert.match(lines.pop()!, /沒有符合條件.*剩餘 0 則/);
  archive.upsertMany([message(1,"我的興趣是游泳"),message(2,"我的興趣是畫畫"),
    message(3,"我的興趣是寫字"), message(4,"我的興趣是攝影",bot), message(5,"5090 啊")]);
  processedMessages(db)(channel,id(1),false,false,true);
  const store = await openProfileStore(root,db);
  try {
    const profiles = new WorkingProfiles(store,client,()=>2000,"discord");
    const verified = {profiles,guilds,run:async () => "failed" as const};
    await replayArchive(db,channels,bot,verified,log());
    assert.match(lines[0]!,/已處理 1 \/ 4 則（25\.0%）｜剩餘 3 則/);
    assert.match(lines.at(-1)!,/已處理 1 \/ 4 則（25\.0%）｜剩餘 3 則（含 3 則待重試）/);
    await replayArchive(db,channels,bot,undefined,log());
    assert.match(lines.at(-1)!,/已處理 1 \/ 4 則.*剩餘 3 則/);
    await replayArchive(db,channels,bot,{profiles,guilds},log());
    assert.match(lines.at(-1)!,/已處理 4 \/ 4 則（100\.0%）｜剩餘 0 則/);
    assert.ok(lines.every(line=>!line.includes("游泳") && !line.includes(userId)));
  } finally { await store.close(); }
});

test("終端機每 10 秒或 50 則更新，只用本輪完成量估時，未完成不顯示 100%", () => {
  let time = 0;
  const lines: string[] = [];
  const update = replayProgressLog(line => lines.push(line), () => time);
  const report = (done:number,final=false) => update({total:5000,done,failed:0,final});
  report(4800);
  time = 5000;
  report(4809);
  assert.equal(lines.length,1);
  time = 10000;
  report(4810);
  assert.match(lines.at(-1)!,/剩餘 190 則｜預估還需 4 分鐘/);
  report(4860);
  assert.equal(lines.length,3);
  report(4999);
  assert.match(lines.at(-1)!,/99\.9%.*剩餘 1 則/);
  report(5000,true);
  assert.match(lines.at(-1)!,/100\.0%.*剩餘 0 則$/);
});

async function seedLegacy(root:string, file:string) {
  mkdirSync(dirname(file),{recursive:true});
  const old = new DatabaseSync(file);
  old.exec("PRAGMA journal_mode=WAL");
  const store = await openProfileStore(root,old);
  try {
    const profiles = new WorkingProfiles(store,client,()=>2000,"discord");
    await profiles.turn(account,{id:id(1),at:1001,text:"我的興趣是游泳"});
    await profiles.turn(account,{id:id(2),at:1002,text:"記住 稱呼=小明"});
    await profiles.turn(account,{id:id(3),at:1003,text:"忘記 飲食偏好"});
    await profiles.turn(owner({guildId,userId:second}),{id:id(4),at:1004,text:"我的興趣是畫畫"});
    old.exec("UPDATE mastra_resources SET metadata=jsonb('{}')");
    return old.prepare("SELECT * FROM mastra_resources ORDER BY id").all();
  } finally {await store.close();old.close();}
}

test("移轉只加入資源表，保留原始 JSONB、時間、手動值及忘記紀錄，重開不復活備份",async t=>{
  const {root,dbPath,file,db,archive,message}=setup(t);
  archive.upsertMany([message(1,"我的興趣是游泳")]);
  processedMessages(db)(channel,id(1));
  const old=await seedLegacy(root,file);
  const tables=()=>db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name);
  const before=tables();
  const store=await openProfileStore(root,db);
  try {
    assert.deepEqual(tables().filter(n=>!before.includes(n)),["mastra_resources"]);
    assert.equal(existsSync(file),false);
    assert.equal(existsSync(file+".migrated.bak"),true);
    assert.deepEqual(db.prepare("SELECT * FROM mastra_resources ORDER BY id").all(),old);
    const profiles=new WorkingProfiles(store,client,()=>2000,"discord");
    const state=await profiles.read(account);
    assert.equal(state.profile.稱呼?.[0]?.value,"小明");
    assert.equal(state.profile.興趣?.[0]?.value,"游泳");
    assert.deepEqual(state.removed,[["飲食偏好",1003]]);
    assert.equal(db.prepare("SELECT count(*) n FROM working_memory_processed").get()?.n,1);
  } finally {await store.close();}
  assert.equal(archive.count(channel),1);
  // 模擬已提交，但舊檔尚未完成更名的重啟。
  renameSync(file+".migrated.bak",file);
  await (await openProfileStore(root,db)).close();
  assert.equal(db.prepare("SELECT count(*) n FROM mastra_resources").get()?.n,2);
  const reset=await resetDiscordMemory(dbPath,root);
  assert.equal(reset.profiles.facts,2);
  const next=new DatabaseSync(dbPath);
  const reopened=await openProfileStore(root,next);
  try {
    const profiles=new WorkingProfiles(reopened,client,()=>2000,"discord");
    const state=await profiles.read(account);
    assert.equal(state.profile.稱呼?.[0]?.value,"小明");
    assert.equal(state.profile.興趣,undefined);
    assert.deepEqual(state.removed,[["飲食偏好",1003]]);
    assert.equal(existsSync(file),false);
  } finally {await reopened.close();next.close();}
});

test("主庫有相同成員但內容衝突時不覆蓋，整批回滾且不搬動舊檔",async t=>{
  const {root,file,db}=setup(t);
  const store=await openProfileStore(root,db);
  try {
    await new WorkingProfiles(store,client,()=>2000,"discord")
      .turn(account,{id:id(6),at:1006,text:"記住 稱呼=原值"});
  } finally {await store.close();}
  const original=db.prepare("SELECT * FROM mastra_resources").all();
  await seedLegacy(root,file);
  await assert.rejects(openProfileStore(root,db),/衝突/);
  assert.deepEqual(db.prepare("SELECT * FROM mastra_resources").all(),original);
  assert.equal(existsSync(file),true);
  assert.equal(existsSync(file+".migrated.bak"),false);
});

test("記憶體測試不讀取或移動正式路徑下的舊檔",async t=>{
  const {root,file}=setup(t);
  await seedLegacy(root,file);
  const tmp=new DatabaseSync(":memory:");
  const store=await openProfileStore(root,tmp);
  try {
    assert.equal(tmp.prepare("SELECT count(*) n FROM mastra_resources").get()?.n,0);
    assert.equal(existsSync(file),true);
  } finally {await store.close();tmp.close();}
});
