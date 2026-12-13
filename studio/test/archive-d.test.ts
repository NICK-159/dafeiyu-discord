import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateD } from "../eval/archive-d.ts";
import { apply, type Profile } from "../src/profile/schema.ts";

function line(text:string,speaker="A",at=1000) { return {text,speaker,at}; }
function model(candidates:unknown[],accept=[0],pending:number[]=[]) {
  const queue=[candidates,{accept,pending}];
  return {async complete() {
    assert.ok(queue.length);
    return JSON.stringify(queue.shift());
  }};
}
const ram={line:0,field:"RAM",value:"32GB"};
const app={line:0,field:"常用軟體",value:"Vim"};
const initial=(manual=false)=>{
  const p:Profile={};
  const op=manual?"manual":"statement";
  apply(p,{op,field:"RAM",value:"16GB"},"m1",10);
  apply(p,{op,field:"常用軟體",value:"Vim"},"m2",20);
  apply(p,{op,field:"常用軟體",value:"Emacs"},"m3",20);
  apply(p,{op,field:"目前遊玩",value:"風之谷"},"m4",20);
  return new Map([["A",p]]);
};

test("倒裝自述與跨插話證據限定同一人，資料期限從說話當時起算",async()=>{
  const chat=[line("講到這個，我筆電的記憶體"),line("64GB","B"),line("32GB","A",2000)];
  const r=await evaluateD(chat,model([{...ram,line:2,context:[0]}, {...ram,line:1,value:"64GB",context:[0]}]),0);
  assert.equal(r.profiles.get("A")?.RAM?.[0]?.value,"32GB");
  assert.equal(r.profiles.get("A")?.RAM?.[0]?.expiresAt,2000+365*86400000);
  assert.equal(r.profiles.has("B"),false);
  const capped=await evaluateD([line("其實我筆電32GB")],model([]),3);
  assert.equal(capped.profiles.get("A")?.RAM?.[0]?.expiresAt,1000+3*86400000);
});

test("不能把他人、問題、未出現的值或暫緩項寫入",async()=>{
  for(const text of ["我同事的電腦32GB","我電腦32GB夠嗎？","你電腦32GB","我電腦很快"]) {
    const r=await evaluateD([line(text)],model([ram]),0);
    assert.equal(r.profiles.size,0);
  }
  const wait=await evaluateD([line("我的電腦32GB")],model([ram],[],[0]),0);
  assert.deepEqual(wait.decisions,["pending"]);
  assert.equal(wait.profiles.size,0);
  await assert.rejects(evaluateD([line("我的電腦32GB")],model([ram],[0],[0]),0));
  await assert.rejects(evaluateD([line("我的電腦32GB")],model([ram],[1]),0));
});

test("更換單值不覆寫手動值或較新資料，停用僅移除指定軟體，停玩移至歷史",async()=>{
  const before=initial();
  const updated=await evaluateD([line("我的RAM換成32GB")],model([ram]),0,before);
  assert.equal(updated.profiles.get("A")?.RAM?.[0]?.value,"32GB");
  assert.equal(before.get("A")?.RAM?.[0]?.value,"16GB");
  const old=await evaluateD([line("我的RAM換成32GB","A",5)],model([ram]),0,before);
  assert.deepEqual(old.profiles,before);
  const manual=await evaluateD([line("我的RAM換成32GB")],model([ram]),0,initial(true));
  assert.deepEqual(manual.profiles,initial(true));
  const stopped=await evaluateD([line("我不再用Vim了"),line("我不玩風之谷了","A",2000)],
    model([app],[0,1]),0,before);
  const person=stopped.profiles.get("A")!;
  assert.deepEqual(person.常用軟體?.map(v=>v.value),["Emacs"]);
  assert.equal(person.目前遊玩,undefined);
  assert.equal(person.曾經遊玩?.[0]?.value,"風之谷");
  const protectedStop=await evaluateD([line("我不再用Vim了")],model([app]),0,initial(true));
  assert.deepEqual(protectedStop.profiles,initial(true));
});

test("一次使用與單句衝突不可直接記成習慣或設備",async()=>{
  const r=await evaluateD([line("我剛開Vim看檔案")],model([app]),0);
  assert.equal(r.profiles.size,0);
  const conflict=await evaluateD([line("我的電腦32GB或64GB")],model([ram,{...ram,value:"64GB"}],[0,1]),0);
  assert.deepEqual(conflict.decisions,["pending","pending"]);
  assert.equal(conflict.profiles.size,0);
});

test("觸及敏感資料時中止呼叫模型",async()=>{
  let calls=0;
  await assert.rejects(evaluateD([line("我的密碼")],{async complete(){ calls++;return "[]"; }},0));
  assert.equal(calls,0);
});
