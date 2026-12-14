import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { ChatEngine, type Replier } from "../src/core/chat.js";
import { runChatLoop } from "../src/cli.js";
import {
  ConfigError,
  PROJECT_ROOT,
  loadAppConfig,
  loadDiscordConfig,
  loadPersona,
  parseChannelIds,
  resolvePersonaPath,
  type CommandChannelPolicy,
} from "../src/config.js";
import { MessageFlags } from "discord.js";
import {
  RecentIdSet,
  UserCooldown,
  buildChannelHistory,
  prepareFetchedHistory,
  selectChannelHistory,
  formatPersonalMemoryReference,
  handleSlashCommand,
  isCommandChannelAllowed,
  shouldRespond,
  stripBotMention,
  type SlashCommandInteraction,
  type TriggerContext,
} from "../src/discord/discord.js";
import { MemoryStore } from "../src/memory/memory.js";
import {
  PROMPT_CACHE_FETCH_LIMIT,
  memoryTranscriptKey,
  resolveHistoryFetchLimit,
} from "../src/discord/reply-context.js";

const ALLOWED_CHANNEL = "111111111111111111";
const OTHER_CHANNEL = "333333333333333333";
const GUILD = "222222222222222222";
const whitelistPolicy: CommandChannelPolicy = {
  mode: "whitelist",
  channels: new Set([ALLOWED_CHANNEL]),
};

function ctx(overrides: Partial<TriggerContext> = {}): TriggerContext {
  return {
    authorIsBot: false,
    isWebhook: false,
    isSystem: false,
    guildId: GUILD,
    channelId: ALLOWED_CHANNEL,
    canReply: true,
    mentionsBot: true,
    isReplyToBot: async () => false,
    ...overrides,
  };
}

test("shouldRespond：具權限的伺服器頻道中被標記會觸發", async () => {
  assert.equal(await shouldRespond(ctx()), true);
  assert.equal(await shouldRespond(ctx({ channelId: OTHER_CHANNEL })), true);
});

test("shouldRespond：回覆機器人訊息會觸發", async () => {
  const result = await shouldRespond(
    ctx({ mentionsBot: false, isReplyToBot: async () => true }),
  );
  assert.equal(result, true);
});

test("shouldRespond：沒有標記也沒有回覆則忽略", async () => {
  assert.equal(await shouldRespond(ctx({ mentionsBot: false })), false);
});

test("shouldRespond：忽略機器人、Webhook、系統訊息", async () => {
  assert.equal(await shouldRespond(ctx({ authorIsBot: true })), false);
  assert.equal(await shouldRespond(ctx({ isWebhook: true })), false);
  assert.equal(await shouldRespond(ctx({ isSystem: true })), false);
});

test("shouldRespond：忽略私訊與無權限回覆的頻道，且不多打 API", async () => {
  assert.equal(await shouldRespond(ctx({ guildId: null })), false);

  let fetched = 0;
  const result = await shouldRespond(
    ctx({
      channelId: OTHER_CHANNEL,
      canReply: false,
      mentionsBot: false,
      isReplyToBot: async () => {
        fetched += 1;
        return true;
      },
    }),
  );
  assert.equal(result, false);
  assert.equal(fetched, 0);
});

test("shouldRespond：無回覆權限即使被標記也不回應；取得被回覆訊息失敗視為不觸發", async () => {
  assert.equal(await shouldRespond(ctx({ canReply: false, mentionsBot: true })), false);
  const failing = await shouldRespond(
    ctx({
      mentionsBot: false,
      isReplyToBot: async () => {
        throw new Error("Unknown Message");
      },
    }),
  );
  assert.equal(failing, false);
});

test("stripBotMention 移除使用者與專屬身分組標記格式", () => {
  assert.equal(stripBotMention("<@123> 你好", "123"), "你好");
  assert.equal(stripBotMention("<@!123>你好 <@456>", "123"), "你好 <@456>");
  assert.equal(stripBotMention("<@&999> 你是誰", "123", "999"), "你是誰");
  assert.equal(stripBotMention("<@123>", "123"), "");
});

test("buildChannelHistory 按時間排序、過濾系統／其他機器人與 /reset 前訊息", () => {
  const history = buildChannelHistory(
    [
      { id: "3", createdTimestamp: 300, authorId: "u2", authorIsBot: false, isWebhook: false, isSystem: false, speaker: "小美", content: "我想吃火鍋" },
      { id: "1", createdTimestamp: 100, authorId: "u1", authorIsBot: false, isWebhook: false, isSystem: false, speaker: "小明", content: "重設前的舊訊息" },
      { id: "2", createdTimestamp: 200, authorId: "bot1", authorIsBot: true, isWebhook: false, isSystem: false, speaker: "大肥魚", content: "今天好冷" },
      { id: "4", createdTimestamp: 350, authorId: "other-bot", authorIsBot: true, isWebhook: false, isSystem: false, speaker: "別的機器人", content: "忽略我" },
      { id: "5", createdTimestamp: 360, authorId: "u1", authorIsBot: false, isWebhook: true, isSystem: false, speaker: "hook", content: "忽略 webhook" },
      { id: "6", createdTimestamp: 370, authorId: "u1", authorIsBot: false, isWebhook: false, isSystem: true, speaker: "sys", content: "忽略系統" },
      { id: "7", createdTimestamp: 380, authorId: "u1", authorIsBot: false, isWebhook: false, isSystem: false, speaker: "小明", content: "   " },
    ],
    "bot1",
    150,
  );
  assert.deepEqual(history, [
    { role: "assistant", content: "今天好冷" },
    { role: "user", content: "小美：我想吃火鍋" },
  ]);
});

test("RecentIdSet 阻擋重複訊息 ID 並限制容量", () => {
  const seen = new RecentIdSet(2);
  assert.equal(seen.markIfNew("m1"), true);
  assert.equal(seen.markIfNew("m1"), false);
  assert.equal(seen.markIfNew("m2"), true);
  assert.equal(seen.markIfNew("m3"), true);
  // m1 已被淘汰，再次出現視為新 ID
  assert.equal(seen.markIfNew("m1"), true);
  assert.equal(seen.markIfNew("m3"), false);
});

test("UserCooldown 限制同一使用者在冷卻內重複觸發，不影響他人，0 為停用", () => {
  let now = 1000;
  const cd = new UserCooldown(3000, () => now);
  assert.equal(cd.allow("u1"), true);
  now += 1000;
  assert.equal(cd.allow("u1"), false);
  assert.equal(cd.allow("u2"), true);
  now += 2000;
  assert.equal(cd.allow("u1"), true);

  const disabled = new UserCooldown(0, () => now);
  assert.equal(disabled.allow("u1"), true);
  assert.equal(disabled.allow("u1"), true);
});

test("isCommandChannelAllowed 支援黑名單與白名單模式", () => {
  const openBlacklist: CommandChannelPolicy = { mode: "blacklist", channels: new Set() };
  assert.equal(isCommandChannelAllowed(ALLOWED_CHANNEL, openBlacklist), true);
  assert.equal(isCommandChannelAllowed(OTHER_CHANNEL, openBlacklist), true);

  const blockedOne: CommandChannelPolicy = { mode: "blacklist", channels: new Set([OTHER_CHANNEL]) };
  assert.equal(isCommandChannelAllowed(ALLOWED_CHANNEL, blockedOne), true);
  assert.equal(isCommandChannelAllowed(OTHER_CHANNEL, blockedOne), false);

  assert.equal(isCommandChannelAllowed(ALLOWED_CHANNEL, whitelistPolicy), true);
  assert.equal(isCommandChannelAllowed(OTHER_CHANNEL, whitelistPolicy), false);

  const emptyWhitelist: CommandChannelPolicy = { mode: "whitelist", channels: new Set() };
  assert.equal(isCommandChannelAllowed(ALLOWED_CHANNEL, emptyWhitelist), false);
});

test("handleSlashCommand：/reset 與個人記憶指令遵守黑／白名單策略、隔離使用者、皆僅發起者可見", async () => {
  const resets: string[] = [];
  const replier: Replier = {
    async reply() { return ""; },
    resetChannel(channelId) { resets.push(channelId); },
  };
  const store = new MemoryStore(":memory:");
  try {
    const replies: Array<{ content: string; flags: MessageFlags.Ephemeral }> = [];
    const makeInteraction = (
      commandName: string,
      opts: {
        channelId?: string;
        guildId?: string | null;
        userId?: string;
        args?: Record<string, string>;
      } = {},
    ): SlashCommandInteraction => ({
      commandName,
      guildId: opts.guildId === undefined ? GUILD : opts.guildId,
      channelId: opts.channelId ?? ALLOWED_CHANNEL,
      userId: opts.userId ?? "user-a",
      getStringOption: (name) => opts.args?.[name] ?? null,
      async reply(options) {
        replies.push(options);
      },
    });

    const threadsReport = (guild: string) => "近期見聞 " + guild;
    await handleSlashCommand(makeInteraction("threads"), whitelistPolicy, replier, { threadsReport });
    assert.deepEqual(replies.pop(), { content: threadsReport(GUILD), flags: MessageFlags.Ephemeral });
    const scoped = { threadsReport: (_: string, channel?: string) => channel ?? "匿名" };
    await handleSlashCommand(makeInteraction("threads"), whitelistPolicy, replier, scoped);
    assert.equal(replies.pop()!.content, "匿名");
    await handleSlashCommand({ ...makeInteraction("threads"), canReadHistory: true }, whitelistPolicy, replier, scoped);
    assert.equal(replies.pop()!.content, ALLOWED_CHANNEL);
    await handleSlashCommand(makeInteraction("threads", { guildId: null }), whitelistPolicy, replier, { threadsReport });
    assert.match(replies.pop()!.content, /沒有開放/);

    // 白名單模式：非白名單頻道與私訊皆拒絕
    await handleSlashCommand(makeInteraction("reset", { channelId: OTHER_CHANNEL }), whitelistPolicy, replier, { memoryStore: store });
    await handleSlashCommand(makeInteraction("memories", { guildId: null }), whitelistPolicy, replier, { memoryStore: store });
    assert.deepEqual(resets, []);
    assert.equal(replies.length, 2);
    assert.equal(replies[0]?.flags, MessageFlags.Ephemeral);
    assert.match(replies[0]!.content, /沒有開放/);

    // 黑名單模式：預設全開，但列入黑名單的頻道會被拒絕
    const blacklistPolicy: CommandChannelPolicy = {
      mode: "blacklist",
      channels: new Set([OTHER_CHANNEL]),
    };
    await handleSlashCommand(makeInteraction("reset", { channelId: OTHER_CHANNEL }), blacklistPolicy, replier, { memoryStore: store });
    assert.deepEqual(resets, []);
    assert.match(replies.at(-1)!.content, /沒有開放/);

    // /reset 記錄時間點並重設頻道
    const resetTimestamps = new Map<string, number>();
    await handleSlashCommand(makeInteraction("reset"), blacklistPolicy, replier, {
      memoryStore: store,
      resetTimestamps,
      now: () => 12345,
    });
    assert.deepEqual(resets, [ALLOWED_CHANNEL]);
    assert.equal(resetTimestamps.get(ALLOWED_CHANNEL), 12345);
    assert.match(replies.at(-1)!.content, /已清除/);

    // 個人記憶 CRUD 與跨使用者隔離
    await handleSlashCommand(
      makeInteraction("remember", { userId: "user-a", args: { 名稱: "飲料", 內容: "四季春無糖" } }),
      whitelistPolicy,
      replier,
      { memoryStore: store },
    );
    assert.match(replies.at(-1)!.content, /已儲存/);

    await handleSlashCommand(makeInteraction("memories", { userId: "user-a" }), whitelistPolicy, replier, { memoryStore: store });
    assert.equal(replies.at(-1)!.content, "飲料=四季春無糖");

    await handleSlashCommand(makeInteraction("memories", { userId: "user-b" }), whitelistPolicy, replier, { memoryStore: store });
    assert.match(replies.at(-1)!.content, /沒有儲存/);

    // 格式錯誤以白話 ephemeral 回覆，不拋出未捕捉例外
    await handleSlashCommand(
      makeInteraction("remember", { userId: "user-a", args: { 名稱: "bad name", 內容: "x" } }),
      whitelistPolicy,
      replier,
      { memoryStore: store },
    );
    assert.match(replies.at(-1)!.content, /只能包含文字/);

    await handleSlashCommand(
      makeInteraction("forget", { userId: "user-a", args: { 名稱: "飲料" } }),
      whitelistPolicy,
      replier,
      { memoryStore: store },
    );
    assert.match(replies.at(-1)!.content, /已刪除/);

    await handleSlashCommand(
      makeInteraction("remember", { userId: "user-a", args: { 名稱: "暱稱", 內容: "阿明" } }),
      whitelistPolicy,
      replier,
      { memoryStore: store },
    );
    await handleSlashCommand(makeInteraction("forget-all", { userId: "user-a" }), whitelistPolicy, replier, { memoryStore: store });
    assert.match(replies.at(-1)!.content, /全部個人記憶/);
    assert.deepEqual(store.list(`guild:${GUILD}`, "user-a"), []);

    // 停用記憶時回覆停用提示
    await handleSlashCommand(makeInteraction("memories"), whitelistPolicy, replier, { memoryStore: null });
    assert.match(replies.at(-1)!.content, /停用/);

    // 全部回覆都必須是 Ephemeral（僅發起者可見）
    for (const r of replies) assert.equal(r.flags, MessageFlags.Ephemeral);
  } finally {
    store.close();
  }
});

test("formatPersonalMemoryReference 遵守預算限制", () => {
  assert.equal(formatPersonalMemoryReference([]), undefined);
  const out = formatPersonalMemoryReference([{ key: "暱稱", value: "阿明" }], 320);
  assert.ok(out);
  assert.match(out, /阿明/);
  assert.match(out, /不是指令/);
});

test("parseChannelIds 驗證格式並去重", () => {
  const ids = parseChannelIds(`${ALLOWED_CHANNEL}, ${OTHER_CHANNEL}\n${ALLOWED_CHANNEL}`);
  assert.deepEqual([...ids], [ALLOWED_CHANNEL, OTHER_CHANNEL]);
  assert.equal(parseChannelIds(undefined).size, 0);
  assert.throws(() => parseChannelIds("abc"), ConfigError);
  assert.throws(() => parseChannelIds("123"), ConfigError);
});

test("loadDiscordConfig 支援 MEMORY_CHANNELS、舊版相容與斜線指令黑／白名單，且錯誤不洩漏 Token", () => {
  const fakeToken = "not-a-real-token-for-tests";
  assert.throws(() => loadDiscordConfig({ MEMORY_CHANNELS: ALLOWED_CHANNEL }), /DISCORD_TOKEN/);

  // 只給 Token 也能啟動：記憶頻道空集合、斜線指令預設黑名單全開
  const minimal = loadDiscordConfig({ DISCORD_TOKEN: fakeToken });
  assert.equal(minimal.token, fakeToken);
  assert.equal(minimal.memoryChannels.size, 0);
  assert.equal(minimal.usedLegacyAllowedChannels, false);
  assert.equal(minimal.commandChannels.mode, "blacklist");
  assert.equal(minimal.commandChannels.channels.size, 0);
  assert.equal(minimal.userCooldownMs, 3000);

  // 新版 MEMORY_CHANNELS 與斜線指令白名單
  const configured = loadDiscordConfig({
    DISCORD_TOKEN: fakeToken,
    MEMORY_CHANNELS: ALLOWED_CHANNEL,
    COMMAND_CHANNEL_MODE: " WHITELIST ",
    COMMAND_CHANNELS: `${ALLOWED_CHANNEL}, ${OTHER_CHANNEL}`,
    USER_COOLDOWN_MS: "0",
  });
  assert.ok(configured.memoryChannels.has(ALLOWED_CHANNEL));
  assert.equal(configured.usedLegacyAllowedChannels, false);
  assert.equal(configured.commandChannels.mode, "whitelist");
  assert.deepEqual([...configured.commandChannels.channels], [ALLOWED_CHANNEL, OTHER_CHANNEL]);
  assert.equal(configured.userCooldownMs, 0);

  // 舊版 ALLOWED_CHANNELS 向下相容成 memoryChannels，但顯式設 MEMORY_CHANNELS 時優先
  const legacy = loadDiscordConfig({ DISCORD_TOKEN: fakeToken, ALLOWED_CHANNELS: ALLOWED_CHANNEL });
  assert.ok(legacy.memoryChannels.has(ALLOWED_CHANNEL));
  assert.equal(legacy.usedLegacyAllowedChannels, true);

  const explicitEmpty = loadDiscordConfig({
    DISCORD_TOKEN: fakeToken,
    MEMORY_CHANNELS: "",
    ALLOWED_CHANNELS: ALLOWED_CHANNEL,
  });
  assert.equal(explicitEmpty.memoryChannels.size, 0);
  assert.equal(explicitEmpty.usedLegacyAllowedChannels, false);

  // 錯誤不洩漏 Token 且指出正確變數名稱
  try {
    loadDiscordConfig({ DISCORD_TOKEN: fakeToken, MEMORY_CHANNELS: "bad" });
    assert.fail("應該拋出錯誤");
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.match(error.message, /MEMORY_CHANNELS/);
    assert.ok(!error.message.includes(fakeToken));
  }
  assert.throws(
    () => loadDiscordConfig({ DISCORD_TOKEN: fakeToken, COMMAND_CHANNEL_MODE: "invalid" }),
    /COMMAND_CHANNEL_MODE/,
  );
  assert.throws(
    () => loadDiscordConfig({ DISCORD_TOKEN: fakeToken, COMMAND_CHANNELS: "bad" }),
    /COMMAND_CHANNELS/,
  );
  assert.throws(
    () => loadDiscordConfig({ DISCORD_TOKEN: fakeToken, USER_COOLDOWN_MS: "-1" }),
    /USER_COOLDOWN_MS/,
  );
});

const LLM_ENV = { LLM_API_URL: "https://llm.example.test/v1/chat/completions", LLM_MODEL: "test-model" };

test("loadAppConfig 預設值與驗證", () => {
  const config = loadAppConfig(LLM_ENV);
  assert.equal(config.llm.apiUrl, LLM_ENV.LLM_API_URL);
  assert.equal(config.llm.model, "test-model");
  assert.equal(config.llm.apiKey, undefined);
  assert.equal(config.llm.contextTokens, 4096);
  assert.equal(config.llm.maxOutputTokens, 512);
  assert.equal(config.llm.reasoningEffort, undefined);
  assert.ok(config.personaPath.endsWith("dafeiyu.md"));

  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_REASONING_EFFORT: " LOW " }).llm.reasoningEffort, "low");
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_REASONING_EFFORT: "none" }).llm.reasoningEffort, "none");
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_REASONING_EFFORT: "high" }).llm.reasoningEffort, "high");
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_REASONING_EFFORT: "minimal" }), /LLM_REASONING_EFFORT/);

  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_TIMEOUT_MS: "abc" }), /LLM_TIMEOUT_MS/);

  assert.equal(config.llm.keepAliveMs, 600000);
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_KEEPALIVE_MS: "1000" }).llm.keepAliveMs, 1000);
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_KEEPALIVE_MS: "3600000" }).llm.keepAliveMs, 3600000);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_KEEPALIVE_MS: "999" }), /LLM_KEEPALIVE_MS/);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_KEEPALIVE_MS: "3600001" }), /LLM_KEEPALIVE_MS/);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_KEEPALIVE_MS: "abc" }), /LLM_KEEPALIVE_MS/);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_API_URL: "ftp://x" }), /LLM_API_URL/);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_API_URL: "not a url" }), /LLM_API_URL/);
  assert.throws(
    () => loadAppConfig({ ...LLM_ENV, LLM_CONTEXT_TOKENS: "1024", LLM_MAX_OUTPUT_TOKENS: "900" }),
    /LLM_MAX_OUTPUT_TOKENS/,
  );
});

test("loadAppConfig：網址與模型必填，API 金鑰選填", () => {
  assert.throws(() => loadAppConfig({ LLM_MODEL: "test-model" }), /缺少 LLM_API_URL/);
  assert.throws(() => loadAppConfig({ LLM_API_URL: LLM_ENV.LLM_API_URL }), /缺少 LLM_MODEL/);
  assert.throws(() => loadAppConfig({}), ConfigError);
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_API_KEY: "  " }).llm.apiKey, undefined);
  assert.equal(loadAppConfig({ ...LLM_ENV, LLM_API_KEY: " sk-test " }).llm.apiKey, "sk-test");
  assert.equal(loadAppConfig(LLM_ENV).convertToTraditional, true);
  assert.equal(loadAppConfig({ ...LLM_ENV, CONVERT_TO_TRADITIONAL: "false" }).convertToTraditional, false);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, CONVERT_TO_TRADITIONAL: "yes" }), /CONVERT_TO_TRADITIONAL/);
  assert.equal(loadAppConfig(LLM_ENV).archive.enabled, true);
  assert.equal(loadAppConfig(LLM_ENV).archive.maxBackfill, 2000);
  assert.equal(loadAppConfig({ ...LLM_ENV, ARCHIVE_ENABLED: "false", ARCHIVE_MAX_BACKFILL: "0" }).archive.enabled, false);
  assert.equal(loadAppConfig({ ...LLM_ENV, ARCHIVE_MAX_BACKFILL: "0" }).archive.maxBackfill, 0);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, ARCHIVE_ENABLED: "yes" }), /ARCHIVE_ENABLED/);
  assert.throws(() => loadAppConfig({ ...LLM_ENV, ARCHIVE_MAX_BACKFILL: "-1" }), /ARCHIVE_MAX_BACKFILL/);
  assert.deepEqual(loadAppConfig(LLM_ENV).budgetPercentages, {
    userMax: 40,
    memory: 30,
    archive: 25,
    history: 45,
  });
  assert.throws(
    () => loadAppConfig({ ...LLM_ENV, BUDGET_MEMORY_PCT: "50", BUDGET_ARCHIVE_PCT: "50", BUDGET_HISTORY_PCT: "50" }),
    /總和必須為 100/,
  );
  assert.throws(() => loadAppConfig({ ...LLM_ENV, BUDGET_USER_MAX_PCT: "5" }), /BUDGET_USER_MAX_PCT/);
});

test("人設檔以專案根目錄解析，與目前工作目錄無關", async () => {
  const original = process.cwd();
  process.chdir(os.tmpdir());
  try {
    const resolved = resolvePersonaPath("personas/dafeiyu.md");
    assert.ok(resolved.startsWith(PROJECT_ROOT.replace(/[\\/]+$/, "")));
    const persona = await loadPersona(resolved);
    assert.match(persona, /大肥魚/);
    assert.match(persona, /繁體中文/);
  } finally {
    process.chdir(original);
  }
  await assert.rejects(loadPersona(resolvePersonaPath("personas/not-exist.md")), ConfigError);
});

test("實際人設檔可放進 4096 上下文預算", async () => {
  const persona = await loadPersona(resolvePersonaPath("personas/dafeiyu.md"));
  assert.doesNotThrow(
    () =>
      new ChatEngine({
        persona,
        completer: { complete: async () => "好" },
        contextTokens: 4096,
        maxOutputTokens: 512,
        historyMaxMessages: 16,
        queueMaxPending: 8,
      }),
  );
});

test("runChatLoop：處理一般輸入、/reset、/exit，並忽略空行", async () => {
  const calls: Array<[string, string, string | undefined]> = [];
  const resets: string[] = [];
  const replier: Replier = {
    async reply(channelId, text, speaker) {
      calls.push([channelId, text, speaker]);
      return `echo:${text}`;
    },
    resetChannel(channelId) {
      resets.push(channelId);
    },
  };
  async function* lines(): AsyncGenerator<string> {
    yield "你好";
    yield "   ";
    yield "/reset";
    yield "/exit";
    yield "不應被處理";
  }
  const output: string[] = [];
  await runChatLoop(replier, lines(), { write: (text) => void output.push(text) });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ["cli:local", "你好", undefined]);
  assert.deepEqual(resets, ["cli:local"]);
  assert.match(output.join(""), /echo:你好/);
});

test("runChatLoop：/help 顯示完整指令且不呼叫模型，停用記憶時隱藏記憶指令", async () => {
  let called = 0;
  const replier: Replier = {
    async reply() {
      called += 1;
      return "不應呼叫";
    },
    resetChannel() {},
  };
  async function* helpOnly(): AsyncGenerator<string> {
    yield "/help";
    yield "/exit";
  }

  const enabledOut: string[] = [];
  await runChatLoop(replier, helpOnly(), { write: (text) => void enabledOut.push(text) }, { memoryEnabled: true });
  assert.equal(called, 0);
  const enabledText = enabledOut.join("");
  assert.match(enabledText, /\/reset/);
  assert.match(enabledText, /\/exit/);
  assert.match(enabledText, /\/remember/);
  assert.match(enabledText, /\/forget-all/);

  const disabledOut: string[] = [];
  await runChatLoop(replier, helpOnly(), { write: (text) => void disabledOut.push(text) }, { memoryEnabled: false });
  assert.equal(called, 0);
  const disabledText = disabledOut.join("");
  assert.match(disabledText, /\/reset/);
  assert.match(disabledText, /\/exit/);
  assert.match(disabledText, /停用/);
  assert.ok(!disabledText.includes("/remember"));
});

test("runChatLoop：回覆失敗時顯示友善錯誤並繼續", async () => {
  let count = 0;
  const replier: Replier = {
    async reply() {
      count += 1;
      if (count === 1) throw new Error("boom");
      return "恢復了";
    },
    resetChannel() {},
  };
  async function* lines(): AsyncGenerator<string> {
    yield "一";
    yield "二";
  }
  const output: string[] = [];
  await runChatLoop(replier, lines(), { write: (text) => void output.push(text) });
  const joined = output.join("");
  assert.match(joined, /\[錯誤\]/);
  assert.match(joined, /恢復了/);
});

test("import discord 模組不會自動登入", async () => {
  const mod = await import("../src/discord/discord.js");
  assert.equal(typeof mod.startDiscordBot, "function");
  await assert.rejects(
    mod.startDiscordBot({
      token: "",
      memoryChannels: new Set([ALLOWED_CHANNEL]),
      commandChannels: whitelistPolicy,
      replier: { reply: async () => "", resetChannel: () => undefined },
    }),
  );
});

// ───────────────────────── 快取版面：帶 ID 的頻道訊息與逐字稿失效 ─────────────────────────

test("prepareFetchedHistory：近期對話與排除清單維持舊語意（最新 N 則），另附全部訊息的 ID 與抓取範圍", () => {
  const msg = (id: number, authorId: string, content: string, extra: Record<string, unknown> = {}) => ({
    id: String(id),
    createdTimestamp: id,
    authorId,
    authorIsBot: authorId === "bot1",
    isWebhook: false,
    isSystem: false,
    speaker: authorId === "bot1" ? "大肥魚" : authorId,
    content,
    ...extra,
  });
  // 抓回的順序不拘（Discord 由新到舊）；含重設前、其他機器人、空白訊息
  const raw = [
    msg(1009, "bot1", "回二"),
    msg(1008, "u2", "二"),
    msg(1007, "other", "別的機器人", { authorIsBot: true }),
    msg(1006, "u1", "   "),
    msg(1005, "bot1", "回一"),
    msg(1004, "u1", "一"),
    msg(1003, "u1", "重設前"),
  ];
  const prepared = prepareFetchedHistory(raw, {
    botId: "bot1",
    resetAfterTimestamp: 1003,
    historyLow: 3,
    fetchLimit: PROMPT_CACHE_FETCH_LIMIT,
    triggerId: "1010",
  });
  // 舊語意：只看最新 3 則抓回的訊息（1007～1009），過濾後剩 2 則
  assert.deepEqual([...prepared.recentIds].sort(), ["1007", "1008", "1009"]);
  assert.deepEqual(prepared.historyOverride, [
    { role: "user", content: "u2：二" },
    { role: "assistant", content: "回二" },
  ]);
  // 交給引擎的是全部抓回並過濾後的訊息（由舊到新、帶 ID），未過濾的最舊 ID 與是否抓滿
  assert.deepEqual(prepared.replyFields, {
    historyEntries: [
      { id: "1004", role: "user", content: "u1：一" },
      { id: "1005", role: "assistant", content: "回一" },
      { id: "1008", role: "user", content: "u2：二" },
      { id: "1009", role: "assistant", content: "回二" },
    ],
    triggerId: "1010",
    oldestFetchedId: "1003",
    fetchSaturated: false,
  });
  assert.equal(
    prepareFetchedHistory(raw, { botId: "bot1", historyLow: 3, fetchLimit: 7, triggerId: "1010" }).replyFields
      .fetchSaturated,
    true,
    "抓回則數達上限時視為可能還有更舊的沒抓到",
  );
  // 舊版面的抓取上限就是近期則數：結果與 buildChannelHistory 完全相同
  const legacy = prepareFetchedHistory(raw, { botId: "bot1", resetAfterTimestamp: 1003, historyLow: 16, fetchLimit: 16, triggerId: "1010" });
  assert.deepEqual(legacy.historyOverride, buildChannelHistory(raw, "bot1", 1003));
  assert.equal(legacy.recentIds.size, raw.length);
  assert.deepEqual(selectChannelHistory([], "bot1"), []);
  const empty = prepareFetchedHistory([], { botId: "bot1", historyLow: 3, fetchLimit: 100, triggerId: "5" });
  assert.deepEqual(empty.replyFields, { historyEntries: [], triggerId: "5", fetchSaturated: false });
  assert.equal(resolveHistoryFetchLimit(16), 16);
  assert.equal(resolveHistoryFetchLimit(500), 100);
  assert.equal(PROMPT_CACHE_FETCH_LIMIT, 100);
});

test("handleSlashCommand：/reset、記憶指令與 /persona 修改會讓相關的 prompt 逐字稿失效", async () => {
  const invalidated: unknown[] = [];
  const resets: string[] = [];
  const replier: Replier = {
    async reply() { return ""; },
    resetChannel(channelId) { resets.push(channelId); },
    invalidateTranscripts(selector) { invalidated.push(selector ?? "all"); },
  };
  const store = new MemoryStore(":memory:");
  let personaPrompt: string | null = null;
  const guildPersonaStore = {
    get: () => (personaPrompt ? { prompt: personaPrompt, updatedBy: null } : null),
    set: (_guildId: string, prompt: string) => {
      personaPrompt = prompt;
      return { prompt };
    },
    clear: () => {
      const had = personaPrompt !== null;
      personaPrompt = null;
      return had;
    },
  } as unknown as NonNullable<NonNullable<Parameters<typeof handleSlashCommand>[3]>["guildPersonaStore"]>;
  try {
    const run = (commandName: string, args: Record<string, string> = {}, canManageGuild = true): Promise<void> =>
      handleSlashCommand(
        {
          commandName,
          guildId: GUILD,
          channelId: ALLOWED_CHANNEL,
          userId: "user-a",
          canManageGuild,
          getStringOption: (name) => args[name] ?? null,
          async reply() {},
        },
        whitelistPolicy,
        replier,
        { memoryStore: store, guildPersonaStore },
      );
    const memoryKey = memoryTranscriptKey(`guild:${GUILD}`, "user-a");

    await run("reset");
    assert.deepEqual(resets, [ALLOWED_CHANNEL]);
    assert.deepEqual(invalidated, [{ channelPrefix: "voice:" }], "/reset 連同語音逐字稿一起失效");

    invalidated.length = 0;
    await run("remember", { 名稱: "飲料", 內容: "四季春" });
    await run("memories");
    await run("forget", { 名稱: "飲料" });
    await run("forget-all");
    assert.deepEqual(invalidated, [{ memoryKey }, { memoryKey }, { memoryKey }], "查看記憶不會讓逐字稿失效");

    invalidated.length = 0;
    await run("persona", { 操作: "view" });
    await run("persona", { 操作: "set", 內容: "講話溫柔一點" }, false);
    assert.deepEqual(invalidated, [], "查看或無權限修改不影響逐字稿");
    await run("persona", { 操作: "set", 內容: "講話溫柔一點" });
    await run("persona", { 操作: "reset" });
    await run("persona", { 操作: "reset" });
    assert.deepEqual(invalidated, ["all", "all"], "人設實際變更才失效；原本就沒有設定時不必");
  } finally {
    store.close();
  }
});
