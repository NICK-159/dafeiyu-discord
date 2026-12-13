import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { Agent } from "@mastra/core/agent";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { PersonalMemory, profileProcessor } from "../src/profile/memory.js";
import { parseAction, profileSchema } from "../src/profile/schema.js";

function profiles(t: test.TestContext, clock = Date.now) {
  const storage = new LibSQLStore({ id: "test", url: ":memory:" });
  t.after(() => storage.close());
  return new PersonalMemory(storage, clock);
}

test("固定欄位，排除未知鍵、敏感資料、提問、轉述、否定與不確定句", () => {
  assert.equal(profileSchema.safeParse({ 自訂記憶: [] }).success, false);
  for (const input of ["別人說我喜歡玩 Apex", "我最近在玩 Apex 嗎？", "我以前玩過嗎", "我喜歡玩 A，才怪", "我喜歡玩 A 或是 B", "我不玩 Apex", "他叫我路人", "請叫我小魚？"]) {
    assert.equal(parseAction(input), "ignore", input);
  }
  for (const input of ["記住 自訂記憶=測試", "記住 稱呼=<test>", "記住 常用軟體=密碼", "記住 興趣=０９１２３４５６７８", "記住 __proto__=test"]) {
    assert.equal(parseAction(input), "invalid");
  }
});

test("本人指定優先，單值可手動修正，多值合併去重，反向偏好衝突受保護", async t => {
  const m = profiles(t);
  const say = (s: string) => m.studio("test", "message", s);
  await say("記住 稱呼=小雨");
  assert.equal((await say("請叫我小草")).outcome, "protected");
  assert.deepEqual((await say("我的記憶")).values.稱呼, ["小雨"]);
  await say("記住 稱呼=小草");
  await say("我喜歡玩 Minecraft");
  await say("我喜歡玩 minecraft");
  await say("記住 喜愛遊戲=Apex");
  assert.equal((await say("我不喜歡玩 Apex")).outcome, "protected");
  assert.deepEqual((await say("我的記憶")).values.喜愛遊戲, ["minecraft", "Apex"]);
  await say("我不喜歡玩 Minecraft");
  await say("記住 不喜歡的遊戲=Apex");
  assert.deepEqual((await say("我的記憶")).values, { 稱呼: ["小草"], 不喜歡的遊戲: ["Minecraft", "Apex"] });
  assert.equal((await say("忘記 不喜歡的遊戲=MINECRAFT")).outcome, "forgotten");
  assert.equal((await say("忘記 不喜歡的遊戲=MINECRAFT")).outcome, "missing");
  await say("忘記 稱呼");
  assert.deepEqual((await say("我的記憶")).values, { 不喜歡的遊戲: ["Apex"] });
});

test("玩過、最近在玩和喜歡分開保存，近期記憶到期後讀取會清理", async t => {
  let now = 1;
  const m = profiles(t, () => now);
  await m.studio("test", "1", "我最近都在玩 FF14");
  await m.studio("test", "2", "我以前玩過 LoL");
  await m.studio("test", "3", "我喜歡玩原神");
  const read = async () => (await m.studio("test", "4", "我的記憶")).values;
  assert.deepEqual(await read(), { 目前遊玩: ["FF14"], 曾經遊玩: ["LoL"], 喜愛遊戲: ["原神"] });
  now += 30 * 86400000;
  assert.deepEqual(await read(), { 曾經遊玩: ["LoL"], 喜愛遊戲: ["原神"] });
  now = 1;
  assert.equal((await read()).目前遊玩, undefined);
});

test("明確停止遊玩會移到曾經遊玩，保留喜好與手動指定的遊戲", async t => {
  const m = profiles(t);
  const say = (s: string) => m.studio("test", "m", s);
  await say("我最近在玩 Minecraft");
  await say("我喜歡玩 Minecraft");
  await say("記住 目前遊玩=Apex");
  assert.equal((await say("我現在不玩 Apex 了")).outcome, "protected");
  assert.equal((await say("我現在不玩 Minecraft 了")).outcome, "saved");
  assert.deepEqual((await say("我的記憶")).values,
    { 目前遊玩: ["Apex"], 曾經遊玩: ["Minecraft"], 喜愛遊戲: ["Minecraft"] });
});

test("共用頻道分開發言者，同一帳號跨伺服器、不同頻道、Studio 都互相隔離", async t => {
  const m = profiles(t);
  const event = { guildId: "100000000000000001", channelId: "200000000000000001",
    author: { id: "300000000000000001", bot: false }, id: "400000000000000001",
    content: "我喜歡玩 Minecraft", webhookId: null };
  const other = { ...event, author: { id: "300000000000000002", bot: false }, content: "我喜歡玩 Apex" };
  const channels = new Set([event.channelId, "200000000000000002"]);
  await m.discord(event, channels);
  await m.discord(other, channels);
  const read = (e: typeof event) => m.discord({ ...e, content: "我的記憶" }, channels);
  assert.deepEqual((await read(event))?.values, { 喜愛遊戲: ["Minecraft"] });
  assert.deepEqual((await read(other))?.values, { 喜愛遊戲: ["Apex"] });
  assert.deepEqual((await read({ ...event, channelId: "200000000000000002" }))?.values, {});
  assert.deepEqual((await read({ ...event, guildId: "100000000000000002" }))?.values, {});
  assert.deepEqual((await m.studio(event.channelId, event.id, "我的記憶")).values, {});
  assert.equal(m.discord(event, new Set()), null);
  assert.equal(m.discord({ ...event, webhookId: "fake" }, channels), null);
  assert.equal(m.discord({ ...event, author: { ...event.author, bot: true } }, channels), null);
});

test("同一人並行寫入不丟資料，興趣超過八筆也可保留", async t => {
  const m = profiles(t);
  const input = Array.from({ length: 9 }, (_, i) => "記住 興趣=hi" + i);
  const results = await Promise.all(input.map((v, i) => m.studio("thread", String(i), v)));
  assert.equal(results.at(-1)?.outcome, "saved");
  assert.equal(results.at(-1)?.values.興趣?.length, 9);
});

test("重開 LibSQL 仍能載入，個人記憶受保護，無須保留對話歷史", async t => {
  const dir = mkdtempSync(join(tmpdir(), "fish-profile-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { id: "probe", url: pathToFileURL(join(dir, "probe.db")).href };
  // Windows 的 libsql 原生模組可能在程序退出時才釋放檔案。用兩個程序驗證實際重啟。
  const probe = (text: string) => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { PersonalMemory } from "./src/profile/memory.ts";
    import { LibSQLStore } from "@mastra/libsql";
    const store = new LibSQLStore(${JSON.stringify(options)});
    try {
      const result = await new PersonalMemory(store).studio("thread", "m1", ${JSON.stringify(text)});
      console.log(JSON.stringify(result.values));
    } finally { await store.close(); }
  `], { encoding: "utf8", cwd: join(import.meta.dirname, ".."), windowsHide: true });
  probe("記住 常用軟體=Test 123");
  assert.deepEqual(JSON.parse(probe("我的記憶")), { 常用軟體: ["Test 123"] });
});

test("實際 Mastra Agent 只處理這輪訊息，歷史指令不重播，跨串不帶入檔案", async t => {
  const profilesDb = profiles(t);
  const store = new LibSQLStore({ id: "agent", url: ":memory:" });
  await store.init();
  t.after(() => store.close());
  const inputs: string[] = [];
  const provider = createOpenAICompatible({
    name: "test", baseURL: "http://localhost/v1",
    fetch: async (_, init) => {
      const msgs = JSON.parse(String(init?.body)).messages as { role: string; content: string }[];
      inputs.push(JSON.stringify(msgs.filter(m => m.role === "system")));
      return Response.json({ id: "mock", model: "test", created: 1, object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "記住 稱呼=不能照抄" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    },
  });
  const agent = new Agent({ id: "test", name: "test", instructions: "test", model: provider.chatModel("test"),
    inputProcessors: [profileProcessor(profilesDb)],
    memory: new Memory({ storage: store, options: { lastMessages: 16, semanticRecall: false } }) });
  const send = (thread: string, text: string) =>
    agent.generate(text, { memory: { thread, resource: "sandbox" } });
  assert.match((await send("A", "記住 稱呼=測試魚")).text, /已記住/);
  await send("A", "你好");
  assert.match((await send("A", "我的記憶")).text, /測試魚/);
  assert.match((await send("B", "我的記憶")).text, /空的/);
  assert.match((await send("A", "忘記 稱呼")).text, /移除/);
  assert.match((await send("A", "我的記憶")).text, /空的/);
  await send("A", "晚安");
  assert.equal(inputs.length, 2);
  assert.match(inputs[0]!, /未更新/);
  assert.match(inputs[0]!, /測試魚/);
  assert.doesNotMatch(inputs[1]!, /測試魚|不能照抄/);
});
