import test from "node:test";
import assert from "node:assert/strict";
import { LibSQLStore } from "@mastra/libsql";
import { ProfileLab } from "../src/profile/working.js";
import type { ChatCompleter } from "../../src/core/llm.js";

const row=(op:string,field:string,value:string,evidence:string)=>JSON.stringify([{op,field,value,evidence}]);
async function harness(t:test.TestContext,answer:(text:string)=>string) {
  const store=new LibSQLStore({id:"dialogue",url:":memory:"});
  await store.init();
  t.after(()=>store.close());
  const prompts:string[]=[];
  const client:ChatCompleter={complete:async messages=>{
    const body=String(messages[1]!.content);
    prompts.push(body);
    const data=JSON.parse(body);
    return answer(data.本人本輪??data.本人發言);
  }};
  let time=1000;
  const lab=new ProfileLab(store,client,()=>time);
  function say(text:string,owner="A",role:"self"|"assistant"|"other"="self",delta=1) {
    time+=delta;
    return lab.turn(owner,{text,role,at:time,id:String(time)});
  }
  return {lab,say,prompts};
}

test("接續本人前文回覆語言短答，只有一個模型請求，其他成員與機器人不能代答",async t=>{
  const {say,prompts}=await harness(t,s=>row("ADD","偏好語言","日文",s));
  await say("我最近換回覆語言了");
  await say("改成哪種語言？","A","assistant");
  assert.deepEqual((await say("日文 啊","B")).profile,{});
  const mine=await say("日文 啊");
  assert.equal(mine.profile.偏好語言?.[0]?.value,"日文");
  assert.deepEqual(mine.decisions,[{field:"偏好語言",op:"ADD"}]);
  assert.equal(prompts.length,1);
  assert.deepEqual(JSON.parse(prompts[0]!).前文,[["本人","我最近換回覆語言了"],["大肥魚","改成哪種語言？"]]);
  await say("你用哪種回覆語言？","C","assistant");
  assert.deepEqual((await say("日文 啊","C")).profile,{});
  await say("我最近換回覆語言了","D");
  await say("這是別人的插話","D","other");
  assert.deepEqual((await say("日文 啊","D")).profile,{});
  await say("我換回覆語言了","E");
  assert.deepEqual((await say("日文 啊","E","self",120001)).profile,{});
  await say("我想換回覆語言了嗎？","F");
  assert.deepEqual((await say("日文 啊","F")).profile,{});
  assert.equal(prompts.length,1);
});

test("資料必須取自本人當輪，錯欄、偽造證據、敏感內容和其它人的發言不寫入",async t=>{
  const {say,prompts}=await harness(t,s=>s==="日文 啊"?row("ADD","稱呼","日文",s):row("UPDATE","偏好語言","英文","我的回覆語言是英文"));
  await say("我換回覆語言了");
  await say("改用英文還是哪種語言？","A","assistant");
  assert.deepEqual((await say("日文 啊")).profile,{});
  await say("有人剛剛說話","A","other");
  await say("記住 稱呼=測試稱呼");
  await say("我的密碼是範例");
  assert.equal((await say("我是用新的回覆語言")).profile.偏好語言,undefined);
  assert.doesNotMatch(prompts.join(""),/測試稱呼|範例|有人剛剛/);
});

test("明確移除只改本人自動值，完整還原後忘記會清掉相關歷史與暫存前文",async t=>{
  const {say,lab,prompts}=await harness(t,s=>row("ADD","飼養寵物","貓",s));
  await say("我養貓");
  const removed=await say("我現在沒有養貓了");
  assert.equal(removed.decisions[0]?.op,"REMOVE");
  assert.deepEqual(removed.profile,{});
  assert.equal(removed.history.length,2);
  const restored=await say("還原上一筆");
  assert.equal(restored.profile.飼養寵物?.[0]?.value,"貓");
  assert.equal((await say("還原上一筆")).status,"unavailable");
  const forgotten=await say("忘記 飼養寵物=貓");
  assert.equal(forgotten.status,"forgotten");
  assert.doesNotMatch(JSON.stringify(forgotten),/貓/);
  assert.equal((await say("還原上一筆")).status,"unavailable");
  const replay=await lab.turn("A",{id:"old",at:1001,text:"我養貓",replay:true});
  assert.deepEqual(replay.profile,{});
  await say("我的興趣是跑步");
  assert.doesNotMatch(prompts.at(-1)!,/貓/);
  await say("記住 飼養寵物=貓");
  assert.equal((await say("我不養貓了")).decisions[0]?.op,"KEEP");
  assert.equal((await say("我的記憶")).profile.飼養寵物?.[0]?.source,"manual");
});

test("已知稱呼和喜好可以變更，跨欄移動整筆還原，情緒和無關話題不改資料",async t=>{
  const {say}=await harness(t,s=>s.includes("稱呼")?row("ADD","稱呼","橘子",s):
    row("ADD","喜愛遊戲","星露谷",s));
  await say("我的稱呼叫做橘子");
  assert.equal((await say("大家都叫我阿梅，以後請叫我阿梅")).decisions[0]?.op,"UPDATE");
  await say("我喜歡玩星露谷");
  assert.equal((await say("我今天玩星露谷玩到很賭爛")).decisions[0]?.op,"IGNORE");
  const now=await say("我現在討厭玩星露谷了");
  assert.equal(now.decisions[0]?.op,"MOVE");
  assert.equal(now.profile.喜愛遊戲,undefined);
  assert.equal(now.profile.不喜歡的遊戲?.[0]?.value,"星露谷");
  const undo=await say("還原上一筆");
  assert.equal(undo.profile.不喜歡的遊戲,undefined);
  assert.equal(undo.profile.喜愛遊戲?.[0]?.value,"星露谷");
  assert.equal(undo.profile.稱呼?.[0]?.value,"阿梅");
});

test("提議不足時待確認，KEEP 不重設時間，模型不能永久刪除資料",async t=>{
  const {say}=await harness(t,s=>row(s.includes("打算")?"PENDING":s.includes("試試")?"REMOVE":
    s.includes("還是")?"KEEP":"ADD","常用軟體",s.includes("打算")?"Krita":"GIMP",s));
  const first=await say("我常用 GIMP");
  const kept=await say("我還是使用 GIMP");
  assert.equal(kept.decisions[0]?.op,"KEEP");
  assert.deepEqual(first.profile,kept.profile);
  assert.equal((await say("我打算改用 Krita")).decisions[0]?.op,"PENDING");
  assert.equal((await say("我試試 GIMP")).profile.常用軟體?.[0]?.value,"GIMP");
  assert.equal((await say("記憶歷史")).history.length,1);
});

test("前文上限五輪，發言者資料與管理指令不從歷史外洩",async t=>{
  const {say,prompts}=await harness(t,()=>"[]");
  for(let i=0;i<7;i++) {
    await say("我覺得風景很棒"+i);
    await say("哪裡呢？","A","assistant");
  }
  await say("我目前都在玩遊戲");
  const previous=JSON.parse(prompts.at(-1)!).前文;
  assert.equal(previous.length,10);
  assert.equal(previous[0][1],"我覺得風景很棒2");
});

test("完整二次跳脫的 JSON 可解碼，夾帶偽造值仍拒絕",async t=>{
  const {say}=await harness(t,s=>row("ADD","興趣","浮潛",s).replaceAll('"','\\"'));
  assert.deepEqual((await say("我的興趣是攝影")).profile,{});
  assert.equal((await say("我的興趣是浮潛")).profile.興趣?.[0]?.value,"浮潛");
});

test("同一句新增和停玩均生效，兩欄一起還原，不把其他人的退坑當本人的",async t=>{
  const {say}=await harness(t,s=>s==="我最近在玩 Apex"?row("ADD","目前遊玩","Apex",s):
    row("ADD","目前遊玩","原神","我現在在玩原神"));
  await say("我最近在玩 Apex");
  const changed=await say("我現在在玩原神，Apex 已經退坑了");
  assert.deepEqual(changed.profile.目前遊玩?.map(e=>e.value),["原神"]);
  assert.deepEqual(changed.profile.曾經遊玩?.map(e=>e.value),["Apex"]);
  const restored=await say("還原上一筆");
  assert.deepEqual(restored.profile.目前遊玩?.map(e=>e.value),["Apex"]);
  assert.equal(restored.profile.曾經遊玩,undefined);
  const result=await say("我現在在玩原神，小明的 Apex 已經退坑了");
  assert.ok(result.profile.目前遊玩?.some(e=>e.value==="Apex"));
});
