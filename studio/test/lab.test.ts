import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LibSQLStore } from "@mastra/libsql";
import { apply,type Profile } from "../src/profile/schema.js";
import { ProfileLab } from "../src/profile/working.js";
import { extractC } from "../src/profile/extract.js";
import { contextFor, directUpdate } from "../src/profile/update.js";

test("送往模型的舊資料只含相關未過期自述，不能當作本輪依據",async()=>{
  const p:Profile={};
  apply(p,{op:"statement",field:"目前遊玩",value:"FF14"},"private-id",1);
  apply(p,{op:"statement",field:"喜愛遊戲",value:"Apex"},"old",1);
  apply(p,{op:"manual",field:"不喜歡的遊戲",value:"LoL"},"secret",1);
  apply(p,{op:"statement",field:"偏好語言",value:"英文"},"other",1);
  assert.deepEqual(contextFor("我開始玩原神",p,31*86400000),{喜愛遊戲:["Apex"]});
  await extractC({complete:async messages=>{
    assert.deepEqual(JSON.parse(String(messages[1]!.content)).舊資料,{目前遊玩:["FF14"],喜愛遊戲:["Apex"]});
    return JSON.stringify([{field:"目前遊玩",value:"Apex",op:"set",evidence:"我開始玩 Apex"}]);
  }},"我開始玩原神",p,"new",2);
  assert.deepEqual(p.目前遊玩?.map(x=>x.value),["FF14"]);
});

test("改名與退坑需要明確語意，不能把假設或轉述當成變更",async()=>{
  const p:Profile={};
  apply(p,{op:"statement",field:"稱呼",value:"小藍"},"1",1);
  apply(p,{op:"statement",field:"目前遊玩",value:"FF14"},"2",2);
  for(const t of ["如果以後叫我小紅","我準備換個名字","我沒有改名","FF14 我可能退坑了","我朋友不玩 FF14 了"]) {
    assert.equal(directUpdate(t,p),undefined,t);
  }
  const client={complete:async()=>{throw new Error("不需模型");}};
  await extractC(client,"以後叫我小紅",p,"3",3);
  await extractC(client,"FF14 我已經退坑了",p,"4",4);
  assert.equal(p.稱呼?.[0]?.value,"小紅");
  assert.equal(p.目前遊玩,undefined);
  assert.equal(p.曾經遊玩?.[0]?.value,"FF14");
});

test("模糊替換只列待確認，不納入檔案，按人隔離並可手動修正",async t=>{
  const store=new LibSQLStore({id:"review",url:":memory:"});
  await store.init();
  t.after(()=>store.close());
  let n=0;
  const lab=new ProfileLab(store,{complete:async()=>{
    const value=n++===0?"英文":"日文";
    return JSON.stringify([{field:"偏好語言",value,op:"set",evidence:"我常用的回覆語言是 "+value}]);
  }},()=>10);
  const tell=(text:string,at:number,owner="A")=>lab.turn(owner,{id:String(at),text,at});
  await tell("我常用的回覆語言是 英文",1);
  const held=await tell("我常用的回覆語言是 日文",2);
  assert.equal(held.profile.偏好語言?.[0]?.value,"英文");
  assert.equal(held.pending[0]?.value,"日文");
  assert.equal((await tell("待確認",3,"B")).pending.length,0);
  assert.equal((await tell("待確認",4)).pending.length,1);
  const corrected=await tell("記住 偏好語言=日文",5);
  assert.equal(corrected.profile.偏好語言?.[0]?.source,"manual");
  assert.equal(corrected.pending.length,0);
});

test("檔案刪除與時間一起存檔，重開程序後拒絕舊發言和重播管理指令",t=>{
  const dir=mkdtempSync(join(tmpdir(),"profile-lab-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const options={id:"persist",url:pathToFileURL(join(dir,"test.db")).href};
  const run=(code:string)=>execFileSync(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {ProfileLab} from "./src/profile/working.ts";
    import {LibSQLStore} from "@mastra/libsql";
    import assert from "node:assert/strict";
    const store=new LibSQLStore(${JSON.stringify(options)});
    await store.init();
    const lab=new ProfileLab(store,{complete:async()=>JSON.stringify([{field:"興趣",op:"set",value:"攝影",evidence:"我的興趣是攝影"}])},()=>10);
    const tell=(text,at,replay=false)=>lab.turn("same",{text,at,id:String(at),replay});
    try { ${code} } finally { await store.close(); }
  `],{cwd:join(import.meta.dirname,".."),windowsHide:true});
  run('await tell("我的興趣是攝影",1);assert.equal((await tell("忘記 興趣",3)).status,"forgotten");');
  run('assert.deepEqual((await tell("我的興趣是攝影",1,true)).profile,{});await tell("我的興趣是攝影",4);assert.equal((await tell("忘記 興趣",5,true)).profile.興趣[0].value,"攝影");');
});
