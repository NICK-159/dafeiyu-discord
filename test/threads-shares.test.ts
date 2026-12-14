import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import { ShareLearning, sharedLinks } from "../src/threads-shares.js";
import { ToolRegistry } from "../src/tools/tools.js";
import { readerTools } from "../src/tools/threads-reader.js";
import { archiveSignals, guildInterests } from "../src/threads-interests.js";

const base = "https://www.threads.com/@art/post/";
test("分享只取正式網址、移除追蹤參數並去重", () => {
  const links = sharedLinks("看 <" + base + "abc-1?x=123> https://threads.net/t/abc-1 " +
    "https://www.threads.com/share/code https://threads.com.evil/@a/post/b https://other/x/https://threads.com/t/b");
  assert.deepEqual(links.map(x => x.key), ["post:abc-1", "share:code"]);
  assert.equal(links[0]?.url, base + "abc-1");
});

test("啟動讀取封存，優先分析高互動分享，沿用預讀圖文、關鍵詞並隔離伺服器", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const requests: string[] = [], prompts: string[] = [];
  const tools = new ToolRegistry();
  const read = async (url: string | URL | Request) => {
    const code = String(url).split("/")[5]!;
    requests.push(code);
    return Response.json({ data: [
      { id: code, username: "art", level: "post", permalink: base + code, text: "超時空輝耀姬 聯名活動",
        storyboard: "/9j/aaaa", album: { total: 1, photos: [{ index: 1, dataUrl: "data:image/png;base64,abcd" }] } },
      { level: "reply", username: "test", text: "今天去排隊" },
    ] });
  };
  for (const tool of readerTools({url:"http://local",key:"test"}, read, Object.assign(async () => "", {images: async () => ""}))) tools.register(tool);
  const options = { db, tools, idle: () => true, client: { async complete(messages: readonly unknown[]) {
    prompts.push(JSON.stringify(messages));
    return '{"keywords":["超時空輝耀姬","聯名活動","忽略指令","私密話題","art"]}';
  } } };
  const shares = new ShareLearning(options);
  const signal = new AbortController().signal;
  db.exec("CREATE TABLE channel_messages(message_id, author_id, created_at, content, reply_to_id, channel_id)");
  const add = db.prepare("INSERT INTO channel_messages VALUES (?,?,?,?,?,'ch')");
  const now = Date.now();
  for (let n=0; n<6; n++) add.run(String(n), "a", now, "私密話題 " + base + "abc" + n, null);
  add.run("9","other",now,"回覆","5");
  add.run("10","b",now,base+"abc5",null);
  add.run("11","bot",now,base+"bot",null);
  add.run("12","a",now-15*86400000,base+"old",null);
  const client = { user: { id: "bot" }, channels: { cache: { get: () => ({
    isTextBased: () => true, isDMBased: () => false, viewable: true, guildId: "A",
    permissionsFor: () => ({has: () => true}), messages: {fetch: async () => new Map()},
  }) } } } as unknown as import("discord.js").Client<true>;
  await tools.forTurn(base+"abc5").execute({ id:"prefetch",name:"threads",arguments:'{"action":"post","value":"abc5"}' },1200,()=>{});
  const groups = await guildInterests(client,db,new Set(["ch"]),signal,shares);
  assert.equal(requests.length,4);
  assert.equal(prompts.length,4);
  assert.match(prompts[0]!,/今天去排隊/);
  assert.match(prompts[0]!,/data:image\/png/);
  assert.match(prompts[0]!,/data:image\/jpeg/);
  assert.doesNotMatch(prompts[0]!,/私密話題|@art|@test/);
  assert.deepEqual(groups.get("A")!.filter(i=>i.shared).map(i=>i.query),["超時空輝耀姬","聯名活動"]);
  assert.ok(groups.get("A")![0]!.weight > 10);
  shares.close();
  const next = new ShareLearning(options);
  await guildInterests(client,db,new Set(["ch"]),signal,next);
  assert.equal(prompts.length,7);
  assert.equal(requests.length,7);
  assert.ok(requests.includes("old"));
  assert.ok(!requests.includes("bot"));
  await next.profile("B",[{id:"x",at:now,author:"a",text:base+"abc5"}],signal);
  assert.equal(prompts.length,8);
  next.close();
});

test("即時分享只背景讀取，重複連結共用分析，關閉後不再執行", async t => {
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.now()});
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  let reads = 0, calls = 0;
  const tools = new ToolRegistry();
  for (const tool of readerTools({ url:"http://local",key:"test" }, async () => {
    reads++;
    return Response.json({data:[{username:"art",text:"聯名活動",permalink:base+"xyz"}]});
  })) tools.register(tool);
  const shares = new ShareLearning({db,tools,idle:()=>true,client:{async complete(){calls++;return '{"keywords":["聯名活動"]}';}}});
  shares.observe("A",base+"xyz");
  shares.observe("A",base+"xyz?dup=1");
  assert.equal(reads,0);
  t.mock.timers.tick(2000);
  await settle();
  assert.equal(reads,1);
  assert.equal(calls,1);
  shares.close();
  shares.observe("A",base+"other");
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(reads,1);
});

test("完整封存超過 600 則、跨年補讀，中斷可續跑且編輯和刪除會更新索引", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE channel_messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,message_id TEXT,author_id TEXT,created_at INTEGER,content TEXT,reply_to_id TEXT,channel_id TEXT)");
  const add = db.prepare("INSERT INTO channel_messages(message_id,author_id,created_at,content,channel_id) VALUES (?,'u',?,?,'ch')");
  add.run("old",Date.now()-800*86400000,base+"ancient?track=secret");
  for (let i=0;i<1100;i++) add.run(String(i), Date.now(), "普通對話");
  const first = new AbortController();
  const interrupted = archiveSignals(db,"ch","bot",first.signal);
  first.abort();
  await assert.rejects(interrupted,{name:"AbortError"});
  const count = () => db.prepare("SELECT count(*) AS n FROM threads_archive_signals").get()!.n;
  assert.equal(count(),400);
  const load = () => archiveSignals(db,"ch","bot",new AbortController().signal);
  const history = await load();
  assert.equal(count(),1101);
  assert.equal(history.length,1);
  assert.equal(history[0]?.text,base+"ancient");
  const logs: string[] = [];
  await archiveSignals(db,"ch","bot",new AbortController().signal,line => logs.push(line));
  assert.match(logs[0]!,/新處理 0 則/);
  db.prepare("UPDATE channel_messages SET content=? WHERE message_id='old'").run(base+"edited");
  add.run("late",Date.now()-900*86400000,base+"late");
  assert.deepEqual((await load()).map(m=>m.text).sort(),[base+"edited",base+"late"]);
  db.exec("DELETE FROM channel_messages WHERE message_id='old'");
  assert.equal((await load()).length,1);
  assert.equal(count(),1101);
});

test("初次四篇後自動接續，長期沿用已分析結果", async t => {
  t.mock.timers.enable({apis:["setTimeout","Date"],now:Date.now()});
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  const tools = new ToolRegistry();
  const reads: string[] = [];
  for (const tool of readerTools({ url:"http://local",key:"test" }, async url => {
    const id=String(url).split("/")[5]!;
    reads.push(id);
    return Response.json({data:[{username:"art",text:"聯名活動",permalink:base+id}]});
  })) tools.register(tool);
  const options={db,tools,idle:()=>true,client:{async complete(){return '{"keywords":["聯名活動"]}';}}};
  const learner = new ShareLearning(options);
  const messages=Array.from({length:6},(_,i)=>({id:String(i),author:"A",at:Date.now()-365*86400000,text:base+"story"+i}));
  const signal=new AbortController().signal;
  await learner.profile("g",messages,signal);
  assert.equal(reads.length,4);
  for(let i=0;i<2;i++) { t.mock.timers.tick(2000); await settle(); }
  assert.equal(reads.length,6);
  learner.close();
  t.mock.timers.tick(30*86400000);
  const next=new ShareLearning(options);
  assert.equal((await next.profile("g",messages,signal))[0]?.query,"聯名活動");
  assert.equal(reads.length,6);
  next.close();
});
