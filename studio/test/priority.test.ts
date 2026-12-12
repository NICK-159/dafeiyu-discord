import test from "node:test";
import assert from "node:assert/strict";
import { InferenceQueue } from "../eval/priority.js";

test("前景優先，文字和語音抵達時仍保留待辦工作", async()=>{
  const queue=new InferenceQueue(10);
  const order:string[]=[];
  const push=(name:"memory"|"archive"|"text"|"voice")=>queue.submit(name,async()=>{order.push(name);});
  const first=queue.submit("text",async()=>{order.push("first");});
  await Promise.all([first,push("archive"),push("memory"),push("text"),push("voice")]);
  assert.deepEqual(order,["first","voice","text","memory","archive"]);
  assert.equal(queue.interrupted,0);
});

test("前景打斷已開始的背景推論，重排後只交付一次結果",async()=>{
  const queue=new InferenceQueue(0);
  const events:string[]=[];
  const bg=queue.auxiliary(signal=>({complete:async()=>{
    if (events.length) {events.push("retry");return "ready";}
    events.push("started");
    return await new Promise<string>((_,reject)=>signal.addEventListener("abort",()=>{
      events.push("abort");reject(new Error("cancelled"));
    },{once:true}));
  }}));
  const answer=bg.complete([]).then(text=>events.push(text));
  await Promise.all([answer,queue.submit("text",async()=>events.push("text")),queue.submit("voice",async()=>events.push("voice"))]);
  assert.deepEqual(events,["started","abort","voice","text","retry","ready"]);
  assert.equal(queue.interrupted,1);
});

test("推論錯誤不會堵住下一個工作，無前景請求時不重試",async()=>{
  const queue=new InferenceQueue(0);
  const failed=queue.submit("memory",async()=>{throw new Error("unknown");});
  const next=queue.submit("archive",async()=>"done");
  await assert.rejects(failed,/unknown/);
  assert.equal(await next,"done");
  assert.equal(queue.interrupted,0);
});
