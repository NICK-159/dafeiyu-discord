import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { LivenessConfig } from "../src/config.js";
import type { ChatCompleter, LlmMessage, LlmTurn, ToolDefinition } from "../src/core/llm.js";
import {
  DEBUG_STRANGER_ID,
  DebugChatSession,
  runDebugChatLoop,
  type DebugSessionOptions,
} from "../src/debug/debug-session.js";
import { createRecordingCompleter, type RecordedLlmCall } from "../src/debug/prompt-recorder.js";
import {
  DebugDbError,
  createReadOnlySources,
  openReadOnlyDatabase,
} from "../src/debug/readonly-sources.js";
import { guildMemoryScope as discordGuildMemoryScope } from "../src/discord/discord.js";
import { GuildPersonaStore } from "../src/discord/guild-persona.js";
import { ChannelDiaryStore, LivenessTracker } from "../src/discord/liveness.js";
import {
  buildTextReplyContext,
  guildMemoryScope,
  resolveHistoryFetchLimit,
  type ReplyContextSources,
} from "../src/discord/reply-context.js";
import { ChannelArchiveStore } from "../src/memory/archive.js";
import { openDatabase } from "../src/memory/db.js";
import { MemoryStore } from "../src/memory/memory.js";
import { ToolRegistry, createCurrentTimeTool } from "../src/tools/tools.js";

const GUILD = "900000000000000001";
const CHANNEL = "800000000000000001";
const BOT_ID = "700000000000000001";
const MING = "100000000000000001";
const MEI = "100000000000000002";
const T0 = Date.UTC(2026, 10, 1, 4, 0, 0);
const DAY = 86_400_000;

const LIVENESS: LivenessConfig = {
  burstReply: false,
  reactionsEnabled: true,
  presenceEnabled: false,
  moodEnabled: true,
  diaryEnabled: true,
  followupEnabled: true,
  followupCooldownMs: 300_000,
  nameTriggerWords: [],
  nameTriggerCooldownMs: 0,
};

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 唯讀連線關閉後不可留下待寫回主檔的 WAL 內容（側檔不存在或為 0 bytes）。 */
function assertNoPendingWal(dbPath: string): void {
  const walPath = `${dbPath}-wal`;
  assert.ok(
    !existsSync(walPath) || statSync(walPath).size === 0,
    "唯讀連線關閉後 -wal 側檔應不存在或為 0 bytes",
  );
}

function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dafeiyu-debug-chat-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** 以正式 store 建立一份測試資料庫（暫存檔），回傳前關閉寫入端。 */
function seedDatabase(dbPath: string): void {
  const db = openDatabase(dbPath);
  try {
    const memory = new MemoryStore(db, 0, () => T0);
    memory.set(guildMemoryScope(GUILD), MING, "暱稱", "明哥", { ownerName: "小明" });
    memory.set(guildMemoryScope(GUILD), MING, "喜歡的食物", "麻辣火鍋", { source: "channel", ownerName: "小明" });
    memory.set(guildMemoryScope(GUILD), MEI, "稱呼", "美美", { source: "channel", ownerName: "小美" });
    memory.set(guildMemoryScope(GUILD), MEI, "祕密", "不可外流的手動記憶", { ownerName: "小美" });
    // 另一個有期限的 store 寫入一筆「T0 + 1 天」到期的記憶，用來驗證唯讀端只過濾、不刪除。
    const expiring = new MemoryStore(db, 1, () => T0);
    expiring.set(guildMemoryScope(GUILD), MING, "短期", "會過期的記憶", { ownerName: "小明" });

    const archive = new ChannelArchiveStore(db);
    archive.upsertMany([
      { channelId: CHANNEL, messageId: "1001", createdAt: T0 + 1000, authorId: MING, speaker: "小明", content: "上次聚餐的麻辣火鍋超讚" },
      { channelId: CHANNEL, messageId: "1002", createdAt: T0 + 2000, authorId: MEI, speaker: "小美", content: "下次換吃燒肉啦" },
      { channelId: CHANNEL, messageId: "1003", createdAt: T0 + 3000, authorId: BOT_ID, speaker: "大肥魚", content: "本魚都可以" },
      { channelId: CHANNEL, messageId: "1004", createdAt: T0 + 4000, authorId: "100000000000000003", speaker: "阿強", content: "我只潛水" },
      { channelId: CHANNEL, messageId: "1005", createdAt: T0 + 5000, authorId: MING, speaker: "小明", content: "今天好冷" },
      { channelId: CHANNEL, messageId: "1006", createdAt: T0 + 6000, authorId: MEI, speaker: "小美", content: "真的" },
    ]);
    new ChannelDiaryStore(db).upsert(CHANNEL, "2026-11-01", "今天大家在吵火鍋還是燒肉", 6, T0);
    new GuildPersonaStore(db, () => T0).set(GUILD, "在這個伺服器講話要更嘴砲一點", "admin");
  } finally {
    db.close();
  }
}

interface FakeLlm {
  completer: ChatCompleter;
  mainCalls: LlmMessage[][];
  plannerCalls: LlmMessage[][];
}

/** 依 system prompt 分辨 RAG 規劃請求與主對話請求的假模型；完全不打網路。 */
function createFakeLlm(plan: { queries: string[]; members: string[] }, reply: string): FakeLlm {
  const mainCalls: LlmMessage[][] = [];
  const plannerCalls: LlmMessage[][] = [];
  return {
    mainCalls,
    plannerCalls,
    completer: {
      async complete(messages) {
        const system = messages[0];
        if (typeof system?.content === "string" && system.content.includes("檢索判斷器")) {
          plannerCalls.push([...messages]);
          return JSON.stringify(plan);
        }
        mainCalls.push([...messages]);
        return reply;
      },
    },
  };
}

function sessionOptions(
  dbSources: DebugSessionOptions["sources"],
  llm: FakeLlm,
  overrides: Partial<DebugSessionOptions> = {},
): DebugSessionOptions {
  return {
    persona: "你是大肥魚。",
    completer: llm.completer,
    auxCompleter: llm.completer,
    sources: dbSources,
    contextTokens: 4096,
    maxOutputTokens: 512,
    historyMaxMessages: 4,
    queueMaxPending: 5,
    memoryEnabled: true,
    archiveEnabled: true,
    liveness: LIVENESS,
    botId: BOT_ID,
    now: () => T0 + 60_000,
    ...overrides,
  };
}

async function* linesOf(...lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line;
}

function textOf(message: LlmMessage | undefined): string {
  return typeof message?.content === "string" ? message.content : "";
}

// ───────────────────────── buildTextReplyContext ─────────────────────────

interface SourceCalls {
  list: Array<[string, string]>;
  plan: Array<[string, string, number]>;
  search: Array<{ channelId: string; queries: readonly string[]; options: unknown }>;
  members: Array<[string, string, readonly string[]]>;
  diaries: Array<[string, number | undefined]>;
  persona: string[];
  liveness: Array<{ channelId: string; opts: unknown }>;
}

function fakeSources(
  plan: { queries: string[]; members: string[] },
  overrides: Partial<ReplyContextSources> = {},
): { sources: ReplyContextSources; calls: SourceCalls } {
  const calls: SourceCalls = { list: [], plan: [], search: [], members: [], diaries: [], persona: [], liveness: [] };
  const sources: ReplyContextSources = {
    memoryStore: {
      list: (scope, owner) => {
        calls.list.push([scope, owner]);
        return [{ key: "暱稱", value: "明哥" }];
      },
      findPublicByMemberNames: (scope, excludeOwner, names) => {
        calls.members.push([scope, excludeOwner, names]);
        return [{ ownerId: MEI, speaker: "小美", facts: [{ key: "稱呼", value: "美美", source: "channel" }] }];
      },
    },
    archiveStore: {
      searchWithContext: (channelId, queries, options) => {
        calls.search.push({ channelId, queries, options });
        return [
          {
            messages: [
              { seq: 1, channelId, messageId: "1", createdAt: T0, authorId: MING, speaker: "小明", content: "火鍋舊事" },
            ],
          },
        ];
      },
    },
    diaryStore: {
      listRecent: (channelId, limit) => {
        calls.diaries.push([channelId, limit]);
        return [{ channelId, diaryDate: "2026-11-01", summary: "日記內容", msgCount: 3, updatedAt: T0 }];
      },
    },
    guildPersonaStore: {
      getPromptSection: (guildId) => {
        calls.persona.push(guildId);
        return "【人設段落】";
      },
    },
    livenessTracker: {
      buildPromptSection: (channelId, opts) => {
        calls.liveness.push({ channelId, opts });
        return "【互動段落】";
      },
    },
    liveness: LIVENESS,
    planRag: async (speaker, userText, recentHistory) => {
      calls.plan.push([speaker, userText, recentHistory.length]);
      return plan;
    },
    ...overrides,
  };
  return { sources, calls };
}

test("buildTextReplyContext：記憶頻道完整組裝，段落順序為 人設 → 互動節奏 → 呼叫端附加段落", async () => {
  const { sources, calls } = fakeSources({ queries: ["火鍋"], members: ["小美"] });
  const excludeIds = new Set(["55"]);
  const history = [{ role: "user" as const, content: "小美：嗨" }];
  const ctx = await buildTextReplyContext(sources, {
    guildId: GUILD,
    channelId: CHANNEL,
    authorId: MING,
    speaker: "小明",
    baseText: "還記得火鍋嗎",
    isMemoryChannel: true,
    historyOverride: history,
    excludeIds,
    appendSections: () => ["【活動段落】", undefined],
  });

  assert.deepEqual(calls.list, [[`guild:${GUILD}`, MING]]);
  assert.deepEqual(calls.plan, [["小明", "還記得火鍋嗎", 1]]);
  assert.equal(calls.search.length, 1);
  assert.equal(calls.search[0]!.channelId, CHANNEL);
  assert.deepEqual(calls.search[0]!.queries, ["火鍋"]);
  assert.deepEqual(calls.search[0]!.options, { excludeIds, windowSize: 2, maxSnippets: 3 });
  assert.deepEqual(calls.members, [[`guild:${GUILD}`, MING, ["小美"]]]);
  assert.deepEqual(calls.diaries, [[CHANNEL, 2]]);
  assert.deepEqual(calls.persona, [GUILD]);
  assert.equal(calls.liveness.length, 1);
  assert.equal(calls.liveness[0]!.channelId, CHANNEL);
  assert.deepEqual(calls.liveness[0]!.opts, {
    allowReact: true,
    allowFollowup: true,
    allowMood: true,
    recentDiaries: ctx.recentDiaries,
  });

  assert.equal(ctx.extraSystemPrompt, "【人設段落】\n\n【互動段落】\n\n【活動段落】");
  assert.deepEqual(ctx.ragPlan, { queries: ["火鍋"], members: ["小美"] });
  assert.equal(ctx.personalFacts.length, 1);
  assert.equal(ctx.archiveSnippets.length, 1);
  assert.equal(ctx.memberMemories.length, 1);
  assert.equal(ctx.recentDiaries.length, 1);

  assert.equal(ctx.replyOptions.historyOverride, history);
  assert.equal(ctx.replyOptions.extraSystemPrompt, ctx.extraSystemPrompt);
  assert.match(ctx.replyOptions.formatMemory!(500) ?? "", /明哥/);
  const rag = ctx.replyOptions.formatArchive!(500) ?? "";
  assert.match(rag, /火鍋舊事/);
  assert.match(rag, /美美/);
});

test("buildTextReplyContext：非記憶頻道不查頻道歷史與小日記，但仍規劃 RAG 並帶成員公開記憶", async () => {
  const { sources, calls } = fakeSources({ queries: ["火鍋"], members: ["小美"] });
  const ctx = await buildTextReplyContext(sources, {
    guildId: GUILD,
    channelId: CHANNEL,
    authorId: MING,
    speaker: "小明",
    baseText: "小美最近怎樣",
    isMemoryChannel: false,
    historyOverride: [],
  });
  assert.equal(calls.plan.length, 1);
  assert.equal(calls.search.length, 0);
  assert.equal(calls.diaries.length, 0);
  assert.equal(calls.members.length, 1);
  assert.deepEqual(ctx.archiveSnippets, []);
  assert.deepEqual(ctx.recentDiaries, []);
  assert.deepEqual((calls.liveness[0]!.opts as { recentDiaries: unknown[] }).recentDiaries, []);
  assert.equal(ctx.extraSystemPrompt, "【人設段落】\n\n【互動段落】");
  assert.ok(ctx.replyOptions.formatArchive, "有成員公開記憶時仍提供 RAG 區塊");
});

test("buildTextReplyContext：條件分支（無來源不規劃、空規劃不檢索、未取得歷史、關閉小日記、無伺服器）", async () => {
  // 沒有記憶來源且非記憶頻道：完全不呼叫 planRag。
  const noSource = fakeSources({ queries: ["x1"], members: ["y"] }, { memoryStore: null });
  const ctxNoSource = await buildTextReplyContext(noSource.sources, {
    guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "嗨嗨", isMemoryChannel: false,
  });
  assert.equal(noSource.calls.plan.length, 0);
  assert.equal(ctxNoSource.ragPlan, null);
  assert.equal(ctxNoSource.replyOptions.formatMemory, undefined);
  assert.equal(ctxNoSource.replyOptions.formatArchive, undefined);
  // 未取得近期歷史：不覆寫引擎短期歷史。
  assert.equal("historyOverride" in ctxNoSource.replyOptions, false);

  // 沒有記憶來源但為記憶頻道：仍規劃並檢索頻道歷史；歷史未取得時以空陣列代入規劃。
  const archiveOnly = fakeSources({ queries: ["火鍋"], members: ["小美"] }, { memoryStore: null });
  await buildTextReplyContext(archiveOnly.sources, {
    guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "火鍋呢", isMemoryChannel: true,
  });
  assert.deepEqual(archiveOnly.calls.plan, [["小明", "火鍋呢", 0]]);
  assert.equal(archiveOnly.calls.search.length, 1);
  assert.deepEqual(archiveOnly.calls.search[0]!.options, { windowSize: 2, maxSnippets: 3 });
  assert.equal(archiveOnly.calls.members.length, 0);

  // 規劃結果為空：不檢索、不查成員。
  const emptyPlan = fakeSources({ queries: [], members: [] });
  const ctxEmpty = await buildTextReplyContext(emptyPlan.sources, {
    guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "早安", isMemoryChannel: true, historyOverride: [],
  });
  assert.equal(emptyPlan.calls.search.length, 0);
  assert.equal(emptyPlan.calls.members.length, 0);
  assert.equal(ctxEmpty.replyOptions.formatArchive, undefined);
  assert.ok(ctxEmpty.replyOptions.formatMemory);

  // 關閉小日記與互動選項。
  const diaryOff = fakeSources(
    { queries: [], members: [] },
    { liveness: { ...LIVENESS, diaryEnabled: false, reactionsEnabled: false, followupEnabled: false, moodEnabled: false } },
  );
  await buildTextReplyContext(diaryOff.sources, {
    guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "早安", isMemoryChannel: true,
  });
  assert.equal(diaryOff.calls.diaries.length, 0);
  assert.deepEqual(diaryOff.calls.liveness[0]!.opts, {
    allowReact: false, allowFollowup: false, allowMood: false, recentDiaries: [],
  });

  // 沒有伺服器：不讀個人記憶、成員記憶與人設；沒有任何段落時 extraSystemPrompt 為 undefined。
  const noGuild = fakeSources({ queries: [], members: ["小美"] }, { livenessTracker: null });
  const ctxNoGuild = await buildTextReplyContext(noGuild.sources, {
    guildId: null, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "小美呢", isMemoryChannel: false,
  });
  assert.equal(noGuild.calls.list.length, 0);
  assert.equal(noGuild.calls.members.length, 0);
  assert.equal(noGuild.calls.persona.length, 0);
  assert.equal(ctxNoGuild.extraSystemPrompt, undefined);
  assert.equal("extraSystemPrompt" in ctxNoGuild.replyOptions, false);
});

test("buildTextReplyContext：資料來源讀取失敗時降級並沿用既有 [discord] 警告文案", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => void warnings.push(String(args[0])));
  const boom = (): never => {
    throw new Error("boom");
  };
  const { sources } = fakeSources(
    { queries: ["火鍋"], members: ["小美"] },
    {
      memoryStore: { list: boom, findPublicByMemberNames: boom },
      archiveStore: { searchWithContext: boom },
    },
  );
  const ctx = await buildTextReplyContext(sources, {
    guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "火鍋", isMemoryChannel: true,
  });
  assert.deepEqual(ctx.personalFacts, []);
  assert.deepEqual(ctx.archiveSnippets, []);
  assert.deepEqual(ctx.memberMemories, []);
  assert.deepEqual(warnings, [
    "[discord] 讀取個人記憶失敗：",
    "[discord] 檢索頻道歷史失敗：",
    "[discord] 讀取提及成員公開記憶失敗：",
  ]);
});

test("buildTextReplyContext：正式 store 可直接作為資料來源，discord.ts 仍匯出同一個 guildMemoryScope", async () => {
  assert.equal(discordGuildMemoryScope, guildMemoryScope);
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "prod.sqlite");
    seedDatabase(dbPath);
    const db = openDatabase(dbPath);
    try {
      const ctx = await buildTextReplyContext(
        {
          memoryStore: new MemoryStore(db, 0, () => T0),
          archiveStore: new ChannelArchiveStore(db),
          diaryStore: new ChannelDiaryStore(db),
          guildPersonaStore: new GuildPersonaStore(db),
          livenessTracker: new LivenessTracker({ now: () => T0 }),
          liveness: LIVENESS,
          planRag: async () => ({ queries: ["火鍋"], members: ["小美"] }),
        },
        {
          guildId: GUILD, channelId: CHANNEL, authorId: MING, speaker: "小明", baseText: "火鍋", isMemoryChannel: true,
          historyOverride: [], excludeIds: new Set(["1005", "1006"]),
        },
      );
      assert.deepEqual(ctx.personalFacts.map((f) => f.key), ["暱稱", "短期", "喜歡的食物"]);
      assert.equal(ctx.archiveSnippets.length, 1);
      assert.deepEqual(ctx.archiveSnippets[0]!.messages.map((m) => m.messageId), ["1001", "1002", "1003"]);
      assert.deepEqual(ctx.memberMemories.map((m) => m.speaker), ["小美"]);
      assert.ok(!JSON.stringify(ctx.memberMemories).includes("不可外流"));
      assert.match(ctx.extraSystemPrompt ?? "", /本伺服器專屬風格補充[\s\S]*目前狀態與互動節奏[\s\S]*今天大家在吵火鍋/);
    } finally {
      db.close();
    }
  });
});

// ───────────────────────── 唯讀資料來源 ─────────────────────────

test("唯讀資料來源：查詢結果與正式 store 一致，且唯讀連線無法寫入", async () => {
  await withTempDir((dir) => {
    const dbPath = path.join(dir, "ro.sqlite");
    seedDatabase(dbPath);

    const scope = guildMemoryScope(GUILD);
    const writer = openDatabase(dbPath);
    let expected;
    try {
      const memory = new MemoryStore(writer, 0, () => T0);
      const archive = new ChannelArchiveStore(writer);
      expected = {
        ming: memory.list(scope, MING),
        stranger: memory.list(scope, DEBUG_STRANGER_ID),
        members: memory.findPublicByMemberNames(scope, MING, ["小美"]),
        search: archive.searchWithContext(CHANNEL, ["火鍋"], { excludeIds: new Set(["1005"]), windowSize: 2, maxSnippets: 3 }),
        diaries: new ChannelDiaryStore(writer).listRecent(CHANNEL, 2),
        persona: new GuildPersonaStore(writer).getPromptSection(GUILD),
      };
    } finally {
      writer.close();
    }
    assert.equal(expected.ming.length, 3);
    assert.equal(expected.search.length, 1);

    const db = openReadOnlyDatabase(dbPath);
    try {
      const ro = createReadOnlySources(db, () => T0);
      assert.deepEqual(ro.memoryStore.list(scope, MING), expected.ming);
      assert.deepEqual(ro.memoryStore.list(scope, DEBUG_STRANGER_ID), expected.stranger);
      assert.deepEqual(ro.memoryStore.findPublicByMemberNames(scope, MING, ["小美"]), expected.members);
      assert.deepEqual(
        ro.archiveStore.searchWithContext(CHANNEL, ["火鍋"], { excludeIds: new Set(["1005"]), windowSize: 2, maxSnippets: 3 }),
        expected.search,
      );
      assert.deepEqual(ro.diaryStore.listRecent(CHANNEL, 2), expected.diaries);
      assert.equal(ro.guildPersonaStore.getPromptSection(GUILD), expected.persona);
      assert.equal(ro.guildPersonaStore.getPromptSection("no-such-guild"), undefined);

      assert.deepEqual(ro.listRecentMessages(CHANNEL, 3).map((m) => m.messageId), ["1004", "1005", "1006"]);
      assert.deepEqual(ro.listGuilds(), [{ guildId: GUILD, hasPersona: true, memberCount: 2, factCount: 5 }]);
      assert.deepEqual(ro.listGuildMembers(GUILD), [
        { id: MING, name: "小明", factCount: 3 },
        { id: MEI, name: "小美", factCount: 2 },
      ]);
      assert.deepEqual(ro.listChannels(), [
        { channelId: CHANNEL, messageCount: 6, lastMessageAt: T0 + 6000, hasDiary: true },
      ]);
      assert.equal(ro.listAuthors(CHANNEL).find((a) => a.id === "100000000000000003")?.name, "阿強");

      assert.throws(() => db.exec("DELETE FROM facts"), /readonly|read-only|query_only/i);
      assert.throws(
        () => db.prepare("INSERT INTO facts (scope, owner, key, value, expires_at) VALUES ('s','o','k','v',0)").run(),
        /readonly|read-only|query_only/i,
      );
      assert.throws(() => db.exec("CREATE TABLE should_fail (a)"), /readonly|read-only|query_only/i);
    } finally {
      db.close();
    }
  });
});

test("唯讀資料來源：過期記憶在查詢時被過濾，但不會從資料庫刪除", async () => {
  await withTempDir((dir) => {
    const dbPath = path.join(dir, "expire.sqlite");
    seedDatabase(dbPath);
    const before = sha256(dbPath);
    const scope = guildMemoryScope(GUILD);

    const db = openReadOnlyDatabase(dbPath);
    try {
      const later = createReadOnlySources(db, () => T0 + 2 * DAY);
      assert.deepEqual(later.memoryStore.list(scope, MING).map((f) => f.key), ["暱稱", "喜歡的食物"]);
      assert.equal(later.listGuildMembers(GUILD).find((m) => m.id === MING)?.factCount, 2);
      assert.equal(later.listGuilds()[0]?.factCount, 4);
      // 過期那一列仍在資料庫中。
      const row = db.prepare("SELECT COUNT(*) AS cnt FROM facts WHERE key = '短期'").get();
      assert.equal(Number(row?.cnt), 1);
    } finally {
      db.close();
    }
    assert.equal(sha256(dbPath), before);
    assertNoPendingWal(dbPath);
  });
});

test("唯讀資料來源：缺少資料表或舊版欄位時容錯回空，不建立任何資料表", async () => {
  await withTempDir((dir) => {
    const emptyPath = path.join(dir, "empty.sqlite");
    const seed = new DatabaseSync(emptyPath);
    seed.exec("CREATE TABLE unrelated (a TEXT)");
    seed.close();

    const emptyDb = openReadOnlyDatabase(emptyPath);
    try {
      const ro = createReadOnlySources(emptyDb);
      assert.deepEqual(ro.memoryStore.list("guild:1", "u"), []);
      assert.deepEqual(ro.memoryStore.findPublicByMemberNames("guild:1", "u", ["誰"]), []);
      assert.deepEqual(ro.archiveStore.searchWithContext("c", ["火鍋"]), []);
      assert.deepEqual(ro.diaryStore.listRecent("c", 2), []);
      assert.equal(ro.guildPersonaStore.getPromptSection("1"), undefined);
      assert.deepEqual(ro.listRecentMessages("c", 5), []);
      assert.deepEqual(ro.listGuilds(), []);
      assert.deepEqual(ro.listGuildMembers("1"), []);
      assert.deepEqual(ro.listAuthors(), []);
      assert.deepEqual(ro.listChannels(), []);
      const tables = emptyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      assert.deepEqual(tables.map((t) => String(t.name)), ["unrelated"]);
    } finally {
      emptyDb.close();
    }

    // 舊版 facts 表（尚未補上 source／owner_name／updated_at 欄位）。
    const legacyPath = path.join(dir, "legacy.sqlite");
    const legacy = new DatabaseSync(legacyPath);
    legacy.exec(`
      CREATE TABLE facts (scope TEXT NOT NULL, owner TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        expires_at INTEGER NOT NULL, PRIMARY KEY (scope, owner, key));
      INSERT INTO facts VALUES ('guild:1', 'u1', '暱稱', '老皮', 0);
      INSERT INTO facts VALUES ('guild:1', 'u1', '過期', '舊資料', 1);
    `);
    legacy.close();
    const legacyDb = openReadOnlyDatabase(legacyPath);
    try {
      const ro = createReadOnlySources(legacyDb, () => T0);
      assert.deepEqual(ro.memoryStore.list("guild:1", "u1"), [{ key: "暱稱", value: "老皮" }]);
      assert.deepEqual(ro.memoryStore.findPublicByMemberNames("guild:1", "other", ["老皮"]), []);
      assert.deepEqual(ro.listGuildMembers("1"), [{ id: "u1", name: "u1", factCount: 1 }]);
      const columns = legacyDb.prepare("PRAGMA table_info(facts)").all().map((c) => String(c.name));
      assert.deepEqual(columns, ["scope", "owner", "key", "value", "expires_at"]);
    } finally {
      legacyDb.close();
    }
  });
});

test("openReadOnlyDatabase：檔案不存在時給友善錯誤且不建立檔案", async () => {
  await withTempDir((dir) => {
    const missing = path.join(dir, "nested", "missing.sqlite");
    assert.throws(
      () => openReadOnlyDatabase(missing),
      (error: unknown) => error instanceof DebugDbError && /找不到資料庫檔/.test(error.message) && /worktree/.test(error.message),
    );
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(path.dirname(missing)), false);
    assert.throws(() => openReadOnlyDatabase(":memory:"), DebugDbError);
  });
});

// ───────────────────────── prompt 攔截 decorator ─────────────────────────

test("createRecordingCompleter：inner 沒有 completeWithTools 時不定義該方法，有則轉呼叫並記錄", async () => {
  const calls: RecordedLlmCall[] = [];
  const plain = createRecordingCompleter({ complete: async () => "嗨" }, "主模型", (c) => void calls.push(c));
  assert.equal("completeWithTools" in plain, false);
  assert.equal(plain.completeWithTools, undefined);
  const input: LlmMessage[] = [{ role: "user", content: "哈囉" }];
  assert.equal(await plain.complete(input), "嗨");
  input[0] = { role: "user", content: "事後修改不影響紀錄" };
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.label, "主模型");
  assert.equal(calls[0]!.kind, "complete");
  assert.deepEqual(calls[0]!.messages, [{ role: "user", content: "哈囉" }]);
  assert.equal(calls[0]!.response, "嗨");

  const seenTools: Array<readonly ToolDefinition[] | undefined> = [];
  const withTools = createRecordingCompleter(
    {
      complete: async () => "不該走這裡",
      completeWithTools: async (_messages, tools): Promise<LlmTurn> => {
        seenTools.push(tools);
        return { type: "text", content: "工具模式回覆" };
      },
    },
    "主模型",
    (c) => void calls.push(c),
  );
  assert.equal(typeof withTools.completeWithTools, "function");
  const definition = createCurrentTimeTool().definition;
  const turn = await withTools.completeWithTools!([{ role: "user", content: "幾點" }], [definition]);
  assert.deepEqual(turn, { type: "text", content: "工具模式回覆" });
  assert.deepEqual(seenTools, [[definition]]);
  assert.equal(calls[1]!.kind, "completeWithTools");
  assert.deepEqual(calls[1]!.toolNames, [definition.function.name]);

  const failing = createRecordingCompleter(
    { complete: async () => { throw new Error("模型掛了"); } },
    "RAG",
    (c) => void calls.push(c),
  );
  await assert.rejects(() => failing.complete([{ role: "user", content: "x" }]), /模型掛了/);
  assert.equal(calls[2]!.error, "模型掛了");
});

// ───────────────────────── Debug 工作階段與迴圈 ─────────────────────────

test("Debug 迴圈：/who /as /channel /debug /prompt /reset 全流程，跑完後資料庫主檔雜湊不變", async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "loop.sqlite");
    seedDatabase(dbPath);
    const before = sha256(dbPath);

    const llm = createFakeLlm(
      { queries: ["火鍋"], members: ["小美"] },
      "[react:🐟][mood:開心]哈囉，本魚記得[followup:等等再聊]",
    );
    const db = openReadOnlyDatabase(dbPath);
    const output: string[] = [];
    let session: DebugChatSession;
    try {
      session = new DebugChatSession(sessionOptions(createReadOnlySources(db, () => T0), llm));
      assert.equal(session.guildId, GUILD, "只有一個伺服器時自動選定");
      assert.equal(session.identity.kind, "stranger");

      await runDebugChatLoop(
        session,
        linesOf(
          "/help",
          "/who",
          "/as 小明",
          `/channel ${CHANNEL}`,
          "/who",
          "/debug",
          "/prompt",
          "還記得上次的火鍋嗎",
          "   ",
          "/as 陌生人 阿土",
          "/prompt",
          "/debug",
          "你們在聊什麼",
          "/reset",
          "/channel off",
          "/nope",
          "/exit",
          "不應被處理",
        ),
        { write: (text) => void output.push(text) },
      );
    } finally {
      db.close();
    }
    const text = output.join("");

    // 啟動訊息：在送出任何指令之前（/help 輸出之前）就提示常用指令。
    const helpStart = text.indexOf("可用指令（");
    assert.ok(helpStart > 0);
    const startup = text.slice(0, helpStart);
    assert.match(startup, /^大肥魚本機唯讀 Debug 模式：[^\n]*輸入 \/help 查看指令。\n/);
    assert.ok(
      startup.includes("常用：/who 列出成員與頻道、/as 成員名或ID 切換身分、/channel 頻道ID 帶入頻道歷史。\n"),
      "啟動訊息應包含常用指令提示",
    );
    assert.equal(text.split("常用：").length, 2, "常用指令提示只在啟動時出現一次");

    // /help 與 /who
    assert.match(text, /\/as 陌生人 \[顯示名稱\]/);
    assert.match(text, /切換 \/as 不會清除模擬歷史/);
    assert.match(text, new RegExp(`\\* ${GUILD}（有人設｜有記憶的成員 2 人｜記憶 5 筆）`));
    assert.match(text, new RegExp(`${MING}  小明  記憶 3 筆`));
    assert.match(text, new RegExp(`${CHANNEL}  6 則｜最後訊息 2026-11-01 12:00｜有小日記`));
    assert.match(text, /沒有個人記憶的發話者（2）/);
    assert.match(text, /100000000000000003  阿強  1 則/);
    assert.match(text, /大肥魚  1 則（大肥魚本人）/);

    // /as 與 /channel
    assert.match(text, new RegExp(`已切換為成員 小明（${MING}；記憶 3 筆）`));
    assert.match(text, new RegExp(`已選定頻道 ${CHANNEL}（視為記憶頻道），載入歸檔最後 4 則`));

    // 第一輪（小明、記憶頻道、/debug 與 /prompt 開啟）
    assert.equal(llm.plannerCalls.length, 2, "每輪都照真實行為多送一次 RAG 規劃請求");
    assert.equal(llm.mainCalls.length, 2);
    assert.match(text, /\[脈絡\] 小明（100000000000000001）｜個人記憶 3 筆｜RAG 查詢 火鍋 → 命中 1 段｜點名 小美 → 命中 1 人｜人設 有｜小日記 1 篇｜近期對話 4 則/);
    assert.match(text, /\[明細\] RAG 規劃結果：queries=\["火鍋"\] members=\["小美"\]/);
    assert.match(text, /暱稱＝明哥/);
    // 已在近期對話（歸檔種子 1003～1006）中的訊息會從檢索片段排除，只剩較早的兩則。
    assert.match(text, /\[明細\] 歷史片段 1（2 則）：\n    小明：上次聚餐的麻辣火鍋超讚\n    小美：下次換吃燒肉啦\n\[明細\] 成員/);
    assert.match(text, /\[明細\] 成員公開記憶 小美/);
    assert.match(text, /\[明細\] 伺服器人設段落：\n## 本伺服器專屬風格補充/);
    assert.match(text, /\[明細\] 互動節奏與情緒提示段落：\n## 目前狀態與互動節奏/);
    assert.match(text, /請求 1／2｜RAG 規劃（輔助模型）/);
    assert.match(text, /請求 2／2｜主模型/);
    assert.match(text, /大肥魚> 哈囉，本魚記得\n\[反應\] 🐟\n\[補話\] 等等再聊/);
    assert.ok(!/大肥魚> [^\n]*\[(react|mood|followup)/.test(text), "控制標籤不外露於回覆");
    assert.ok(!text.includes("不可外流"), "他人手動記憶不會被帶入");

    const first = llm.mainCalls[0]!;
    const firstSystem = textOf(first[0]);
    assert.match(firstSystem, /^你是大肥魚。/);
    assert.match(firstSystem, /在這個伺服器講話要更嘴砲一點[\s\S]*目前狀態與互動節奏/);
    assert.match(firstSystem, /今天大家在吵火鍋還是燒肉/);
    assert.equal(firstSystem.split("## 目前狀態與互動節奏").length, 2, "互動節奏段落只注入一次");
    assert.ok(first.some((m) => textOf(m).includes("明哥")), "帶入提問者個人記憶");
    assert.ok(first.some((m) => textOf(m).includes("上次聚餐的麻辣火鍋超讚")), "帶入歷史 RAG 片段");
    // 歸檔種子歷史：最後 4 則，bot 發言為 assistant；開頭的 assistant 由引擎既有規則略過。
    assert.deepEqual(
      first.slice(-4).map((m) => [m.role, textOf(m)]),
      [
        ["user", "阿強：我只潛水"],
        ["user", "小明：今天好冷"],
        ["user", "小美：真的"],
        ["user", "小明：還記得上次的火鍋嗎"],
      ],
    );
    // RAG 規劃請求帶入本次提問與近期歷史。
    assert.match(textOf(llm.plannerCalls[0]![1]), /提問者：小明\n最新提問：還記得上次的火鍋嗎/);

    // 第二輪（陌生人阿土，同頻道，歷史保留；/prompt、/debug 已關閉）
    assert.match(text, /已切換為陌生人「阿土」/);
    assert.match(text, /\[脈絡\] 阿土（陌生人）｜個人記憶 0 筆｜RAG 查詢 火鍋 → 命中 1 段｜點名 小美 → 命中 1 人｜人設 有｜小日記 1 篇｜近期對話 4 則/);
    assert.match(text, /\[補話｜冷卻中，真實環境不會送出\] 等等再聊/);
    const second = llm.mainCalls[1]!;
    assert.ok(!second.some((m) => textOf(m).includes("明哥")), "陌生人沒有個人記憶");
    assert.match(textOf(second[0]), /在這個伺服器講話要更嘴砲一點/);
    assert.match(textOf(second[0]), /目前心情：開心/, "心情只在本次模擬內延續");
    assert.deepEqual(
      second.slice(-3).map((m) => [m.role, textOf(m)]),
      [
        ["user", "小明：還記得上次的火鍋嗎"],
        ["assistant", "哈囉，本魚記得"],
        ["user", "阿土：你們在聊什麼"],
      ],
    );
    assert.equal(text.split("請求 1／2").length, 2, "/prompt 關閉後不再印出完整 prompt");

    // /reset、/channel off、未知指令
    assert.match(text, /已清除模擬短期對話與歸檔起始歷史/);
    assert.match(text, /已取消頻道/);
    assert.match(text, /未知指令 \/nope/);
    assert.deepEqual(session!.getHistory(), []);
    assert.equal(session!.channelId, null);

    // 嚴格唯讀：主檔內容完全不變（WAL 模式下唯讀連線可能產生 -shm／-wal 側檔，不列入比對）。
    assert.equal(sha256(dbPath), before);
    assertNoPendingWal(dbPath);
  });
});

test("Debug 工作階段：未選頻道等同非記憶頻道；/reset 捨棄歸檔種子；/as 多筆符合需改用 ID", async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "session.sqlite");
    seedDatabase(dbPath);
    // 再加一位同名成員，製造名稱衝突。
    const writer = openDatabase(dbPath);
    try {
      new MemoryStore(writer, 0, () => T0).set(guildMemoryScope(GUILD), "100000000000000009", "暱稱", "另一個", { ownerName: "小明" });
    } finally {
      writer.close();
    }
    const before = sha256(dbPath);

    const llm = createFakeLlm({ queries: ["火鍋"], members: ["小美"] }, "嗯嗯");
    const db = openReadOnlyDatabase(dbPath);
    try {
      const session = new DebugChatSession(sessionOptions(createReadOnlySources(db, () => T0), llm));

      const ambiguous = session.switchIdentity("小明");
      assert.match(ambiguous, /有 2 位成員符合「小明」，請改用 ID 指定/);
      assert.equal(session.identity.kind, "stranger");
      assert.match(session.switchIdentity("不存在的人"), /找不到成員/);
      assert.match(session.switchIdentity(MING), /已切換為成員 小明/);
      assert.match(session.switchIdentity("阿強"), /僅出現在頻道歷史，無個人記憶/);
      assert.equal(session.identity.id, "100000000000000003");
      assert.match(session.switchIdentity("陌生人"), /已切換為陌生人「路人」/);
      assert.deepEqual(session.identity, { id: DEBUG_STRANGER_ID, name: "路人", kind: "stranger" });
      session.switchIdentity(MING);

      assert.match(session.selectGuild(""), new RegExp(`\\* ${GUILD}`));
      assert.match(session.selectGuild("123"), /找不到伺服器 123/);
      assert.equal(session.guildId, GUILD);

      // 未選頻道：帶個人記憶、人設、成員公開記憶；不帶頻道歷史、小日記、歷史 RAG。
      const offChannel = await session.turn("小美最近怎樣");
      assert.equal(offChannel.ok, true);
      assert.equal(offChannel.channelId, null);
      assert.equal(offChannel.historyCount, 0);
      assert.equal(offChannel.context.personalFacts.length, 3);
      assert.equal(offChannel.context.memberMemories.length, 1);
      assert.deepEqual(offChannel.context.archiveSnippets, []);
      assert.deepEqual(offChannel.context.recentDiaries, []);
      assert.ok(offChannel.context.guildPersonaSection);
      assert.deepEqual(offChannel.llmCalls.map((c) => c.label), ["RAG 規劃（輔助模型）", "主模型"]);
      assert.ok(!textOf(llm.mainCalls[0]![0]).includes("近期深海日記"));
      assert.equal(session.getHistory().length, 2);

      // 選頻道：以歸檔最後 N 則取代歷史；/reset 後連種子一起捨棄，重新 /channel 可再載入。
      session.selectChannel(CHANNEL);
      assert.deepEqual(session.getHistory().map((m) => m.role), ["assistant", "user", "user", "user"]);
      session.reset();
      assert.deepEqual(session.getHistory(), []);
      const afterReset = await session.turn("重新開始");
      assert.equal(afterReset.historyCount, 0);
      assert.equal(afterReset.context.recentDiaries.length, 1);
      assert.equal(session.getHistory().length, 2);
      session.selectChannel(CHANNEL);
      assert.equal(session.getHistory().length, 4);

      // 歷史上限同 historyMaxMessages。
      await session.turn("第一句");
      await session.turn("第二句");
      assert.equal(session.getHistory().length, 4);
      assert.deepEqual(session.getHistory().at(-2), { role: "user", content: "小明：第二句" });

      // 沒有歸檔的頻道仍可選定（空歷史）。
      assert.match(session.selectChannel("42"), /歸檔中沒有這個頻道的訊息/);
      assert.equal(session.channelId, "42");
    } finally {
      db.close();
    }
    assert.equal(sha256(dbPath), before);
    assertNoPendingWal(dbPath);
  });
});

test("Debug 工作階段：功能開關關閉時不讀對應來源；模型失敗時回報錯誤且不寫入模擬歷史", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "flags.sqlite");
    seedDatabase(dbPath);
    const db = openReadOnlyDatabase(dbPath);
    try {
      const llm = createFakeLlm({ queries: ["火鍋"], members: ["小美"] }, "[react:🐟]好喔[followup:掰]");
      const session = new DebugChatSession(
        sessionOptions(createReadOnlySources(db, () => T0), llm, {
          memoryEnabled: false,
          archiveEnabled: false,
          liveness: { ...LIVENESS, diaryEnabled: false, reactionsEnabled: false, followupEnabled: false },
          botId: undefined,
        }),
      );
      session.switchIdentity(MING);
      assert.match(session.selectChannel(CHANNEL), /未提供大肥魚的 bot ID/);
      assert.ok(session.getHistory().every((m) => m.role === "user"), "沒有 bot ID 時全部視為 user");
      const result = await session.turn("火鍋");
      assert.equal(result.context.ragPlan, null, "沒有任何可檢索來源時不送 RAG 規劃請求");
      assert.equal(llm.plannerCalls.length, 0);
      assert.deepEqual(result.context.personalFacts, []);
      assert.deepEqual(result.context.recentDiaries, []);
      assert.equal(result.answer, "好喔");
      assert.equal(result.reaction, undefined);
      assert.equal(result.followup, undefined);
      assert.match(session.formatTurn(result), /RAG 未規劃/);

      const failing: ChatCompleter = { complete: async () => { throw new Error("連不上"); } };
      const broken = new DebugChatSession(
        sessionOptions(createReadOnlySources(db, () => T0), llm, { completer: failing, auxCompleter: failing }),
      );
      const failed = await broken.turn("哈囉哈囉");
      assert.equal(failed.ok, false);
      assert.equal(failed.errorDetail, "連不上");
      assert.deepEqual(failed.context.ragPlan, { queries: [], members: [] });
      assert.deepEqual(broken.getHistory(), []);
      assert.match(broken.formatTurn(failed), /^\[脈絡\][^\n]*\n\[錯誤\] .*（連不上）\n$/);
    } finally {
      db.close();
    }
  });
});

test("Debug 工作階段：啟用工具時經 decorator 走工具模式，/prompt 可看到工具往返", async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "tools.sqlite");
    seedDatabase(dbPath);
    const db = openReadOnlyDatabase(dbPath);
    try {
      let toolRounds = 0;
      const main: ChatCompleter = {
        complete: async () => "不該走純文字模式",
        completeWithTools: async (messages): Promise<LlmTurn> => {
          if (!messages.some((m) => m.role === "tool")) {
            toolRounds += 1;
            return { type: "tool_calls", content: null, toolCalls: [{ id: "call-1", name: "get_current_time", arguments: "{}" }] };
          }
          return { type: "text", content: "現在是測試時間" };
        },
      };
      const aux: ChatCompleter = { complete: async () => '{"queries":[],"members":[]}' };
      const tools = new ToolRegistry();
      const timeTool = createCurrentTimeTool(() => new Date(T0));
      tools.register({ ...timeTool, name: "get_current_time", definition: { ...timeTool.definition, function: { ...timeTool.definition.function, name: "get_current_time" } } });

      const llm = createFakeLlm({ queries: [], members: [] }, "");
      const session = new DebugChatSession(
        sessionOptions(createReadOnlySources(db, () => T0), llm, { completer: main, auxCompleter: aux, tools }),
      );
      session.showPrompt = true;
      const result = await session.turn("現在幾點");
      assert.equal(result.ok, true);
      assert.equal(result.answer, "現在是測試時間");
      assert.equal(toolRounds, 1);
      assert.deepEqual(result.toolCalls, ["get_current_time"]);
      assert.deepEqual(result.llmCalls.map((c) => [c.label, c.kind]), [
        ["RAG 規劃（輔助模型）", "complete"],
        ["主模型", "completeWithTools"],
        ["主模型", "completeWithTools"],
      ]);
      const printed = session.formatTurn(result);
      assert.match(printed, /附帶工具：get_current_time/);
      assert.match(printed, /\[模型要求工具呼叫\] get_current_time\(\{\}\)/);
      assert.match(printed, /\[assistant 工具呼叫\] get_current_time\(\{\}\)/);
      assert.match(printed, /\[tool 結果 call-1\]/);

      // 停用工具（--no-tools）時即使模型支援工具模式也只走純文字請求。
      let plainCalls = 0;
      const noTools = new DebugChatSession(
        sessionOptions(createReadOnlySources(db, () => T0), llm, {
          completer: { complete: async () => { plainCalls += 1; return "純文字"; }, completeWithTools: main.completeWithTools! },
          auxCompleter: aux,
          tools: null,
        }),
      );
      const plain = await noTools.turn("現在幾點");
      assert.equal(plain.answer, "純文字");
      assert.equal(plainCalls, 1);
      assert.equal(plain.llmCalls.at(-1)?.kind, "complete");
    } finally {
      db.close();
    }
  });
});

test("Debug 工作階段：歸檔起始歷史則數與 Discord 讀取近期訊息採同一個上限計算", async () => {
  assert.equal(resolveHistoryFetchLimit(undefined), 16);
  assert.equal(resolveHistoryFetchLimit(0), 1);
  assert.equal(resolveHistoryFetchLimit(4), 4);
  assert.equal(resolveHistoryFetchLimit(100), 100);
  assert.equal(resolveHistoryFetchLimit(500), 100);

  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "limit.sqlite");
    seedDatabase(dbPath);
    // 再補 120 則，讓歸檔則數超過 Discord 單次讀取上限 100。
    const writer = openDatabase(dbPath);
    try {
      new ChannelArchiveStore(writer).upsertMany(
        Array.from({ length: 120 }, (_, i) => ({
          channelId: CHANNEL,
          messageId: String(2000 + i),
          createdAt: T0 + 10_000 + i * 1000,
          authorId: MING,
          speaker: "小明",
          content: `補充訊息 ${i}`,
        })),
      );
    } finally {
      writer.close();
    }
    const db = openReadOnlyDatabase(dbPath);
    try {
      const requested: number[] = [];
      const base = createReadOnlySources(db, () => T0);
      const sources = {
        ...base,
        listRecentMessages: (channelId: string, limit: number) => {
          requested.push(limit);
          return base.listRecentMessages(channelId, limit);
        },
      };
      const llm = createFakeLlm({ queries: [], members: [] }, "好");

      const small = new DebugChatSession(sessionOptions(sources, llm, { historyMaxMessages: 2 }));
      small.selectChannel(CHANNEL);
      assert.equal(small.getHistory().length, 2);

      // 設定值超過 100 時比照 Discord 讀取上限截在 100 則，模擬輪加入後也維持同一上限。
      const large = new DebugChatSession(sessionOptions(sources, llm, { historyMaxMessages: 500 }));
      assert.match(large.selectChannel(CHANNEL), /載入歸檔最後 100 則/);
      assert.equal(large.getHistory().length, 100);
      assert.equal(large.getHistory().at(-1)?.content, "小明：補充訊息 119");
      await large.turn("再一句");
      assert.equal(large.getHistory().length, 100);
      assert.deepEqual(requested, [2, 100]);
    } finally {
      db.close();
    }
  });
});

test("Debug 工作階段：多伺服器時需先 /guild 選定，切換後成員清單、/as 與人設都跟著換", async () => {
  const OTHER_GUILD = "900000000000000002";
  const HUA = "100000000000000007";
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "guilds.sqlite");
    seedDatabase(dbPath);
    const writer = openDatabase(dbPath);
    try {
      const memory = new MemoryStore(writer, 0, () => T0);
      memory.set(guildMemoryScope(OTHER_GUILD), HUA, "暱稱", "花花", { ownerName: "阿花" });
      // 同一個人在另一個伺服器有不同的個人記憶。
      memory.set(guildMemoryScope(OTHER_GUILD), MING, "職業", "二號伺服器的管理員", { ownerName: "小明" });
      new GuildPersonaStore(writer, () => T0).set(OTHER_GUILD, "這個伺服器要走溫柔路線", "admin");
    } finally {
      writer.close();
    }
    const before = sha256(dbPath);

    const llm = createFakeLlm({ queries: [], members: [] }, "收到");
    const db = openReadOnlyDatabase(dbPath);
    try {
      const session = new DebugChatSession(sessionOptions(createReadOnlySources(db, () => T0), llm));
      assert.equal(session.guildId, null, "多個伺服器時不自動選定");
      assert.match(session.describeWho(), /有多個伺服器，請先用 \/guild 伺服器ID 選定/);
      const listing = session.selectGuild("");
      assert.match(listing, new RegExp(`  ${GUILD}（有人設｜記憶 5 筆）`));
      assert.match(listing, new RegExp(`  ${OTHER_GUILD}（有人設｜記憶 2 筆）`));

      // 未選伺服器：不帶個人記憶與人設。
      session.switchIdentity(MING);
      const noGuild = await session.turn("哈囉哈囉");
      assert.deepEqual(noGuild.context.personalFacts, []);
      assert.equal(noGuild.context.guildPersonaSection, undefined);

      // 切到第二個伺服器。
      assert.match(session.selectGuild(OTHER_GUILD), new RegExp(`已切換到伺服器 ${OTHER_GUILD}`));
      assert.equal(session.guildId, OTHER_GUILD);
      const whoOther = session.describeWho();
      assert.match(whoOther, new RegExp(`\\* ${OTHER_GUILD}（有人設｜有記憶的成員 2 人｜記憶 2 筆）`));
      assert.match(whoOther, new RegExp(`伺服器 ${OTHER_GUILD} 有記憶的成員（2）`));
      assert.match(whoOther, new RegExp(`${HUA}  阿花  記憶 1 筆`));
      assert.match(whoOther, new RegExp(`${MING}  小明  記憶 1 筆`));
      assert.ok(!whoOther.includes(`${MEI}  小美  記憶`), "另一個伺服器的成員不列入");

      assert.match(session.switchIdentity("阿花"), new RegExp(`已切換為成員 阿花（${HUA}；記憶 1 筆）`));
      const asHua = await session.turn("我是誰");
      assert.deepEqual(asHua.context.personalFacts, [{ key: "暱稱", value: "花花" }]);
      assert.match(asHua.context.guildPersonaSection ?? "", /這個伺服器要走溫柔路線/);
      assert.match(textOf(llm.mainCalls.at(-1)![0]), /這個伺服器要走溫柔路線/);
      assert.ok(!textOf(llm.mainCalls.at(-1)![0]).includes("嘴砲"));

      session.switchIdentity(MING);
      const mingOther = await session.turn("我在這裡做什麼");
      assert.deepEqual(mingOther.context.personalFacts, [{ key: "職業", value: "二號伺服器的管理員" }]);

      // 切回第一個伺服器：身分保留，但記憶、成員與人設改以新伺服器查詢。
      assert.match(session.selectGuild(GUILD), /身分維持 小明/);
      const whoFirst = session.describeWho();
      assert.match(whoFirst, new RegExp(`伺服器 ${GUILD} 有記憶的成員（2）`));
      assert.match(whoFirst, new RegExp(`${MEI}  小美  記憶 2 筆`));
      assert.ok(!whoFirst.includes("阿花"));
      const mingFirst = await session.turn("那這裡呢");
      assert.deepEqual(mingFirst.context.personalFacts.map((f) => f.key), ["暱稱", "短期", "喜歡的食物"]);
      assert.match(mingFirst.context.guildPersonaSection ?? "", /講話要更嘴砲一點/);
      assert.match(session.switchIdentity("阿花"), /找不到成員/, "阿花只存在於另一個伺服器的記憶中");
    } finally {
      db.close();
    }
    assert.equal(sha256(dbPath), before);
    assertNoPendingWal(dbPath);
  });
});
