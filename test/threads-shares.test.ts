import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as settle } from "node:timers/promises";
import { ShareLearning, sharedLinks } from "../src/threads-shares.js";
import { ToolRegistry } from "../src/tools/tools.js";
import { readerTools } from "../src/tools/threads-reader.js";
import { guildInterests } from "../src/threads-interests.js";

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
  assert.equal(prompts.length,6);
  assert.equal(requests.length,6);
  assert.ok(requests.every(x => /^abc\d$/.test(x)));
  await next.profile("B",[{id:"x",at:now,author:"a",text:base+"abc5"}],signal);
  assert.equal(prompts.length,7);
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
