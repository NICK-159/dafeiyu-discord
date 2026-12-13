import assert from "node:assert/strict";
import { test } from "node:test";
import { timeline } from "../eval/archive-timeline.ts";
import type { Line } from "../eval/archive.ts";
import type { ChatCompleter } from "../../src/core/llm.js";

const day=86400000;
const ids=new WeakMap<Line,string>();
function say(owner:string,speaker:string,text:string,at:number) {
  const line={speaker,text,at};
  ids.set(line,owner);
  return line;
}

function simulated():ChatCompleter {
  return {async complete(messages) {
    const input=JSON.parse(String(messages[1]!.content));
    if (Array.isArray(input)) {
      return JSON.stringify(input.map(({text,line})=>{
        const match=/^我常用(.+)$/.exec(text);
        return match?{line,field:"常用軟體",value:match[1]}:null;
      }).filter(Boolean));
    }
    return JSON.stringify({accept:input.candidates.map((c:{id:number})=>c.id),pending:[]});
  }};
}

test("Mastra 跨段以成員身分讀寫，同一代號輪替、跨伺服器及補讀舊訊息皆不串人",async()=>{
  const runner=await timeline(simulated());
  const first="one:alice", second="one:bob", third="two:alice";
  try {
    await runner.replay([say(first,"A","我常用Emacs",1),say(second,"B","我常用Vim",2)],ids);
    await runner.replay([say(second,"A","我常用WebStorm",day),say(first,"B","我不再用Emacs了",day+1)],ids);
    await runner.replay([say(third,"A","我常用Emacs",day*2)],ids);
    await runner.replay([say(first,"A","我常用Emacs",day-1)],ids);
    const apps=async(owner:string)=>(await runner.read(owner,day*3)).profile.常用軟體?.map(e=>e.value);
    assert.equal(await apps(first),undefined);
    assert.deepEqual(await apps(second),["Vim","WebStorm"]);
    assert.deepEqual(await apps(third),["Emacs"]);
    await runner.replay([say(first,"A","我常用Emacs",day*3)],ids);
    assert.deepEqual(await apps(first),["Emacs"]);
  } finally {runner.close();}
});

test("新增語言、停玩和過期從 Mastra 讀回，補讀不覆蓋現況",async()=>{
  const runner=await timeline(simulated());
  try {
    const send=(text:string,at:number)=>runner.replay([say("one:alice","A",text,at)],ids);
    await send("我偏好用中文回覆",day);
    await send("我偏好用日文回覆",day*3);
    await send("我偏好用英文回覆",day*2);
    await send("我最近在玩Hades",day*4);
    await send("我不玩Hades了",day*5);
    const state=await runner.read("one:alice",day*6);
    assert.deepEqual(state.profile.偏好語言?.map(e=>e.value),["中文","日文"]);
    assert.equal(state.profile.目前遊玩,undefined);
    assert.equal(state.profile.曾經遊玩?.[0]?.value,"Hades");
    assert.deepEqual((await runner.read("one:alice",368*day)).profile.偏好語言?.map(e=>e.value),["中文","日文"]);
    assert.equal((await runner.read("one:alice",368*day)).profile.曾經遊玩?.[0]?.value,"Hades");
  } finally {runner.close();}
});

test("缺作者、冒用代號或同人多代號時拒絕整段，不呼叫模型",async()=>{
  const runner=await timeline({async complete(){assert.fail("不可送出");}});
  try {
    await assert.rejects(runner.replay([{speaker:"A",text:"我常用Vim",at:1}],ids),/作者/);
    await assert.rejects(runner.replay([say("x","A","我常用Vim",1),say("y","A","我常用Vim",2)],ids),/作者/);
    await assert.rejects(runner.replay([say("x","A","我常用Vim",1),say("x","B","我常用Vim",2)],ids),/代號/);
    assert.deepEqual((await runner.read("x",3)).profile,{});
  } finally {runner.close();}
});

test("複核失敗時，其他人的已知變更也不留下半段寫入",async()=>{
  let fail=false;
  const fake=simulated();
  const runner=await timeline({async complete(messages) {
    if (fail) throw new Error("測試中斷");
    return fake.complete(messages);
  }});
  try {
    await runner.replay([say("one","A","我常用Krita",1)],ids);
    fail=true;
    await assert.rejects(runner.replay([say("one","A","我不再用Krita了",2),
      say("two","B","我常用Emacs",3)],ids),/測試中斷/);
    assert.equal((await runner.read("one",4)).profile.常用軟體?.[0]?.value,"Krita");
    assert.deepEqual((await runner.read("two",4)).profile,{});
  } finally { runner.close(); }
});
