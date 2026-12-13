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

test("只接受單一 JSON 區塊，格式錯誤最多再試一次",async()=>{
  let calls=0;
  const responses=[
    "無法判斷",
    "\x60\x60\x60json\n"+JSON.stringify([ram])+"\n\x60\x60\x60\n補充說明",
    '{"accept":[0],"pending":[]}',
  ];
  const r=await evaluateD([line("我的電腦32GB")],{async complete(){return responses[calls++]!;}},0);
  assert.equal(calls,3);
  assert.equal(r.profiles.get("A")?.RAM?.[0]?.value,"32GB");
  calls=0;
  await assert.rejects(evaluateD([line("我有電腦")],{async complete(){
    calls++;
    return "\x60\x60\x60json\n[]\n\x60\x60\x60\n\x60\x60\x60json\n[]\n\x60\x60\x60";
  }},0));
  assert.equal(calls,2);
});

test("提及本人不等於本人持有，跨越過長停頓的片語不合併",async()=>{
  const mention=await evaluateD([line("電腦32GB別跟我說不夠")],model([ram]),0);
  assert.equal(mention.profiles.size,0);
  const pause=await evaluateD([line("我的電腦"),line("32GB","A",121001)],
    model([{...ram,line:1,context:[0]}]),0);
  assert.equal(pause.profiles.size,0);
});

test("飲食限制必須保留本人否定，不得拆成正面喜好",async()=>{
  const food={line:0,field:"飲食偏好",value:"牛奶"};
  const r=await evaluateD([line("我不喝牛奶")],model([food]),0);
  assert.deepEqual(r.profiles.get("A")?.飲食偏好?.map(e=>e.value),["不喝牛奶"]);
  const split=await evaluateD([line("牛奶和豆漿我都不能喝")],model([food,{...food,value:"豆漿"}]),0);
  assert.equal(split.profiles.size,0);
  const meal=await evaluateD([line("我今天不喝牛奶")],model([food]),0);
  assert.equal(meal.profiles.size,0);
});

test("沒有本人支持的其他人飲食限制不能補進個人檔案",async()=>{
  const r=await evaluateD([line("我常去早餐店"),line("不喝牛奶","B")],
    model([{line:1,context:[0],field:"飲食偏好",value:"不喝牛奶"}]),0);
  assert.equal(r.profiles.size,0);
});

test("容許無作用的附註，模型給錯成員代號必須排除且不能放寬操作欄位",async()=>{
  const pet={line:0,field:"飼養寵物",value:"兔子"};
  const chat=[line("我家有養兔子")];
  const valid=await evaluateD(chat,model([{...pet,speaker:"A",note:"只供顯示"}]),0);
  assert.equal(valid.profiles.get("A")?.飼養寵物?.[0]?.value,"兔子");
  const wrong=await evaluateD(chat,model([{...pet,speaker:"B",備註:"代答"}]),0);
  assert.equal(wrong.profiles.size,0);
  await assert.rejects(evaluateD(chat,model([{...pet,op:"DELETE"}]),0));
});

test("倒裝停用只操作原有的指定值，轉述和相似名稱不能觸發",async()=>{
  const offline={async complete():Promise<string>{ throw new Error("已核對現有值，不應重問模型"); }};
  const first=await evaluateD([line("Vim 我現在不用了")],offline,0,initial());
  assert.deepEqual(first.profiles.get("A")?.常用軟體?.map(e=>e.value),["Emacs"]);
  const game=await evaluateD([line("風之谷，我退坑了")],offline,0,initial());
  assert.equal(game.profiles.get("A")?.曾經遊玩?.[0]?.value,"風之谷");
  for (const t of ["他說 Vim 我不用了","VimPro 我不用了","我朋友說我不用Vim了"]) {
    const r=await evaluateD([line(t)],model([app]),0,initial());
    assert.deepEqual(r.profiles,initial());
  }
});
