import test from "node:test";
import assert from "node:assert/strict";
import { extractC, validate, explicitForget, type Changes } from "../src/profile/extract.js";
import { apply, type Profile } from "../src/profile/schema.js";
import { summarize, type Row } from "../eval/score.js";
import { cases } from "../eval/cases.js";

const req = (field:string,value:string,evidence:string,op="set")=>({field,value,evidence,op});
const mock = (...items: unknown[])=>({complete: async()=>JSON.stringify(items)});
test("只能提出有原文依據的合法欄位，不能自行刪除、指定帳號或偽造證據",()=>{
  const text = "我通常用日文回覆";
  const ok = req("偏好語言","日文",text);
  assert.deepEqual(validate(JSON.stringify(ok),text),[ok]);
  assert.deepEqual(validate("Output: "+JSON.stringify([ok]),text),[ok]);
  assert.deepEqual(validate("Search: 語言\n\nOutput:\n\n```json\n"+JSON.stringify([ok])+"\n```",text),[ok]);
  for (const invalid of [{...ok,field:"自訂"},{...ok,value:"5090"},{...ok,op:"delete"},
      {...ok,owner:"another"},{...ok,evidence:"我偏好用日文回覆"}]) {
    assert.deepEqual(validate(JSON.stringify([invalid]),text),[]);
  }
  assert.throws(()=>validate("解析失敗",text));
  assert.throws(()=>validate(JSON.stringify([ok,ok,ok,ok]),text));
});

test("格式錯誤最多重試一次，無效內容不得寫入",async()=>{
  const p:Profile={};
  let n=0;
  const text="我現在在玩 Rock";
  const bad={ complete:async()=>{n++;return "unparseable";} };
  await assert.rejects(extractC(bad,text,p,"m",1),/invalid-json/);
  assert.equal(n,2);
  assert.deepEqual(p,{});
  const calls=await extractC(bad,"不要記住這件事",p,"m2",2);
  assert.equal(calls,0);
  assert.equal(n,2);
});

test("明確更換語言才能更新，過時訊息不覆蓋新值，手動指定優先",async()=>{
  const p:Profile={};
  const update=(value:string,at:number)=>{
    const text="我改用回覆語言 "+value;
    return extractC(mock(req("偏好語言",value,text)),text,p,String(at),at);
  };
  await update("中文",1);
  await update("日文",3);
  await update("英文",2);
  assert.deepEqual(p.偏好語言?.map(x=>x.value),["日文"]);
  apply(p,{op:"manual",field:"偏好語言",value:"韓文"},"m",4);
  await update("法文",5);
  assert.equal(p.偏好語言?.[0]?.value,"韓文");
});

test("停止遊玩只移動對應的目前遊玩，喜好保留。刪除需要明確範圍，舊訊息重播不會復活",async()=>{
  const profile:Profile={}, changes:Changes=new Map();
  const play="我現在在玩 Apex";
  const replay=(at:number)=>extractC(mock(req("目前遊玩","Apex",play)),play,profile,"a",at,changes);
  await replay(1);
  apply(profile,{op:"statement",field:"喜愛遊戲",value:"Apex"},"b",2);
  const stop="我已經不玩 Apex 了";
  await extractC(mock(req("目前遊玩","Apex",stop,"stop")),stop,profile,"c",3,changes);
  assert.equal(profile.目前遊玩,undefined);
  assert.equal(profile.曾經遊玩?.[0]?.value,"Apex");
  assert.equal(explicitForget(profile,changes,"忘了這件事","d",4),"needs-confirmation");
  assert.equal(explicitForget(profile,changes,"忘記 曾經遊玩=Apex","e",5),"forgotten");
  await replay(1);
  assert.deepEqual(Object.keys(profile),["喜愛遊戲"]);
  await replay(6);
  assert.deepEqual(Object.keys(profile).sort(),["喜愛遊戲","目前遊玩"].sort());
});

test("允許明確的多語偏好，反向偏好、無依據停止和轉述都不自動處理",()=>{
  const text="我用英文跟韓文回覆";
  assert.deepEqual(validate(JSON.stringify([req("偏好語言","英文",text),req("偏好語言","韓文",text)]),text).map(p=>p.value),["英文","韓文"]);
  const like="我喜歡玩也不喜歡玩 Apex";
  assert.deepEqual(validate(JSON.stringify([req("喜愛遊戲","Apex",like),req("不喜歡的遊戲","Apex",like)]),like),[]);
  for(const s of ["我在玩 Apex","我弟不玩 Apex 了","如果我退坑 Apex","我不玩 Apex 了嗎？"]) {
    assert.deepEqual(validate(JSON.stringify([req("目前遊玩","Apex",s,"stop")]),s),[]);
  }
});

test("評分區分全部不寫、更新不完整、拒絕覆蓋、誤歸屬與執行錯誤",()=>{
  const input=cases.filter(e=>["u01","m01","o01","n01"].includes(e.id));
  const rows: Row[]=(["A","B","C"] as const).flatMap(method=>input.map(e=>({
    id:e.id,method,ms:1,calls:0,failed:method==="C" && e.id==="n01",
    actual: method==="B"?e.expected:method==="C" && e.id!=="n01"?[["偏好語言","法文"],...e.before]:e.before,
  })));
  const [a,b,c]=summarize(input,rows);
  assert.equal(a?.recall,"0/2");
  assert.equal(b?.exact,"4/4");
  assert.equal(c?.exact,"0/4");
  assert.equal(c?.wrongPerson,"1/1");
  assert.equal(c?.manualOverwrites,"0/1");
  assert.equal(c?.failures,1);
  assert.throws(()=>summarize(input,rows.slice(1)));
});
