import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { shouldRunArchiveBackfill } from "../src/discord/discord.js";
import { ChannelArchiveStore, formatRagReference } from "../src/memory/archive.js";
import { deleteDatabaseFiles, resetExtractedMemory } from "../src/memory/db-reset.js";
import { openDatabase } from "../src/memory/db.js";
import { MemoryStore } from "../src/memory/memory.js";
import { parseRagPlan, planRagLookup } from "../src/memory/rag.js";
import { estimateTokens } from "../src/core/text.js";
import { PendingQuestions } from "../src/memory/working.js";

test("共用主庫升級時保留舊訊息，不猜測回覆關係，重複同步不丟失已知回覆 ID", () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`CREATE TABLE channel_messages(seq INTEGER PRIMARY KEY, channel_id TEXT, message_id TEXT,
      created_at INTEGER, author_id TEXT, speaker TEXT, content TEXT, UNIQUE(channel_id, message_id));
      INSERT INTO channel_messages VALUES (1,'ch','100',1,'alice','甲','舊訊息')`);
    const store = new ChannelArchiveStore(db);
    const reply = { channelId:"ch", messageId:"101", authorId:"bot", speaker:"魚", createdAt:2, content:"是嗎？" };
    store.upsertMany([{...reply,replyToId:"100"}]);
    new ChannelArchiveStore(db).upsertMany([reply]);
    assert.deepEqual(db.prepare("SELECT reply_to_id FROM channel_messages ORDER BY seq").all().map(r=>r.reply_to_id), [null,"100"]);
  } finally { db.close(); }
});

test("Bot 提問只交給同一頻道下一位原發言者，插話、錯誤引用、逾時或另一段回覆使提問失效", () => {
  const tracker = new PendingQuestions();
  const text = "你現在用的顯卡是 RTX 5090 嗎？";
  const send = () => tracker.sent("ch","a","123",100,text);
  send();
  assert.equal(tracker.take("other","a",101),undefined);
  assert.deepEqual(tracker.take("ch","a",101,"123"),{text,at:100});
  assert.equal(tracker.take("ch","a",102),undefined);
  send();
  assert.equal(tracker.take("ch","b",101),undefined);
  assert.equal(tracker.take("ch","a",102),undefined);
  send();
  assert.equal(tracker.take("ch","a",101,"456"),undefined);
  send();
  assert.equal(tracker.take("ch","a",120101),undefined);
  send();
  tracker.sent("ch","a","124",101,"我猜你在玩 APEX！");
  assert.equal(tracker.take("ch","a",102),undefined);
});

test("單一 SQLite DB 同時承載個人記憶與頻道歷史，支援 ±2 對話片段檢索與重疊合併", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dafeiyu-single-db-"));
  const dbPath = path.join(dir, "dafeiyu.sqlite");
  try {
    const db1 = openDatabase(dbPath);
    try {
      const memory = new MemoryStore(db1);
      const archive = new ChannelArchiveStore(db1);
      memory.set("guild:g1", "u1", "稱呼", "尼克", { source: "channel", ownerName: "NICK" });
      archive.upsertMany([
        { channelId: "ch1", messageId: "100", createdAt: Date.UTC(2026, 10, 1), authorId: "u1", speaker: "小明", content: "第一句鋪陳" },
        { channelId: "ch1", messageId: "101", createdAt: Date.UTC(2026, 10, 1) + 1000, authorId: "u2", speaker: "小美", content: "第二句接話" },
        { channelId: "ch1", messageId: "102", createdAt: Date.UTC(2026, 10, 1) + 2000, authorId: "u1", speaker: "小明", content: "下次聚餐我想吃台中麻辣火鍋" },
        { channelId: "ch1", messageId: "103", createdAt: Date.UTC(2026, 10, 1) + 3000, authorId: "u2", speaker: "小美", content: "那我要加鴨血" },
        { channelId: "ch1", messageId: "104", createdAt: Date.UTC(2026, 10, 1) + 4000, authorId: "u1", speaker: "小明", content: "好喔就約週五" },
        { channelId: "ch1", messageId: "105", createdAt: Date.UTC(2026, 10, 1) + 5000, authorId: "u1", speaker: "小明", content: "第六句超界" },
        { channelId: "ch2", messageId: "200", createdAt: Date.UTC(2026, 10, 3), authorId: "u3", speaker: "別人", content: "別的頻道的麻辣火鍋不可洩漏" },
      ]);
      assert.equal(archive.count("ch1"), 6);
      archive.setSyncState("ch1", { oldestMessageId: "100", backfillDone: true });
    } finally {
      db1.close();
    }

    const db2 = openDatabase(dbPath);
    try {
      const memory = new MemoryStore(db2);
      const archive = new ChannelArchiveStore(db2);
      assert.deepEqual(memory.list("guild:g1", "u1"), [{ key: "稱呼", value: "尼克" }]);
      assert.deepEqual(archive.getSyncState("ch1"), { oldestMessageId: "100", backfillDone: true });
      assert.equal(archive.getLatestMessageId("ch1"), "105");
      assert.equal(archive.getLatestMessageId("nonexistent"), null);

      // 命中 102，前後 ±2 應撈出 100, 101, 102, 103, 104（不含 105，不含 ch2）
      const snippets = archive.searchWithContext("ch1", ["麻辣火鍋"], { windowSize: 2, maxSnippets: 3 });
      assert.equal(snippets.length, 1);
      assert.deepEqual(
        snippets[0]!.messages.map((m) => m.messageId),
        ["100", "101", "102", "103", "104"],
      );

      // 多筆重疊命中（102 與 103）會合併成單一片段而不重複
      const merged = archive.searchWithContext("ch1", ["麻辣火鍋", "鴨血"], { windowSize: 2, maxSnippets: 3 });
      assert.equal(merged.length, 1);
      assert.deepEqual(
        merged[0]!.messages.map((m) => m.messageId),
        ["100", "101", "102", "103", "104", "105"],
      );

      // excludeIds 排除已在近期對話中的訊息
      const excluded = archive.searchWithContext("ch1", ["麻辣火鍋"], {
        windowSize: 2,
        excludeIds: new Set(["102", "103", "104"]),
      });
      assert.equal(excluded.length, 0);
    } finally {
      db2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatRagReference 同時組合提及成員公開記憶與 ±2 歷史片段並遵守 token 上限", () => {
  assert.equal(formatRagReference([], [], 400), undefined);
  const snippets = [
    {
      messages: [
        { seq: 1, channelId: "ch1", messageId: "1", createdAt: Date.UTC(2026, 11, 1), authorId: "u1", speaker: "小明", content: "上次吃麻辣鍋超辣" },
        { seq: 2, channelId: "ch1", messageId: "2", createdAt: Date.UTC(2026, 11, 1) + 1000, authorId: "u2", speaker: "小美", content: "下次點小辣就好" },
      ],
    },
  ];
  const memberMemories = [
    {
      ownerId: "u2",
      speaker: "小美",
      facts: [{ key: "興趣", value: "愛玩 Minecraft", source: "channel" as const }],
    },
  ];
  const formatted = formatRagReference(snippets, memberMemories, 300);
  assert.ok(formatted);
  assert.ok(estimateTokens(formatted) <= 300);
  assert.match(formatted, /提及成員的公開頻道記憶/);
  assert.match(formatted, /記得 小美：興趣是「愛玩 Minecraft」/);
  assert.match(formatted, /頻道歷史片段 1｜2026-12-01/);
  assert.match(formatted, /小明：上次吃麻辣鍋超辣/);
});

test("parseRagPlan 與 planRagLookup：由 LLM 決定查詢詞與提及成員，無效輸出安全降級", async () => {
  assert.deepEqual(parseRagPlan('{"queries":[],"members":[]}'), { queries: [], members: [] });
  assert.deepEqual(
    parseRagPlan('```json\n{"queries":["RTM","Forge","PUBG","多餘第四個"],"members":["小明","小美","第三個"]}\n```'),
    { queries: ["RTM", "Forge", "PUBG"], members: ["小明", "小美"] },
  );
  assert.deepEqual(parseRagPlan("不是 JSON"), { queries: [], members: [] });

  const plan = await planRagLookup(
    { complete: async () => '{"queries":["麻辣鍋"],"members":["小美"]}' },
    "小明",
    "上次小美說麻辣鍋怎樣？",
  );
  assert.deepEqual(plan, { queries: ["麻辣鍋"], members: ["小美"] });

  const fallback = await planRagLookup(
    { complete: async () => { throw new Error("timeout"); } },
    "小明",
    "測試失敗降級",
  );
  assert.deepEqual(fallback, { queries: [], members: [] });
});

test("ChannelArchiveStore：追蹤每位成員的記憶抽取進度並排除機器人本人", () => {
  const store = new ChannelArchiveStore(":memory:");
  try {
    store.upsertMany([
      { channelId: "ch1", messageId: "1", createdAt: 100, authorId: "u1", speaker: "小明", content: "我愛吃拉麵" },
      { channelId: "ch1", messageId: "2", createdAt: 200, authorId: "bot1", speaker: "大肥魚", content: "好喔" },
      { channelId: "ch1", messageId: "3", createdAt: 300, authorId: "u1", speaker: "小明", content: "每週五都會去吃" },
      { channelId: "ch1", messageId: "4", createdAt: 400, authorId: "u2", speaker: "小美", content: "我只喝無糖綠" },
    ]);
    const pending = store.listAuthorsPendingExtraction("ch1", "bot1");
    assert.deepEqual(
      pending.map((a) => a.authorId).sort(),
      ["u1", "u2"],
    );

    const u1Msgs = store.getUnextractedMessages("ch1", "u1", 10);
    assert.equal(u1Msgs.length, 2);
    assert.equal(u1Msgs[0]?.messageId, "1");
    assert.equal(u1Msgs[1]?.messageId, "3");

    store.setExtractSeq("ch1", "u1", u1Msgs[1]!.seq);
    assert.deepEqual(store.getUnextractedMessages("ch1", "u1", 10), []);
    assert.deepEqual(
      store.listAuthorsPendingExtraction("ch1", "bot1").map((a) => a.authorId),
      ["u2"],
    );
  } finally {
    store.close();
  }
});

test("resetExtractedMemory 與 deleteDatabaseFiles：只清自動記憶與進度、保留手動記憶與頻道歷史", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dafeiyu-reset-"));
  const dbPath = path.join(dir, "dafeiyu.sqlite");
  try {
    const db = openDatabase(dbPath);
    try {
      const memory = new MemoryStore(db);
      const archive = new ChannelArchiveStore(db);
      memory.set("guild:g1", "u1", "自動梗", "來自歷史", { source: "channel", ownerName: "小明" });
      memory.set("guild:g1", "u1", "手動備忘", "必須保留", { source: "manual", ownerName: "小明" });
      archive.upsertMany([
        { channelId: "ch1", messageId: "1", createdAt: 100, authorId: "u1", speaker: "小明", content: "舊訊息保留" },
      ]);
      archive.setExtractSeq("ch1", "u1", 1);
    } finally {
      db.close();
    }

    const res = resetExtractedMemory(dbPath);
    assert.equal(res.existed, true);
    assert.equal(res.clearedFacts, 1);
    assert.equal(res.clearedStates, 1);

    const reopened = openDatabase(dbPath);
    try {
      const memory = new MemoryStore(reopened);
      const archive = new ChannelArchiveStore(reopened);
      assert.deepEqual(memory.list("guild:g1", "u1"), [{ key: "手動備忘", value: "必須保留" }]);
      assert.equal(archive.count("ch1"), 1);
      assert.equal(archive.listAuthorsPendingExtraction("ch1", "bot1").length, 1);
    } finally {
      reopened.close();
    }

    const removed = deleteDatabaseFiles(dbPath);
    assert.ok(removed.includes(dbPath));
    assert.equal(resetExtractedMemory(dbPath).existed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldRunArchiveBackfill：0 則且無 oldestMessageId 時即使曾誤標 backfillDone=true 也允許自動重試", () => {
  assert.equal(shouldRunArchiveBackfill(false, 0, null), true);
  assert.equal(shouldRunArchiveBackfill(true, 0, null), true);
  assert.equal(shouldRunArchiveBackfill(true, 50, "123456"), false);
  assert.equal(shouldRunArchiveBackfill(true, 0, "123456"), false);
});
