import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import sharp from "sharp";
import { EventEmitter } from "node:events";
import { Collection, Events, type Client, type Guild } from "discord.js";
import { EmojiCatalog } from "../src/discord/emoji-catalog.js";
import { emojiSheet, parseMeanings, type Icon } from "../src/discord/emoji-vision.js";
import { parseAndStripLivenessTags, isValidReactionEmoji } from "../src/discord/liveness.js";
import { deliverReaction } from "../src/discord/reaction.js";

const icon = (id: number): Icon => ({ name: "e_" + id, id: String(id), animated: false });
const png = () => sharp({ create: { width: 32, height: 32, channels: 3, background: "red" } }).png().toBuffer();

test("Unicode 單一反應涵蓋旗幟、膚色、按鍵與家庭組合，拒絕多個及未授權的名稱", () => {
  for (const s of ["❤", "❤️", "🇹🇼", "👍🏽", "1️⃣", "👨‍👩‍👧‍👦", "🧑🏾‍🤝‍🧑🏼", "🏳️‍🌈", "🫠"]) {
    assert.ok(isValidReactionEmoji(s), s);
    assert.equal(parseAndStripLivenessTags("[react:" + s + "]嗨").reactionEmoji, s);
  }
  for (const s of ["", "😂😂", "abc", "1", "🇹", "<:other:123456789012345678>"]) {
    assert.equal(parseAndStripLivenessTags("[react:" + s + "]嗨").reactionEmoji, undefined);
  }
  assert.equal(parseAndStripLivenessTags("[react::e_1:][react:😂]嗨", n => n === "e_1").reactionEmoji, "e_1");
});

test("動圖三幀在同一格，跳過下載失敗項目，編號與有效項目一致", async () => {
  const gif = await sharp(Buffer.concat([0, 128, 255].map(v => Buffer.alloc(8 * 8 * 3, v))),
    { raw: { width: 8, height: 24, channels: 3, pageHeight: 8 } }).gif({ delay: [100,100,100] }).toBuffer();
  const sheet = await emojiSheet([icon(1), { ...icon(2), animated: true }], async url =>
    String(url).includes(".gif") ? new Response(new Uint8Array(gif)) : new Response(null, { status: 404 }));
  assert.deepEqual(sheet?.included.map(s => s.id), ["2"]);
  const { data, info } = await sharp(Buffer.from(sheet!.image.split(",")[1]!, "base64")).raw().toBuffer({ resolveWithObject: true });
  const pixels = [48, 120, 192].map(x => data[(96 * info.width + x) * 3]!);
  assert.ok(pixels[0]! < 10 && pixels[1]! > 100 && pixels[2]! > 240);
  assert.deepEqual(parseMeanings('[{"index":1,"description":"[react:hack]","tags":["x"]}]', 1), []);
});

test("閒置才辨識、每批九格、跨啟動重用、分伺服器檢索、角色及刪除重驗", async t => {
  const db = new DatabaseSync(":memory:");
  let idle = false, runs = 0;
  const logs: string[] = [];
  const image = await png();
  const opts = { db, log: (line: string) => logs.push(line), idle: () => idle, request: async () => new Response(new Uint8Array(image)),
    client: { async complete() {
      runs++;
      return JSON.stringify(Array.from({ length: 9 }, (_, i) => ({
        index: i + 1, description: i === 8 ? "貓翻白眼" : "開心", tags: [i === 8 ? "無語" : "笑死"],
      })));
    } },
  };
  const icons = Array.from({ length: 10 }, (_, i) => icon(i + 1));
  const guild = { id: "g", emojis: { cache: new Map(icons.map(e => [e.id, { ...e, available: true, roles: { cache: new Collection() } }])) },
    members: { me: { roles: { cache: new Collection() } } } };
  const c = new EmojiCatalog(opts), next = new EmojiCatalog(opts);
  t.after(() => { c.close(); next.close(); db.close(); });
  c.sync("g", icons);
  assert.match(logs.at(-1)!, /已就緒 0\/10.*剩餘 10/);
  assert.equal(await c.processBatch(), undefined);
  await c.processBatch();
  assert.equal(logs.filter(line => line.includes("等候聊天閒置")).length, 1);
  idle = true;
  assert.equal((await c.processBatch())?.results.length, 9);
  assert.match(logs.at(-1)!, /已就緒 9\/10（90%）.*剩餘 1/);
  assert.equal((await c.processBatch())?.results.length, 1);
  assert.match(logs.at(-1)!, /表情辨識完成.*10\/10（100%）.*本次新增 10.*剩餘 0/);
  c.close();
  next.sync("g", icons);
  assert.match(logs.at(-1)!, /表情辨識完成.*沿用快取 10.*本次新增 0/);
  assert.equal(await next.processBatch(), undefined);
  assert.equal(runs, 2);
  const chosen = next.candidates(guild as unknown as Guild, "蛤");
  assert.match(chosen.text!, /e_9 無語、貓翻白眼/);
  assert.equal(chosen.resolve("e_9")?.id, "9");
  assert.equal(next.candidates({ ...guild, id: "other" } as unknown as Guild, "").text, undefined);
  guild.emojis.cache.get("9")!.roles.cache.set("r", { id: "r" });
  assert.equal(chosen.resolve("e_9"), undefined);
  guild.emojis.cache.delete("9");
  next.sync("g", icons.filter(e => e.id !== "9"));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM discord_emoji_meanings").get()?.n, 9);
  next.sync("g", [icon(11)]);
  assert.equal((await next.processBatch())?.results.length, 1);
  assert.equal(runs, 3);
});

test("啟動與 Gateway 更新同步，下載期間有對話就延後，刪除中的表情不寫回", async t => {
  const db = new DatabaseSync(":memory:");
  const image = await png();
  const gateway = Object.assign(new EventEmitter(), { guilds: { cache: new Map() } });
  const guild = { id: "g", available: true, emojis: { cache: new Collection<string, Icon>() } };
  guild.emojis.cache.set("1", icon(1));
  gateway.guilds.cache.set("g", guild);
  let idle = true, defer = true, calls = 0;
  const catalog = new EmojiCatalog({
    db, idle: () => idle,
    request: async () => {
      if (defer) idle = false;
      return new Response(new Uint8Array(image));
    },
    client: { async complete() {
      calls++;
      guild.emojis.cache.delete("1");
      gateway.emit(Events.GuildEmojiDelete, { guild });
      return '[{"index":1,"description":"貓","tags":["開心"]}]';
    } },
  });
  t.after(() => { catalog.close(); db.close(); });
  catalog.connect(gateway as unknown as Client<true>);
  assert.equal((await catalog.processBatch())?.status, "deferred");
  assert.equal(calls, 0);
  idle = true;
  defer = false;
  await catalog.processBatch();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM discord_emoji_meanings").get()?.n, 0);
  guild.emojis.cache.set("2", icon(2));
  gateway.emit(Events.GuildEmojiCreate, { guild });
  await catalog.processBatch();
  assert.equal(calls, 2);
  assert.equal(db.prepare("SELECT emoji FROM discord_emoji_meanings").get()?.emoji, "2");
  gateway.emit(Events.GuildDelete, guild);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM discord_emoji_meanings").get()?.n, 0);
});

test("辨識失敗有明確原因與重試狀態，用盡次數不顯示完成", async t => {
  const db = new DatabaseSync(":memory:");
  const logs: string[] = [];
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const catalog = new EmojiCatalog({
    db, idle: () => true, log: line => logs.push(line),
    request: async () => new Response(null, { status: 404 }),
    client: { async complete() { throw Error("不應呼叫"); } },
  });
  t.after(() => { catalog.close(); db.close(); });
  catalog.sync("g", [icon(1)]);
  await catalog.processBatch();
  assert.match(logs.at(-1)!, /等待重試.*1 個待重試.*圖片下載失敗/);
  for (const ms of [30000, 60000]) {
    t.mock.timers.tick(ms);
    await catalog.processBatch();
  }
  assert.match(logs.at(-1)!, /本輪結束，部分辨識失敗.*0\/1.*失敗 1/);
  assert.ok(!logs.some(s => s.includes("辨識完成")));
});

test("自訂反應使用當前伺服器 ID，已不可用就略過", async () => {
  const sent: string[] = [];
  const message = { async react(e: string) { sent.push(e); } };
  const result = await deliverReaction(message, "cat_1", true, "嗨", undefined, 1200,
    () => ({ id: "123456789012345678", animated: true }));
  assert.equal(result, "嗨");
  await deliverReaction(message, "cat_1", true, "嗨", undefined, 1200, () => undefined);
  assert.deepEqual(sent, ["cat_1:123456789012345678"]);
});
