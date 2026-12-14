import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createFriendMatches } from "../src/threads-friends.js";
import type { Topic } from "../src/threads-digest.js";
import { trendPrompt } from "../src/threads-trends.js";

test("按同一伺服器及頻道配對，有分享、明確喜好或跨日討論才推薦，過濾反感與敏感主題", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE channel_messages(channel_id, message_id, author_id, speaker, created_at, content);
    CREATE TABLE threads_archive_signals(channel, message, tags, links);
    CREATE TABLE threads_share_topics(guild, link, keywords);
    INSERT INTO threads_share_topics VALUES ('g','post:original','["地瓜球"]');
  `);
  let i = 0;
  function add(name: string, tag: string, text: string, days = 0, channel = "c", link = "") {
    db.prepare("INSERT INTO channel_messages VALUES(?,?,?,?,?,?)")
      .run(channel, ++i, name, name, Date.now() - days * 86400000, text);
    db.prepare("INSERT INTO threads_archive_signals VALUES(?,?,?,?)").run(channel, i, JSON.stringify([tag]), link);
  }
  add("小白", "", "", 360, "c", "https://threads.com/@food/post/original");
  add("小黑", "遊戲", "我很喜歡打遊戲。");
  add("小綠", "音樂", "音樂");
  add("小紅", "貓咪", "我喜歡貓咪", 4);
  add("小紅", "貓咪", "我不喜歡貓咪了");
  add("小黃", "台灣時事", "我喜歡政治");
  add("小灰", "棒球", "我喜歡棒球", 0, "secret");
  add("@everyone", "影劇", "我喜歡電影");
  for (const n of [0,1,2]) add("小紫", "動漫", "新番", n);
  let visible = true;
  const client = { user: { id: "bot" }, channels: { cache: { get: () => ({
    guildId: "g", isTextBased: () => true, isDMBased: () => false, viewable: visible,
    permissionsFor: () => ({ has: () => true }), guild: { members: { cache: new Map() } },
  }) } } };
  const matcher = createFriendMatches(db, client as any, new Set(["c","secret"]));
  const posts: Topic[] = ["地瓜球","遊戲","音樂","貓咪","台灣時事","棒球","影劇","動漫"].map((topic, n) =>
    ({ topic, permalink: "post" + n, guild: "g", source: n ? "interest" : "share", summary: "這是測試用的公開見聞" }));
  matcher.refresh(posts);
  const lookup = (p: Topic) => matcher.lookup("g", "c", p);
  assert.deepEqual(posts.map(p => lookup(p)?.name), ["小白","小黑",undefined,undefined,undefined,undefined,undefined,"小紫"]);
  assert.equal(matcher.lookup("other","c",posts[0]!), undefined);
  assert.equal(matcher.lookup("g","secret",posts[5]!)?.name, "小灰");
  const prompt = trendPrompt(posts,2500,lookup,[])!;
  assert.match(prompt,/小白/);
  assert.match(prompt,/小黑/);
  assert.doesNotMatch(prompt,/小灰|@everyone|original/);
  assert.equal(trendPrompt(posts,5,lookup,[]),undefined);
  visible = false;
  assert.equal(lookup(posts[0]!),undefined);
  visible = true;
  matcher.refresh([]);
  assert.equal(lookup(posts[0]!),undefined);
});

test("同頻道換成無歷史權限的提問者，逐字稿不帶入前輪的 Threads 配對", async () => {
  const { ChatEngine } = await import("../src/core/chat.js");
  const inputs: string[] = [];
  const engine = new ChatEngine({
    persona: "大肥魚", contextTokens: 8192, maxOutputTokens: 512, historyMaxMessages: 10, queueMaxPending: 8,
    getThreadsContext: (_, __, allowed) => allowed ? "配對測試暱稱" : "公開見聞",
    completer: { async complete(messages) { inputs.push(JSON.stringify(messages)); return "嗨"; } },
  });
  await engine.reply("same", "你好", "A", { allowThreadsHints: true });
  await engine.reply("same", "你好", "B", { allowThreadsHints: false });
  assert.match(inputs[0]!, /配對測試暱稱/);
  assert.doesNotMatch(inputs[1]!, /配對測試暱稱/);
  assert.match(inputs[1]!, /公開見聞/);
});
