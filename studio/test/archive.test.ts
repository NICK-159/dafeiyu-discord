import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openProfileStore } from "../src/profile/storage.ts";
import { WorkingProfiles } from "../src/profile/working.ts";
import { day, turns, topicFacts, predict, type Fact } from "../eval/archive-methods.ts";
import { reference, measure, score, compareStates, addCounts, emptyCounts, packet } from "../eval/archive-score.ts";

const line=(text:string,speaker="A",at=1)=>({text,speaker,at});

test("B 僅合併相鄰且同成員的短停頓，保留正式篩選",()=>{
  const lines=[line("我最近在玩"),line("星露谷","A",60001),line("另外","A",120002),
    line("我也有玩","B",120003),line("動森","A",120004)];
  assert.deepEqual(turns(lines,false).map(t=>t.text),["我最近在玩","我也有玩"]);
  assert.deepEqual(turns(lines,true).map(t=>t.text),["我最近在玩，星露谷","我也有玩"]);
  assert.deepEqual(turns([line("我在玩遊戲"),line("你呢？")],true).map(t=>t.text),["我在玩遊戲"]);
});

test("C 只能用該話題中本人說出的值，不能借用其他人的證據",()=>{
  const rows=[line("我的興趣是"),line("游泳","B"),line("下棋")];
  const response=(n:number,value:string,lines=[0,1,2])=>JSON.stringify([{lines,facts:[{line:n,field:"興趣",value}]}]);
  assert.deepEqual(topicFacts(response(2,"下棋"),rows,0),[
    {speaker:"A",field:"興趣",value:"下棋",expiresAt:null},
  ]);
  assert.deepEqual(topicFacts(response(1,"游泳"),rows,0),[]);
  assert.deepEqual(topicFacts(response(2,"游泳"),rows,0),[]);
  assert.deepEqual(topicFacts(response(2,"下棋",[0,1]),rows,0),[]);
  assert.throws(()=>topicFacts(response(2,"下棋",[0,2,2]),rows,0));
  assert.throws(()=>topicFacts(response(2,"下棋",[0,3]),rows,0));
});

test("評分區分命中、重複、錯人、過期與應留空",()=>{
  const facts:Fact[]=[{speaker:"A",field:"目前遊玩",value:"ABC",expiresAt:1+30*day}];
  const gold=reference([line("我在玩abc")],[{line:0,field:"目前遊玩",value:"abc",aliases:[],days:30}],1+30*day);
  const r=measure(facts,gold,1+30*day);
  assert.equal(r.then.tp,1);
  assert.equal(r.now.correctEmpty,1);
  assert.equal(r.expired,1);
  assert.equal(r.misused,0);
  const stale=measure([{...facts[0]!,expiresAt:null}],gold,1+30*day);
  assert.equal(stale.misused,1);
  assert.equal(stale.now.fp,1);
  assert.equal(score([...facts,...facts],gold).fp,1);
  const wrong=score([{...facts[0]!,speaker:"B"}],gold);
  assert.equal(wrong.wrongOwner,1);
  assert.equal(wrong.fn,1);
  assert.equal(wrong.tp,0);
  assert.equal(score(facts,[]).correctEmpty,0);
  assert.throws(()=>reference([line("別的東西")],[{line:0,field:"目前遊玩",value:"abc",aliases:[],days:30}],1));
});

test("A 使用隔離的 Working Memory，B 不會繼承 A 的資料",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const client={complete:async()=>JSON.stringify([{field:"興趣",value:"游泳",op:"set",evidence:"我的興趣是游泳"}])};
    const store=new WorkingProfiles(await openProfileStore("",db),client,()=>10,"archive");
    const result=await predict("A",[line("我的興趣是游泳")],"A0-",store,client,0);
    assert.equal(result[0]?.value,"游泳");
    assert.deepEqual((await store.read("B0-A")).profile,{});
  } finally { db.close(); }
});

test("重跑穩定性比較完整成員與欄位，忽略順序、重複與大小寫",()=>{
  const a:Fact={speaker:"A",field:"常用軟體",value:"Emacs",expiresAt:null};
  const b:Fact={...a,speaker:"B"};
  const c:Fact={...a,field:"興趣"};
  assert.deepEqual(compareStates([[a,b,a],[b,{...a,value:"emacs"}],[a,c]]),
    {common:1,distinct:3,unstable:2});
  assert.deepEqual(compareStates([[],[]]),{common:0,distinct:0,unstable:0});
});

test("必記、可記與禁止逐筆評分，舊標註預設必記，可記不稀釋漏記或誤記",()=>{
  const lines=[line("我常用 Kite，也會用 Nova 和 Atom")];
  const label={line:0,field:"常用軟體" as const,value:"Kite",aliases:[],days:365};
  const gold=reference(lines,[label,{...label,value:"Nova",tier:"optional"},
    {...label,value:"Atom",tier:"forbidden"}],10);
  const app=(value:string):Fact=>({speaker:"A",field:"常用軟體",value,expiresAt:null});
  const full=score([app("Kite"),app("Nova"),app("Atom"),app("未知")],gold);
  assert.deepEqual(full,{...emptyCounts(),tp:1,fp:2,optionalSaved:1,forbiddenWrites:1});
  assert.deepEqual(score([],gold),{...emptyCounts(),fn:1,optionalSkipped:1});
  assert.deepEqual(score([app("Nova"),app("NOVA")],gold),
    {...emptyCounts(),fn:1,fp:1,optionalSaved:1});
  assert.equal(score([],gold.slice(2)).correctEmpty,1);
  assert.equal(score([],gold.slice(1)).empty,0);
  const total=emptyCounts();
  addCounts(total,full);
  addCounts(total,score([],gold));
  assert.deepEqual(total,{...full,fn:1,optionalSkipped:1});
});

test("可記也要核對作者、欄位、別名與時效，不能豁免其他輸出",()=>{
  const label={line:0,field:"常用軟體" as const,value:"Nova",aliases:["Nova App"],days:1,tier:"optional" as const};
  const gold=reference([line("我用 Nova")],[label],1+day);
  const p:Fact={speaker:"A",field:"常用軟體",value:"ＮＯＶＡ  App",expiresAt:null};
  const r=measure([p],gold,1+day);
  assert.equal(r.then.optionalSaved,1);
  assert.equal(r.then.tp,0);
  assert.equal(r.now.fp,1);
  assert.equal(r.misused,1);
  assert.deepEqual(score([{...p,speaker:"B"}],gold),
    {...emptyCounts(),wrongOwner:1,fp:1,optionalSkipped:1});
  for (const other of [{...p,field:"興趣" as const},{...p,value:"另一個軟體"}]) {
    assert.deepEqual(score([other],gold),{...emptyCounts(),fp:1,optionalSkipped:1});
  }
});

test("拒絕未定義等級及同一人的重疊標註，不同人可以提到相同事物",()=>{
  const g={line:0,field:"常用軟體" as const,value:"Nova",aliases:[],days:30};
  const row={group:"focus",digest:"a".repeat(64),gold:[{...g,tier:"maybe"}]};
  assert.throws(()=>packet.parse({before:1,rows:[row]}));
  const lines=[line("Nova App"),line("Nova","B")];
  assert.throws(()=>reference(lines,[g,{...g,value:"App",aliases:["nova"],tier:"forbidden"}],10));
  const both=reference(lines,[g,{...g,line:1,tier:"optional"}],10);
  assert.equal(both.length,2);
  assert.equal(both[0]?.tier,"required");
});
