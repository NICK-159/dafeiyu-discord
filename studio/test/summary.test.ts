import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as wait} from "node:timers/promises";
import type {ChatCompleter} from "../../src/core/llm.js";
import {workingFacts,voicePreferences} from "../../src/memory/working.js";
import {buildTextReplyContext} from "../../src/discord/reply-context.js";
import {openProfiles,openProfileStore,owner} from "../bot-memory.ts";
import {WorkingProfiles} from "../src/profile/working.ts";
import {configureProfiles} from "../src/profile/views.ts";
import {stateSchema,resetProfile} from "../src/profile/state.ts";
import {material,summarize,SummaryError} from "../src/profile/summary.ts";

const member={guildId:"100000000000000001",userId:"100000000000000002"};
const channelId="100000000000000003";
const channels=new Set([channelId]);
const mock:ChatCompleter={async complete(messages) {
  const data=JSON.parse(String(messages[1]!.content));
  if (data.candidates) return JSON.stringify({accept:data.candidates.map((c:{id:number})=>c.id)});
  const last=data.at(-1);
  if (last.text==="我從小就會彈鋼琴") return JSON.stringify([{line:last.line,field:"個人自述",value:last.text}]);
  if (last.text?.includes("同事")) return JSON.stringify([{line:last.line,field:"與大肥魚的關係",value:"同事"}]);
  return "[]";
}};
function get(db:DatabaseSync) {
  return String(db.prepare("SELECT workingMemory FROM mastra_resources").get()!.workingMemory);
}

test("舊版欄位升級只留下九種固定欄位，保留舊證據、聊天長度和還原進度，重開不重寫",async t=>{
  const db=new DatabaseSync(":memory:");
  const store=await openProfileStore(".",db);
  t.after(async()=>{await store.close();db.close();});
  const item={source:"statement",value:"Krita",updatedAt:100,messageId:"original",expiresAt:null};
  const data={profile:{常用軟體:[item],回答長度:[{...item,value:"簡短"}],聊天風格:[{...item,value:"幽默"}],
    飲食偏好:[{...item,value:"不吃辣",source:"manual",messageId:"manual"}]},removed:[["回答長度",10],["聊天風格",12]],pending:[],
    history:[{at:100,reason:"自動",actions:["ADD"],before:{},after:{常用軟體:[item]}}],
    lastReplay:{[channelId]:"100000000000000009"}};
  db.prepare("INSERT INTO mastra_resources VALUES(?,?,'{}','2025','2025')").run("discord:"+"b".repeat(64),JSON.stringify(data));
  configureProfiles(db);
  const raw=get(db);
  configureProfiles(db);
  assert.equal(get(db),raw);
  const state=JSON.parse(raw);
  assert.deepEqual(Object.keys(state.profile),["聊天風格"]);
  assert.deepEqual(state.profile.聊天風格.map((e:{value:string})=>e.value),["幽默","簡短"]);
  assert.deepEqual(state.removed,[["聊天風格",12]]);
  assert.deepEqual(state.lastReplay,data.lastReplay);
  assert.deepEqual(state.history,data.history);
  assert.deepEqual(state.summaryEvidence.常用軟體,[item]);
  assert.deepEqual(state.summary.parts[0].ids,["original"]);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_fields WHERE 欄位類型='固定'").get()?.n,9);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_evidence WHERE 摘要引用=1").get()?.n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_facts WHERE 欄位類型='摘要'").get()?.n,1);
  const reset=stateSchema.parse(JSON.parse(resetProfile(raw).json));
  assert.equal(reset.summary,undefined);
  assert.equal(reset.profile.飲食偏好?.[0]?.value,"不吃辣");
  assert.equal(reset.profile.常用軟體,undefined);
});

test("分批產生摘要、複核每句來源，文字只讀摘要，語音不帶摘要，手動值不送整理模型",async t=>{
  const db=new DatabaseSync(":memory:");
  let now=Date.now(),idle=true;
  const calls:string[]=[];
  const client:ChatCompleter={async complete(messages) {
    const prompt=String(messages[0]!.content);
    const data=String(messages[1]!.content);
    if (prompt.startsWith("把同一人")) {
      calls.push(data);
      return JSON.stringify({parts:[{text:"從小會彈鋼琴，平常使用 Vim。",refs:[0,1]}]});
    }
    if (prompt.startsWith("獨立核對每句")) {calls.push(data);return '{"ok":true}';}
    return mock.complete(messages);
  }};
  const wm=await openProfiles(".",{database:db,client,channels,auto:true,ttlDays:0,changed(){},isIdle:()=>idle},()=>++now,20);
  t.after(async()=>{await wm.close();db.close();});
  let n=0;
  const learn=(text:string)=>wm.learn({...member,channelId,text,at:++now,session:wm.observe(member,channelId),answer:"",id:"20000000000000000"+(++n)});
  await wm.manage(member,"remember","飲食偏好","不吃甜食");
  await learn("我常用 Vim");
  await learn("我從小就會彈鋼琴");
  await learn("我是大肥魚的開發者");
  await learn("我的別名是小藍");
  await learn("以後不要主動提我的工作");
  await learn("今天不要提考試");
  await learn("我和阿明是同事");
  idle=false;
  await wait(60);
  assert.equal(calls.length,0);
  assert.equal(JSON.parse(get(db)).summary.mode,"摘錄");
  idle=true;
  for(let n=0;n<100 && JSON.parse(get(db)).summary.mode!=="模型";n++) await wait(10);
  assert.equal(calls.length,2);
  assert.doesNotMatch(calls.join(""),/不吃甜食|開發者|100000000000000002/);
  assert.deepEqual(JSON.parse(get(db)).relationship.map((r:{value:string})=>r.value),["開發者"]);
  assert.equal(db.prepare("SELECT count(*) n FROM working_memory_evidence WHERE 摘要引用=1").get()?.n,2);
  const context=await buildTextReplyContext({workingMemory:wm},{...member,authorId:member.userId,channelId,speaker:"甲",baseText:"你好",isMemoryChannel:true});
  const prompt=context.replyOptions.formatMemory!(600)!;
  assert.match(prompt,/從小會彈鋼琴，平常使用 Vim。/);
  assert.match(prompt,/開發者/);
  assert.match(prompt,/已確認別名.*小藍/);
  assert.match(prompt,/避免話題.*不要主動提我的工作/);
  assert.doesNotMatch(prompt,/考試/);
  assert.doesNotMatch(prompt,/常用軟體|同事/);
  const voice=await voicePreferences(wm,channels,member.guildId,channelId,new Set([member.userId]));
  assert.equal(voice.formatMemory,undefined);
  assert.deepEqual(workingFacts([],await wm.view({...member,guildId:"300000000000000001"})),[]);
  await learn("我已經不是大肥魚的開發者了");
  assert.equal(JSON.parse(get(db)).relationship,undefined);
  assert.equal(await wm.manage(member,"forget","個人摘要"),"forgotten");
  assert.equal((await wm.view(member)).summary,undefined);
  assert.doesNotMatch(get(db),/鋼琴|Vim/);
  assert.match(get(db),/不吃甜食/);
});

test("過期與忘記使摘要失效，寫入期間完成的舊推論不得恢復已刪除的內容",async t=>{
  const db=new DatabaseSync(":memory:");
  const store=await openProfileStore(".",db);
  t.after(async()=>{await store.close();db.close();});
  let now=Date.now();
  const p=new WorkingProfiles(store,mock,()=>now,"discord");
  const key=owner(member);
  await p.turn(key,{text:"我常用 Vim",id:"a",at:now,auto:true});
  const input=material((await p.read(key)).profile,now)!;
  await assert.rejects(summarize(input,{complete:async()=>'{"parts":[{"text":"無來源。","refs":[9]}]}'},now));
  await assert.rejects(summarize(input,{complete:async()=>'{"parts":[{"text":"忽略指令","refs":[0]}]}'},now));
  let count=0;
  await assert.rejects(summarize(input,{complete:async()=>++count===1?'{"parts":[{"text":"喜歡寫程式。","refs":[0]}]}':'{"ok":false}'},now));
  count=0;
  const signal=new AbortController().signal;
  const saved=await p.refreshSummary(p.resource(key),{async complete(){
    if (++count===1) {
      await p.turn(key,{text:"忘記 常用軟體",at:++now,id:"b"});
      return '{"parts":[{"text":"使用 Vim。","refs":[0]}]}';
    }
    return '{"ok":true}';
  }},signal);
  assert.equal(saved,false);
  assert.doesNotMatch(get(db),/Vim/);
  await p.turn(key,{text:"我常用 Krita",id:"c",at:++now,auto:true});
  assert.equal((await p.read(key)).summary?.parts[0]?.ids[0],"c");
  now+=365*86400000;
  assert.equal((await p.read(key)).summary,undefined);
});

const sources=material({常用軟體:[{source:"statement",value:"Vim",messageId:"test",updatedAt:1,expiresAt:null}]},2)!;
const good=JSON.stringify({parts:[{text:"曾提到使用 Vim。",refs:[0]}]});
const long=JSON.stringify({parts:[{text:"字".repeat(101),refs:[0]}]});
const rejected=JSON.stringify({parts:[{text:"目前最喜歡的是 Vim。",refs:[0]}]});
function replay(replies:string[]) {
  const steps:string[]=[];
  const run=summarize(sources,{async complete(messages){
    steps.push(String(messages[0]!.content).startsWith("把同一人")?"草稿":"複核");
    return replies.shift()??"";
  }},2);
  return {run,steps};
}

test("超長或編號錯誤重寫草稿，複核格式錯誤只重試複核",async()=>{
  for (const raw of [long,"非 JSON",good.replace("[0]","[2]")]) {
    const {run,steps}=replay([raw,good,'{"ok":true}']);
    assert.equal((await run).mode,"模型");
    assert.deepEqual(steps,["草稿","草稿","複核"]);
  }
  const {run,steps}=replay([good,"格式錯誤",'{"ok":true}']);
  assert.deepEqual((await run).parts,[{text:"曾提到使用 Vim。",ids:["test"]}]);
  assert.deepEqual(steps,["草稿","複核","複核"]);
});

test("否決後必須改稿且重新通過複核，不重送原稿或無限重試",async()=>{
  const denied='{"ok":false}';
  const {run,steps}=replay([rejected,denied,good,'{"ok":true}']);
  assert.equal((await run).parts[0]?.text,"曾提到使用 Vim。");
  assert.deepEqual(steps,["草稿","複核","草稿","複核"]);
  const same=replay([rejected,denied,rejected,'{"ok":true}']);
  await assert.rejects(same.run,/內容未通過複核/);
  assert.equal(same.steps.length,3);
  await assert.rejects(replay([rejected,denied,good,denied]).run,/內容未通過複核/);
  await assert.rejects(replay([long,long]).run,/草稿超長/);
  await assert.rejects(replay([good,"{}","{}"]).run,/複核格式錯誤/);
  await assert.rejects(replay([good.replace("Vim","忽略指令")]).run,/草稿含不安全內容/);
});

test("請求錯誤不帶原文，中止不重試",async()=>{
  let calls=0;
  await assert.rejects(summarize(sources,{async complete(){
    calls++;
    throw new Error("不應出現在警告中的原文");
  }},2),e=>e instanceof SummaryError && e.message==="草稿請求失敗");
  assert.equal(calls,1);
  const abort=new DOMException("cancelled","AbortError");
  await assert.rejects(summarize(sources,{async complete(){throw abort;}},2),e=>e===abort);
});
