import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { ChatEngine, type Replier } from "../src/chat.js";
import { runChatLoop } from "../src/cli.js";
import {
  ConfigError,
  PROJECT_ROOT,
  loadAppConfig,
  loadDiscordConfig,
  loadPersona,
  parseChannelIds,
  resolvePersonaPath,
} from "../src/config.js";
import { shouldRespond, stripBotMention, type TriggerContext } from "../src/discord.js";

const ALLOWED_CHANNEL = "111111111111111111";
const OTHER_CHANNEL = "333333333333333333";
const GUILD = "222222222222222222";
const allowed = new Set([ALLOWED_CHANNEL]);

function ctx(overrides: Partial<TriggerContext> = {}): TriggerContext {
  return {
    authorIsBot: false,
    isWebhook: false,
    isSystem: false,
    guildId: GUILD,
    channelId: ALLOWED_CHANNEL,
    mentionsBot: true,
    isReplyToBot: async () => false,
    ...overrides,
  };
}

test("shouldRespond：白名單頻道中的標記會觸發", async () => {
  assert.equal(await shouldRespond(ctx(), allowed), true);
});

test("shouldRespond：回覆機器人訊息會觸發", async () => {
  const result = await shouldRespond(
    ctx({ mentionsBot: false, isReplyToBot: async () => true }),
    allowed,
  );
  assert.equal(result, true);
});

test("shouldRespond：沒有標記也沒有回覆則忽略", async () => {
  assert.equal(await shouldRespond(ctx({ mentionsBot: false }), allowed), false);
});

test("shouldRespond：忽略機器人、Webhook、系統訊息", async () => {
  assert.equal(await shouldRespond(ctx({ authorIsBot: true }), allowed), false);
  assert.equal(await shouldRespond(ctx({ isWebhook: true }), allowed), false);
  assert.equal(await shouldRespond(ctx({ isSystem: true }), allowed), false);
});

test("shouldRespond：忽略私訊與非白名單頻道，且不多打 API", async () => {
  assert.equal(await shouldRespond(ctx({ guildId: null }), allowed), false);

  let fetched = 0;
  const result = await shouldRespond(
    ctx({
      channelId: OTHER_CHANNEL,
      mentionsBot: false,
      isReplyToBot: async () => {
        fetched += 1;
        return true;
      },
    }),
    allowed,
  );
  assert.equal(result, false);
  assert.equal(fetched, 0);
});

test("shouldRespond：空白名單一律不回應；取得被回覆訊息失敗視為不觸發", async () => {
  assert.equal(await shouldRespond(ctx(), new Set()), false);
  const failing = await shouldRespond(
    ctx({
      mentionsBot: false,
      isReplyToBot: async () => {
        throw new Error("Unknown Message");
      },
    }),
    allowed,
  );
  assert.equal(failing, false);
});

test("stripBotMention 移除兩種標記格式", () => {
  assert.equal(stripBotMention("<@123> 你好", "123"), "你好");
  assert.equal(stripBotMention("<@!123>你好 <@456>", "123"), "你好 <@456>");
  assert.equal(stripBotMention("<@123>", "123"), "");
});

test("parseChannelIds 驗證格式並去重", () => {
  const ids = parseChannelIds(`${ALLOWED_CHANNEL}, ${OTHER_CHANNEL}\n${ALLOWED_CHANNEL}`);
  assert.deepEqual([...ids], [ALLOWED_CHANNEL, OTHER_CHANNEL]);
  assert.equal(parseChannelIds(undefined).size, 0);
  assert.throws(() => parseChannelIds("abc"), ConfigError);
  assert.throws(() => parseChannelIds("123"), ConfigError);
});

test("loadDiscordConfig 必須明確提供 ALLOWED_CHANNELS 與 Token，且錯誤不洩漏 Token", () => {
  const fakeToken = "not-a-real-token-for-tests";
  assert.throws(() => loadDiscordConfig({ DISCORD_TOKEN: fakeToken }), /ALLOWED_CHANNELS/);
  assert.throws(() => loadDiscordConfig({ ALLOWED_CHANNELS: ALLOWED_CHANNEL }), /DISCORD_TOKEN/);
  try {
    loadDiscordConfig({ DISCORD_TOKEN: fakeToken, ALLOWED_CHANNELS: "bad" });
    assert.fail("應該拋出錯誤");
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.ok(!error.message.includes(fakeToken));
  }
  const ok = loadDiscordConfig({ DISCORD_TOKEN: fakeToken, ALLOWED_CHANNELS: ALLOWED_CHANNEL });
  assert.equal(ok.token, fakeToken);
  assert.ok(ok.allowedChannels.has(ALLOWED_CHANNEL));
});

const LLM_ENV = { LLM_API_URL: "https://llm.example.test/v1/chat/completions", LLM_MODEL: "test-model" };

test("loadAppConfig 預設值與驗證", () => {
  const config = loadAppConfig(LLM_ENV);
  assert.equal(config.llm.apiUrl, LLM_ENV.LLM_API_URL);
  assert.equal(config.llm.model, "test-model");
  assert.equal(config.llm.apiKey, undefined);
  assert.equal(config.llm.contextTokens, 4096);
  assert.equal(config.llm.maxOutputTokens, 512);
  assert.ok(config.personaPath.endsWith("dafeiyu.md"));

  assert.throws(() => loadAppConfig({ ...LLM_ENV, LLM_TIMEOUT_MS: "abc" }), /LLM_TIMEOUT_MS/);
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
  const mod = await import("../src/discord.js");
  assert.equal(typeof mod.startDiscordBot, "function");
  await assert.rejects(
    mod.startDiscordBot({
      token: "",
      allowedChannels: allowed,
      replier: { reply: async () => "", resetChannel: () => undefined },
    }),
  );
  await assert.rejects(
    mod.startDiscordBot({
      token: "placeholder",
      allowedChannels: new Set(),
      replier: { reply: async () => "", resetChannel: () => undefined },
    }),
  );
});
