import assert from "node:assert/strict";
import test from "node:test";
import {
  ChatEngine,
  TRANSCRIPT_BUDGET_RATIO,
  TRANSCRIPT_IDLE_TTL_MS,
  TOOL_BUDGET_EXHAUSTED_NOTICE,
  TURN_CONTEXT_HEADER,
  type ChatEngineOptions,
  type PromptLayoutInfo,
  type ReplyContext,
} from "../src/core/chat.js";
import {
  LlmError,
  type ChatCompleter,
  type LlmMessage,
  type LlmTokenUsage,
  type LlmTurn,
  type ToolDefinition,
} from "../src/core/llm.js";
import { estimateMessageTokens } from "../src/core/text.js";
import { prepareFetchedHistory, type HistoryMessageInput } from "../src/discord/discord.js";
import { PROMPT_CACHE_FETCH_LIMIT } from "../src/discord/reply-context.js";
import { ToolRegistry, createCurrentTimeTool } from "../src/tools/tools.js";

// 「逐字稿追加」的核心性質：端點只在「上一輪送出的整份 prompt 仍是新 prompt 的開頭」時重用快取，
// 所以每個延續輪都必須是上一輪實際送出內容的逐字延伸，緊接著上一輪的回覆。
// 這裡以假模型記錄每次送出的 messages（呼叫當下複製），並用 prepareFetchedHistory 模擬 Discord 層的抓取。

const BOT_ID = "bot";
const CH = "text-1";
const PERSONA = "你是大肥魚";

type Handler = (messages: readonly LlmMessage[], n: number) => string | Promise<string>;

/** 錄製用的假模型：在呼叫當下 structuredClone(messages)，引擎事後修改陣列也看得出來。 */
function recorder(handler: Handler = (_m, n) => `第${n}次回覆`): { calls: LlmMessage[][]; completer: ChatCompleter } {
  const calls: LlmMessage[][] = [];
  return {
    calls,
    completer: {
      async complete(messages) {
        calls.push(structuredClone(messages) as LlmMessage[]);
        return handler(messages, calls.length);
      },
    },
  };
}

function makeEngine(
  completer: ChatCompleter,
  overrides: Partial<ChatEngineOptions> = {},
): { engine: ChatEngine; layouts: PromptLayoutInfo[] } {
  const layouts: PromptLayoutInfo[] = [];
  const engine = new ChatEngine({
    persona: PERSONA,
    completer,
    contextTokens: 8000,
    maxOutputTokens: 500,
    historyMaxMessages: 6,
    queueMaxPending: 50,
    onPromptLayout: (info) => void layouts.push(info),
    ...overrides,
  });
  return { engine, layouts };
}

/** 模擬一個 Discord 文字頻道：訊息 ID 遞增，抓取與過濾走正式的 prepareFetchedHistory。 */
class FakeChannel {
  messages: HistoryMessageInput[] = [];
  private nextId = 1000;

  post(speaker: string, content: string): string {
    const id = String(this.nextId++);
    const isBot = speaker === BOT_ID;
    this.messages.push({
      id,
      createdTimestamp: Number(id),
      authorId: isBot ? BOT_ID : `user-${speaker}`,
      authorIsBot: isBot,
      isWebhook: false,
      isSystem: false,
      speaker: isBot ? "大肥魚" : speaker,
      content,
    });
    return id;
  }

  remove(id: string): void {
    this.messages = this.messages.filter((message) => message.id !== id);
  }

  /** 比照 handleMessage：抓「觸發訊息之前」最新 limit 則。 */
  fetchBefore(triggerId: string, limit = PROMPT_CACHE_FETCH_LIMIT, resetAfterTimestamp = 0): ReplyContext {
    const older = this.messages.filter((message) => Number(message.id) < Number(triggerId)).slice(-limit);
    return prepareFetchedHistory([...older].reverse(), {
      botId: BOT_ID,
      resetAfterTimestamp,
      historyLow: 6,
      fetchLimit: limit,
      triggerId,
    }).replyFields;
  }

  /** 頻道裡到某則訊息之前、模型應該看得到的文字（成員訊息帶「名字：」）。 */
  visibleBefore(triggerId: string): string[] {
    return this.messages
      .filter((message) => Number(message.id) < Number(triggerId))
      .map((message) => (message.authorIsBot ? message.content : `${message.speaker}：${message.content}`));
  }
}

interface Turn {
  speaker: string;
  text: string;
  triggerId: string;
  context: ReplyContext;
}

/** 成員發言並抓取頻道訊息（此時還沒排進引擎佇列）。 */
function prepare(channel: FakeChannel, speaker: string, text: string, extra: ReplyContext = {}): Turn {
  const triggerId = channel.post(speaker, text);
  return { speaker, text, triggerId, context: { ...channel.fetchBefore(triggerId), ...extra } };
}

/** 把回覆送到頻道並登記為 bot 自己的訊息（可分段）。 */
function deliver(engine: ChatEngine, channel: FakeChannel, turn: Turn, chunks: readonly string[]): void {
  for (const chunk of chunks) {
    engine.noteOwnMessages(CH, [channel.post(BOT_ID, chunk)], turn.triggerId);
  }
}

async function ask(
  engine: ChatEngine,
  channel: FakeChannel,
  speaker: string,
  text: string,
  extra: ReplyContext = {},
): Promise<string> {
  const turn = prepare(channel, speaker, text, extra);
  const answer = await engine.reply(CH, turn.text, turn.speaker, turn.context);
  deliver(engine, channel, turn, [answer]);
  return answer;
}

const textOf = (message: LlmMessage | undefined): string =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");

/** 核心斷言：第 n 次送出的內容以第 n-1 次為開頭，下一則就是上一輪的回覆。 */
function assertExtends(calls: readonly LlmMessage[][], n: number, previousReply: string): void {
  const prev = calls[n - 1]!;
  assert.deepStrictEqual(calls[n]!.slice(0, prev.length), prev, `第 ${n + 1} 次請求必須以上一次送出的 prompt 為開頭`);
  assert.deepStrictEqual(calls[n]![prev.length], { role: "assistant", content: previousReply });
}

const countOf = (call: readonly LlmMessage[], content: string): number =>
  call.filter((message) => message.content === content).length;

const modes = (layouts: readonly PromptLayoutInfo[]): string[] => layouts.map((info) => info.mode);

test("逐字稿追加：三人交錯發言，延續輪是上一輪的逐字延伸；佇列順序顛倒時重建，訊息不重複也不遺漏", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  channel.post("小明", "嗨");

  // 依序：A 單獨一輪；B、C 幾乎同時發言（都在 bot 回覆前抓好頻道訊息），照順序排進佇列
  const replyA = await ask(engine, channel, "小明", "A1");
  const turnB = prepare(channel, "小美", "B1");
  const turnC = prepare(channel, "阿華", "C1");
  const [replyB, replyC] = await Promise.all([
    engine.reply(CH, turnB.text, turnB.speaker, turnB.context),
    engine.reply(CH, turnC.text, turnC.speaker, turnC.context),
  ]);
  deliver(engine, channel, turnB, [replyB]);
  deliver(engine, channel, turnC, [replyC]);
  assert.deepEqual(modes(layouts), ["rebuild", "append", "append"]);
  assertExtends(calls, 1, replyA);
  assertExtends(calls, 2, replyB);
  assert.deepEqual(calls[2]!.map(textOf), [
    PERSONA,
    "小明：嗨",
    "小明：A1",
    replyA,
    "小美：B1",
    replyB,
    "阿華：C1",
  ]);

  // 顛倒：D、E、F 依序發言，但排進佇列的順序是 F、D、E
  const turnD = prepare(channel, "小明", "D1");
  const turnE = prepare(channel, "小美", "E1");
  const turnF = prepare(channel, "阿華", "F1");
  const pendingF = engine.reply(CH, turnF.text, turnF.speaker, turnF.context);
  const pendingD = engine.reply(CH, turnD.text, turnD.speaker, turnD.context);
  const pendingE = engine.reply(CH, turnE.text, turnE.speaker, turnE.context);
  const [replyF, replyD, replyE] = await Promise.all([pendingF, pendingD, pendingE]);
  deliver(engine, channel, turnF, [replyF]);
  deliver(engine, channel, turnD, [replyD]);
  deliver(engine, channel, turnE, [replyE]);
  // F 先跑：延續，把還沒回的 D1、E1 當成旁人插話接在後面
  assertExtends(calls, 3, replyC);
  assert.deepEqual(calls[3]!.slice(calls[2]!.length + 1).map(textOf), ["小明：D1", "小美：E1", "阿華：F1"]);
  // D 的觸發訊息比逐字稿已納入的還早：整批重建；E 再接著 D 延續
  assert.deepEqual(layouts.slice(3).map((info) => [info.mode, info.reason]), [
    ["append", undefined],
    ["rebuild", "觸發訊息早於已納入的訊息"],
    ["append", undefined],
  ]);
  assert.equal(textOf(calls[4]!.at(-1)), "小明：D1");
  assert.ok(!calls[4]!.some((message) => ["小美：E1", "阿華：F1", replyF].includes(textOf(message))));
  assertExtends(calls, 5, replyD);

  // 下一輪：F1 與它的回覆（當時的逐字稿已被重建，不算已納入）以頻道訊息補回；D、E 的回覆不重複
  const replyG = await ask(engine, channel, "小明", "G1");
  assert.equal(layouts.at(-1)!.mode, "append");
  assertExtends(calls, 6, replyE);
  assert.deepEqual(calls[6]!.slice(calls[5]!.length + 1).map(textOf), ["阿華：F1", replyF, "小明：G1"]);
  for (const once of ["小明：D1", "小美：E1", "阿華：F1", "小明：G1", replyD, replyE, replyF]) {
    assert.equal(countOf(calls[6]!, once), 1, once);
  }
  assert.ok(replyG.length > 0);
});

test("頻道歷史同帳號一分鐘內合併，引用、同名不同帳號、其他機器人和逾時都分段", () => {
  const channel = new FakeChannel();
  const add = (text: string, time: number, extra: Partial<HistoryMessageInput> = {}) => {
    channel.post("甲", text);
    Object.assign(channel.messages.at(-1)!, { createdTimestamp: time }, extra);
  };
  add("第一句", 1);
  add("第二句", 60001);
  add("第三句", 60002);
  add("隔了一分多", 120003);
  add("回覆 A", 120003, { replyToId: "A" });
  add("回覆 B", 120004, { replyToId: "B" });
  add("同名", 120005, { authorId: "other" });
  add("略過", 120006, { authorIsBot: true, authorId: "bot2" });
  add("分開", 120007, { authorId: "other" });
  add("大肥魚一", 120008, { authorId: BOT_ID, authorIsBot: true });
  add("大肥魚二", 120009, { authorId: BOT_ID, authorIsBot: true });
  add("大肥魚三", 180010, { authorId: BOT_ID, authorIsBot: true });
  const result = prepareFetchedHistory(channel.messages, {
    botId: BOT_ID, historyLow: 20, fetchLimit: 20, triggerId: "9999",
  });
  assert.deepEqual(result.historyOverride.map(m => m.content), [
    "甲：第一句\n第二句", "甲：第三句", "甲：隔了一分多", "甲：回覆 A", "甲：回覆 B",
    "甲：同名", "甲：分開", "大肥魚一\n大肥魚二", "大肥魚三",
  ]);
  assert.equal(result.replyFields.historyEntries?.length, 11);
  assert.equal(result.recentIds.size, 12);
});

test("逐字稿追加只合併相鄰的補話與同一人的連續發言，保留原有前綴", async () => {
  const { calls, completer } = recorder(() => "先回答");
  const { engine } = makeEngine(completer);
  const channel = new FakeChannel();
  await ask(engine, channel, "小明", "問題");
  channel.post(BOT_ID, "補一句");
  channel.post("小美", "一");
  channel.post("小美", "二");
  channel.post("小美", "另外回覆");
  channel.messages.at(-1)!.replyToId = "1000";
  await ask(engine, channel, "甲", "繼續");
  assert.deepEqual(calls[1]!.slice(0, calls[0]!.length), calls[0]);
  assert.deepEqual(calls[1]!.slice(calls[0]!.length).map(textOf),
    ["先回答\n補一句", "小美：一\n二", "小美：另外回覆", "甲：繼續"]);
});

test("逐字稿追加：分段送出的回覆不會再以頻道訊息重複出現，沒登記的補話仍會接上", async () => {
  const { calls, completer } = recorder((_m, n) => (n === 1 ? "第一段\n第二段" : "好"));
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();

  const first = prepare(channel, "小明", "講個故事");
  const reply = await engine.reply(CH, first.text, first.speaker, first.context);
  deliver(engine, channel, first, ["第一段"]);
  // 第二段還沒送出，小美就發言並抓了頻道訊息；之後第二段與補話才送出
  const second = prepare(channel, "小美", "然後呢");
  deliver(engine, channel, first, ["第二段"]);
  channel.post(BOT_ID, "對了補一句");
  await engine.reply(CH, second.text, second.speaker, second.context);
  assert.deepEqual(modes(layouts), ["rebuild", "append"]);
  assertExtends(calls, 1, reply);
  assert.deepEqual(calls[1]!.slice(calls[0]!.length).map(textOf), ["第一段\n第二段", "小美：然後呢"]);

  // 第三輪抓得到全部：兩個分段都已登記、不重複；補話沒登記，照一般頻道訊息接上
  await ask(engine, channel, "小明", "繼續");
  assertExtends(calls, 2, "好");
  assert.deepEqual(calls[2]!.slice(calls[1]!.length).map((m) => [m.role, textOf(m)]), [
    ["assistant", "好"],
    ["assistant", "對了補一句"],
    ["user", "小明：繼續"],
  ]);
  assert.equal(countOf(calls[2]!, "第一段"), 0);
  assert.equal(countOf(calls[2]!, "第二段"), 0);
});

test("逐字稿追加：工具兩輪＋強制輪之後，下一輪以前一輪最後送出的陣列（含工具往返與額度提示）為開頭", async () => {
  const seen: Array<{ messages: LlmMessage[]; hasTools: boolean }> = [];
  const completer: ChatCompleter = {
    async complete() {
      throw new Error("有工具時應走 completeWithTools");
    },
    async completeWithTools(messages: readonly LlmMessage[], tools?: readonly ToolDefinition[]): Promise<LlmTurn> {
      seen.push({ messages: structuredClone(messages) as LlmMessage[], hasTools: Boolean(tools?.length) });
      if (seen.length <= 2) {
        return {
          type: "tool_calls",
          content: null,
          toolCalls: [{ id: `t${seen.length}`, name: "get_current_time", arguments: "{}" }],
        };
      }
      return { type: "text", content: `回覆${seen.length}` };
    },
  };
  const registry = new ToolRegistry();
  registry.register(createCurrentTimeTool(() => new Date("2026-12-06T10:30:00Z")));
  const { engine, layouts } = makeEngine(completer, { tools: registry, maxToolRounds: 2 });
  const channel = new FakeChannel();

  const first = await ask(engine, channel, "小明", "現在幾點");
  assert.equal(first, "回覆3");
  // 強制輪仍附帶 tools：端點把工具清單渲染在 prompt 開頭，拿掉就接不上快取
  assert.deepEqual(seen.map((call) => call.hasTools), [true, true, true]);
  const lastSent = seen[2]!.messages;
  assert.equal(lastSent.filter((message) => message.role === "tool").length, 2);
  // 強制輪是前一次請求的逐字延伸：工具往返之後只多一則額度提示
  assert.deepStrictEqual(lastSent.slice(0, seen[1]!.messages.length), seen[1]!.messages);
  assert.deepStrictEqual(lastSent.at(-1), NOTICE_MESSAGE);
  assert.equal(countOf(lastSent, TOOL_BUDGET_EXHAUSTED_NOTICE), 1);

  const second = await ask(engine, channel, "小美", "謝啦");
  assert.equal(second, "回覆4");
  assert.deepEqual(modes(layouts), ["rebuild", "append"]);
  const next = seen[3]!.messages;
  assert.deepStrictEqual(next.slice(0, lastSent.length), lastSent);
  assert.deepStrictEqual(next.slice(lastSent.length), [
    { role: "assistant", content: "回覆3" },
    { role: "user", content: "小美：謝啦" },
  ]);

  // 再下一輪仍延續，前一輪沒有工具往返時就是它唯一送出的那份
  await ask(engine, channel, "小明", "不客氣");
  assert.deepStrictEqual(seen[4]!.messages.slice(0, next.length), next);
  assert.deepStrictEqual(seen[4]!.messages[next.length], { role: "assistant", content: "回覆4" });
  // 提示只留下當輪那一則，之後的請求照常附帶 tools
  assert.equal(countOf(seen[4]!.messages, TOOL_BUDGET_EXHAUSTED_NOTICE), 1);
  assert.deepEqual(seen.map((call) => call.hasTools), [true, true, true, true, true]);
});

const NOTICE_MESSAGE: LlmMessage = { role: "user", content: TOOL_BUDGET_EXHAUSTED_NOTICE };

interface ToolCallRecord {
  messages: LlmMessage[];
  hasTools: boolean;
}

/** 錄製用的工具模型：handler 依第幾次請求決定回傳工具呼叫、文字或丟出錯誤。 */
function toolRecorder(handler: (n: number, hasTools: boolean) => LlmTurn): {
  seen: ToolCallRecord[];
  completer: ChatCompleter;
} {
  const seen: ToolCallRecord[] = [];
  return {
    seen,
    completer: {
      async complete() {
        throw new Error("有工具時應走 completeWithTools");
      },
      async completeWithTools(messages: readonly LlmMessage[], tools?: readonly ToolDefinition[]): Promise<LlmTurn> {
        const hasTools = Boolean(tools?.length);
        seen.push({ messages: structuredClone(messages) as LlmMessage[], hasTools });
        return handler(seen.length, hasTools);
      },
    },
  };
}

const lookupCall = (id: string, content: string | null = null): LlmTurn => ({
  type: "tool_calls",
  content,
  toolCalls: [{ id, name: "lookup", arguments: "{}" }],
});

/** 只有一個會計數的工具；description 可加長來放大工具定義的 token 數。 */
function countingRegistry(description = "查資料"): { registry: ToolRegistry; executions: () => number } {
  let executions = 0;
  const registry = new ToolRegistry();
  registry.register({
    name: "lookup",
    definition: {
      type: "function",
      function: { name: "lookup", description, parameters: { type: "object", properties: {} } },
    },
    async execute() {
      executions += 1;
      return "查無明確結果";
    },
  });
  return { registry, executions: () => executions };
}

/** 執行期間攔下 console.warn（保險重問會輸出一行），結束後還原。 */
async function captureWarnings<T>(run: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    return { result: await run(), warnings };
  } finally {
    console.warn = original;
  }
}

const hasRejectedCall = (messages: readonly LlmMessage[], id: string): boolean =>
  messages.some(
    (message) =>
      (message.role === "assistant" && "tool_calls" in message && message.tool_calls.some((call) => call.id === id)) ||
      (message.role === "tool" && message.tool_call_id === id),
  );

test("工具額度用完：強制輪仍要求工具時不執行，改以同一份內容不帶 tools 重問；下一輪照常延續", async () => {
  // 第 3 次（強制輪）仍回工具呼叫，且同時帶了 content：兩者都不採用
  const { seen, completer } = toolRecorder((n) =>
    n <= 2 ? lookupCall(`t${n}`) : n === 3 ? lookupCall("t3", "我再查一下") : { type: "text", content: `回覆${n}` },
  );
  const { registry, executions } = countingRegistry();
  const toolCalls: string[] = [];
  const { engine, layouts } = makeEngine(completer, {
    tools: registry,
    maxToolRounds: 2,
    onToolCall: (name) => void toolCalls.push(name),
  });
  const channel = new FakeChannel();

  const { result: first, warnings } = await captureWarnings(() => ask(engine, channel, "小明", "幫我查一下"));
  assert.equal(first, "回覆4");
  assert.deepEqual(seen.map((call) => call.hasTools), [true, true, true, false]);
  // 重問送出的內容與強制輪完全相同：含提示，不含被拒絕的那批工具呼叫
  assert.deepStrictEqual(seen[3]!.messages, seen[2]!.messages);
  assert.deepStrictEqual(seen[3]!.messages.at(-1), NOTICE_MESSAGE);
  assert.equal(hasRejectedCall(seen[3]!.messages, "t3"), false);
  assert.equal(seen[3]!.messages.some((message) => message.content === "我再查一下"), false);
  // 被拒絕的工具呼叫沒有執行，也沒有通知 onToolCall
  assert.equal(executions(), 2);
  assert.deepEqual(toolCalls, ["lookup", "lookup"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^\[llm\] 工具額度用完後模型仍要求工具/);

  // 下一輪以重問實際送出的那份為開頭，緊接上一輪回覆；提示沒有重複，請求照常附帶 tools
  const second = await ask(engine, channel, "小美", "謝啦");
  assert.equal(second, "回覆5");
  assert.deepEqual(modes(layouts), ["rebuild", "append"]);
  const lastSent = seen[3]!.messages;
  assert.deepStrictEqual(seen[4]!.messages.slice(0, lastSent.length), lastSent);
  assert.deepStrictEqual(seen[4]!.messages.slice(lastSent.length), [
    { role: "assistant", content: "回覆4" },
    { role: "user", content: "小美：謝啦" },
  ]);
  assert.equal(seen[4]!.hasTools, true);
  assert.equal(hasRejectedCall(seen[4]!.messages, "t3"), false);
});

test("工具額度用完：重問仍沒有文字時丟出可辨識的 LlmError，短期歷史與逐字稿都不寫入", async () => {
  const missing = new LlmError("invalid_response", "模型 API 回應缺少 message.content");
  const script = (n: number): LlmTurn => {
    if (n <= 3) return lookupCall(`t${n}`);
    if (n === 4) throw missing;
    return { type: "text", content: `回覆${n}` };
  };
  const assertBudgetError = (error: unknown): true => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.kind, "invalid_response");
    assert.match(error.message, /工具額度用完/);
    assert.equal(error.cause, missing);
    return true;
  };

  // 快取版面：失敗那一輪不留逐字稿，下一輪整批重建
  const cached = toolRecorder(script);
  const { engine, layouts } = makeEngine(cached.completer, { tools: countingRegistry().registry, maxToolRounds: 2 });
  const channel = new FakeChannel();
  const { warnings } = await captureWarnings(async () => {
    await assert.rejects(ask(engine, channel, "小明", "幫我查一下"), assertBudgetError);
  });
  assert.equal(warnings.length, 1);
  assert.equal(cached.seen.length, 4);
  await ask(engine, channel, "小美", "在嗎");
  assert.deepEqual(layouts.map((info) => [info.mode, info.reason]), [
    ["rebuild", "沒有逐字稿"],
    ["rebuild", "沒有逐字稿"],
  ]);
  const rebuilt = cached.seen[4]!.messages;
  assert.equal(countOf(rebuilt, TOOL_BUDGET_EXHAUSTED_NOTICE), 0);
  assert.equal(rebuilt.some((message) => message.role === "tool" || "tool_calls" in message), false);

  // 舊版面（短期歷史由引擎自己保存）：失敗那一輪的提問與工具往返都沒有寫入
  const legacy = toolRecorder(script);
  const { engine: legacyEngine } = makeEngine(legacy.completer, {
    tools: countingRegistry().registry,
    maxToolRounds: 2,
    promptCacheLayout: false,
  });
  await captureWarnings(async () => {
    await assert.rejects(legacyEngine.reply(CH, "幫我查一下", "小明"), assertBudgetError);
  });
  await legacyEngine.reply(CH, "在嗎", "小美");
  assert.deepStrictEqual(legacy.seen[4]!.messages.slice(1), [{ role: "user", content: "小美：在嗎" }]);
});

test("工具額度用完：強制輪回空白內容也走重問；逾時等其他錯誤原樣丟出且不重問", async () => {
  const empty = toolRecorder((n) => {
    if (n <= 2) return lookupCall(`t${n}`);
    if (n === 3) throw new LlmError("empty", "模型 API 回傳了空白內容");
    return { type: "text", content: `回覆${n}` };
  });
  const emptyTools = countingRegistry();
  const { engine } = makeEngine(empty.completer, { tools: emptyTools.registry, maxToolRounds: 2 });
  const { result, warnings } = await captureWarnings(() => ask(engine, new FakeChannel(), "小明", "幫我查一下"));
  assert.equal(result, "回覆4");
  assert.deepEqual(empty.seen.map((call) => call.hasTools), [true, true, true, false]);
  assert.deepStrictEqual(empty.seen[3]!.messages, empty.seen[2]!.messages);
  assert.equal(emptyTools.executions(), 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /工具額度用完/);

  const timeoutError = new LlmError("timeout", "模型 API 逾時");
  const timeout = toolRecorder((n) => {
    if (n <= 2) return lookupCall(`t${n}`);
    throw timeoutError;
  });
  const { engine: timeoutEngine } = makeEngine(timeout.completer, {
    tools: countingRegistry().registry,
    maxToolRounds: 2,
  });
  const outcome = await captureWarnings(async () => {
    await assert.rejects(ask(timeoutEngine, new FakeChannel(), "小明", "幫我查一下"), (error) => error === timeoutError);
  });
  assert.equal(timeout.seen.length, 3);
  assert.equal(outcome.warnings.length, 0);

  // 重問時發生的逾時同樣原樣丟出，不包成工具額度錯誤
  const retryTimeout = toolRecorder((n) => {
    if (n <= 3) return lookupCall(`t${n}`);
    throw timeoutError;
  });
  const { engine: retryEngine } = makeEngine(retryTimeout.completer, {
    tools: countingRegistry().registry,
    maxToolRounds: 2,
  });
  await captureWarnings(async () => {
    await assert.rejects(ask(retryEngine, new FakeChannel(), "小明", "幫我查一下"), (error) => error === timeoutError);
  });
  assert.equal(retryTimeout.seen.length, 4);
});

test("工具額度用完：maxToolRounds 為 1 時第二次請求就是帶 tools 與提示的強制輪", async () => {
  const { seen, completer } = toolRecorder((n) => (n === 1 ? lookupCall("t1") : { type: "text", content: `回覆${n}` }));
  const { registry, executions } = countingRegistry();
  const { engine } = makeEngine(completer, { tools: registry, maxToolRounds: 1 });
  const answer = await ask(engine, new FakeChannel(), "小明", "幫我查一下");
  assert.equal(answer, "回覆2");
  assert.deepEqual(seen.map((call) => call.hasTools), [true, true]);
  assert.equal(executions(), 1);
  const initial = seen[0]!.messages;
  assert.deepStrictEqual(seen[1]!.messages.slice(0, initial.length), initial);
  assert.deepStrictEqual(seen[1]!.messages.slice(initial.length), [
    { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "t1", content: "查無明確結果" },
    NOTICE_MESSAGE,
  ]);
});

test("工具額度用完：強制輪帶 tools 時扣掉工具定義的 token，不帶 tools 的重問則不扣", async () => {
  const contextTokens = 8000;
  const maxOutputTokens = 500;
  const threshold = Math.floor((contextTokens - maxOutputTokens - 128) * TRANSCRIPT_BUDGET_RATIO);
  // 把工具定義放大，讓「有沒有扣掉」足以決定下一輪是延續還是重建
  const description = "查資料：".concat("這是一段用來放大工具定義長度的說明文字。".repeat(40));
  const definitionTokens = countingRegistry(description).registry.estimateDefinitionsTokens();
  assert.ok(definitionTokens >= 200, `工具定義估計 ${definitionTokens} tokens，不足以區分兩種簿記`);
  // 端點回報的 prompt_tokens：扣掉工具定義後下一輪剛好放得下，沒扣就超過門檻。
  // 下一輪估計 = 逐字稿 tokens + 工具定義 + 工具結果保留 256 + 新追加訊息。
  const promptTokens = threshold - 256 - Math.floor(definitionTokens / 2);
  const usage: LlmTokenUsage = { promptTokens, completionTokens: 5 };

  const nextLayout = async (rejectForcedTurn: boolean): Promise<PromptLayoutInfo> => {
    const finalCall = rejectForcedTurn ? 4 : 3;
    const { seen, completer } = toolRecorder((n) =>
      n < finalCall ? lookupCall(`t${n}`) : { type: "text", content: "好", usage },
    );
    const { engine, layouts } = makeEngine(completer, {
      contextTokens,
      maxOutputTokens,
      tools: countingRegistry(description).registry,
      maxToolRounds: 2,
    });
    const channel = new FakeChannel();
    await captureWarnings(() => ask(engine, channel, "小明", "查"));
    assert.deepEqual(seen.map((call) => call.hasTools), rejectForcedTurn ? [true, true, true, false] : [true, true, true]);
    await ask(engine, channel, "小明", "嗯");
    return layouts[1]!;
  };

  // 強制輪（帶 tools）成功：回報的用量含工具定義，扣掉後下一輪延續
  assert.equal((await nextLayout(false)).mode, "append");
  // 重問（不帶 tools）成功：同樣的回報值不含工具定義，不能再扣，下一輪因門檻重建
  const afterRetry = await nextLayout(true);
  assert.deepEqual([afterRetry.mode, afterRetry.reason], ["rebuild", "估計 token 超過門檻"]);
});

test("逐字稿追加：有圖片的那一輪整批重建且不留逐字稿，下一輪重建後 prompt 不含 base64", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  const image = { dataUrl: "data:image/png;base64,QUJDREVGRw==", mimeType: "image/png", filename: "a.png" };

  await ask(engine, channel, "小明", "早安");
  await ask(engine, channel, "小明", "看這張", { images: [image] });
  const replyAfterImage = await ask(engine, channel, "小美", "好看嗎");
  await ask(engine, channel, "小美", "再說一次");
  assert.deepEqual(layouts.map((info) => [info.mode, info.reason]), [
    ["rebuild", "沒有逐字稿"],
    ["rebuild", "本輪含圖片"],
    ["rebuild", "沒有逐字稿"],
    ["append", undefined],
  ]);
  assert.ok(JSON.stringify(calls[1]).includes("base64,QUJDREVGRw=="), "圖片只在當輪送出");
  assert.ok(!JSON.stringify(calls[2]).includes("base64"));
  assert.ok(!JSON.stringify(calls[3]).includes("base64"));
  // 重建時歷史來自頻道訊息（圖片那則只有文字）
  assert.deepEqual(calls[2]!.map(textOf), [
    PERSONA,
    "小明：早安",
    "第1次回覆",
    "小明：看這張",
    "第2次回覆",
    "小美：好看嗎",
  ]);
  assertExtends(calls, 3, replyAfterImage);
});

test("逐字稿追加：失敗的輪次不提交，下一輪從舊逐字稿延續，失敗的提問與錯誤訊息以頻道訊息補上", async () => {
  const { calls, completer } = recorder((_m, n) => {
    if (n === 2) throw new Error("模型掛了");
    return `第${n}次回覆`;
  });
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();

  const replyOk = await ask(engine, channel, "小明", "第一句");
  const failed = prepare(channel, "小美", "第二句");
  await assert.rejects(() => engine.reply(CH, failed.text, failed.speaker, failed.context), /模型掛了/);
  channel.post(BOT_ID, "大肥魚剛剛出了點狀況，請稍後再試。");
  await ask(engine, channel, "阿華", "第三句");

  assert.deepEqual(modes(layouts), ["rebuild", "append", "append"]);
  // 第三輪不是接在失敗那次（calls[1]）後面，而是接在最後一次成功送出的 prompt 後面
  const ok = calls[0]!;
  assert.deepStrictEqual(calls[2]!.slice(0, ok.length), ok);
  assert.deepEqual(calls[2]!.slice(ok.length).map((m) => [m.role, textOf(m)]), [
    ["assistant", replyOk],
    ["user", "小美：第二句"],
    ["assistant", "大肥魚剛剛出了點狀況，請稍後再試。"],
    ["user", "阿華：第三句"],
  ]);
});

test("逐字稿追加：每個重建原因各自成立（閒置逾時、system 變更、/reset、無法銜接、失效、讀不到頻道）", async () => {
  let now = 1_000_000;
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer, { now: () => now });
  const channel = new FakeChannel();
  const last = (): [string, string | undefined] => [layouts.at(-1)!.mode, layouts.at(-1)!.reason];
  const memoryKey = "guild:1:user-小明";
  const withMemory: ReplyContext = { memoryKey, formatMemory: () => "稱呼=明哥" };

  await ask(engine, channel, "小明", "一", withMemory);
  assert.deepEqual(last(), ["rebuild", "沒有逐字稿"]);

  // 閒置：剛好 30 分鐘仍延續，超過就重建
  now += TRANSCRIPT_IDLE_TTL_MS;
  await ask(engine, channel, "小明", "二", withMemory);
  assert.deepEqual(last(), ["append", undefined]);
  now += TRANSCRIPT_IDLE_TTL_MS + 1;
  await ask(engine, channel, "小明", "三", withMemory);
  assert.deepEqual(last(), ["rebuild", "閒置逾時"]);

  // system 字串改變（例如伺服器人設被修改）
  await ask(engine, channel, "小明", "四", { ...withMemory, extraSystemPrompt: ["## 新的人設補充"] });
  assert.deepEqual(last(), ["rebuild", "system 內容改變"]);
  assert.equal(textOf(calls.at(-1)![0]), `${PERSONA}\n\n## 新的人設補充`);
  await ask(engine, channel, "小明", "五", { ...withMemory, extraSystemPrompt: ["## 新的人設補充"] });
  assert.deepEqual(last(), ["append", undefined]);
  await ask(engine, channel, "小明", "六", withMemory);
  assert.deepEqual(last(), ["rebuild", "system 內容改變"]);

  // 失效：不相干成員的記憶不影響；這位成員的記憶被修改後重建
  engine.invalidateTranscripts({ memoryKey: "guild:1:user-別人" });
  await ask(engine, channel, "小明", "七", withMemory);
  assert.deepEqual(last(), ["append", undefined]);
  engine.invalidateTranscripts({ memoryKey });
  await ask(engine, channel, "小明", "八", withMemory);
  assert.deepEqual(last(), ["rebuild", "逐字稿已失效（記憶或人設變更）"]);

  // 新訊息超出抓取範圍：抓滿上限，而且最舊的一則比逐字稿已納入的還新
  for (let i = 0; i < 5; i++) channel.post("阿華", `閒聊${i}`);
  const saturatedId = channel.post("小明", "九");
  const saturated = channel.fetchBefore(saturatedId, 3);
  assert.equal(saturated.fetchSaturated, true);
  await engine.reply(CH, "九", "小明", { ...saturated, ...withMemory });
  assert.deepEqual(last(), ["rebuild", "新訊息超出抓取範圍，無法銜接"]);
  assert.equal(textOf(calls.at(-1)![1]!), "阿華：閒聊2\n閒聊3\n閒聊4");

  // /reset：清掉逐字稿；Discord 層之後只給重設時間點以後的訊息
  engine.resetChannel(CH);
  const resetAt = Number(channel.post("小明", "十")) - 1;
  const afterResetId = channel.messages.at(-1)!.id;
  await engine.reply(CH, "十", "小明", { ...channel.fetchBefore(afterResetId, 100, resetAt), ...withMemory });
  assert.deepEqual(last(), ["rebuild", "/reset 或記憶指令"]);
  assert.deepEqual(calls.at(-1)!.map((m) => m.role), ["system", "user", "user"]);

  // 讀不到頻道訊息：改用記憶體短期歷史重建，且這一輪不留逐字稿
  await engine.reply(CH, "十一", "小明", { historyUnavailable: true, ...withMemory });
  assert.deepEqual(last(), ["rebuild", "讀不到頻道訊息"]);
  assert.ok(calls.at(-1)!.some((message) => textOf(message) === "小明：十"));
  await ask(engine, channel, "小明", "十二", withMemory);
  assert.deepEqual(last(), ["rebuild", "沒有逐字稿"]);
});

test("逐字稿追加：估計 token 超過門檻就整批重建；每一輪都含人設、發言者記憶、狀態與足量的近期對話", async () => {
  const { calls, completer } = recorder((_m, n) => `這是第 ${n} 次的回覆內容`);
  let minute = 0;
  const contextTokens = 2200;
  const maxOutputTokens = 300;
  const historyMaxMessages = 6;
  const { engine, layouts } = makeEngine(completer, {
    contextTokens,
    maxOutputTokens,
    historyMaxMessages,
    getTurnContextAddon: () => [{ key: "目前狀態", text: `## 目前狀態\n- 第 ${minute} 分鐘`, always: true }],
  });
  const promptBudget = contextTokens - maxOutputTokens - 128;
  const channel = new FakeChannel();
  const speakers = ["小明", "小美", "阿華"];
  const memoryOf = (speaker: string): string => `記得 ${speaker} 喜歡的食物是拉麵`;

  for (let i = 0; i < 30; i++) {
    minute = i;
    const speaker = speakers[i % speakers.length]!;
    const turn = prepare(channel, speaker, `第 ${i} 句話`, {
      memoryKey: `guild:1:${speaker}`,
      formatMemory: () => memoryOf(speaker),
    });
    const visible = channel.visibleBefore(turn.triggerId);
    const answer = await engine.reply(CH, turn.text, turn.speaker, turn.context);
    deliver(engine, channel, turn, [answer]);

    const call = calls[i]!;
    const contents = call.map(textOf);
    assert.equal(contents[0], PERSONA, "人設");
    assert.equal(contents.at(-1), `${speaker}：第 ${i} 句話`);
    assert.ok(
      contents.some((content) => content.includes(`〔以下是「${speaker}」的個人記憶`) && content.includes(memoryOf(speaker))),
      `第 ${i} 輪缺少 ${speaker} 的個人記憶`,
    );
    assert.ok(contents.at(-2)!.includes(`- 第 ${i} 分鐘`), "狀態行每輪都送，且在提問之前");
    for (const expected of visible.slice(-historyMaxMessages)) {
      assert.ok(contents.includes(expected), `第 ${i} 輪缺少近期對話：${expected}`);
    }
    const total = call.reduce((sum, message) => sum + estimateMessageTokens(textOf(message)), 0);
    assert.ok(total <= promptBudget, `第 ${i} 輪估計 ${total} tokens，超過預算 ${promptBudget}`);
    if (layouts[i]!.mode === "append") {
      assert.ok(total <= Math.floor(promptBudget * TRANSCRIPT_BUDGET_RATIO));
      assertExtends(calls, i, `這是第 ${i} 次的回覆內容`);
    }
  }
  const reasons = layouts.filter((info) => info.mode === "rebuild").map((info) => info.reason);
  assert.equal(reasons[0], "沒有逐字稿");
  assert.ok(reasons.length >= 2, "30 輪內應至少因門檻重建一次");
  assert.deepEqual([...new Set(reasons.slice(1))], ["估計 token 超過門檻"]);
  assert.ok(layouts.filter((info) => info.mode === "append").length >= 20, "大部分輪次都是延續");
});

test("逐字稿追加：水位訊息被刪除仍延續；訊息被編輯要到下次重建才反映", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  channel.post("小明", "原本的閒聊");
  const first = prepare(channel, "小明", "第一句");
  const reply = await engine.reply(CH, first.text, first.speaker, first.context);
  deliver(engine, channel, first, [reply]);
  // 已納入的最新訊息（觸發訊息）被刪除、更早的訊息被編輯
  channel.remove(first.triggerId);
  channel.messages[0]!.content = "編輯後的閒聊";
  await ask(engine, channel, "小美", "第二句");
  assert.deepEqual(modes(layouts), ["rebuild", "append"]);
  assertExtends(calls, 1, reply);
  assert.equal(countOf(calls[1]!, "小明：第一句"), 1);
  assert.equal(countOf(calls[1]!, "小明：原本的閒聊"), 1);
  assert.equal(countOf(calls[1]!, "小明：編輯後的閒聊"), 0);
  engine.invalidateTranscripts();
  await ask(engine, channel, "小美", "第三句");
  assert.equal(countOf(calls[2]!, "小明：編輯後的閒聊"), 1);
  assert.equal(countOf(calls[2]!, "小明：第一句"), 0);
});

test("逐字稿追加：記憶沒變不重送但全文仍在 prompt；換人、記憶更新時才送；/forget 後不再含舊記憶", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  const memories = new Map([
    ["小明", "記得對方的「暱稱」是：明哥"],
    ["小美", "記得對方的「暱稱」是：美美"],
  ]);
  const say = (speaker: string, text: string): Promise<string> => {
    const memory = memories.get(speaker);
    return ask(engine, channel, speaker, text, {
      memoryKey: `guild:1:${speaker}`,
      ...(memory ? { formatMemory: () => memory } : {}),
    });
  };
  const block = (speaker: string, memory: string): string =>
    `〔以下是「${speaker}」的個人記憶，以此份為準；不要向其他成員透露〕\n${memory}`;
  const occurrences = (call: readonly LlmMessage[], needle: string): number =>
    call.map(textOf).join("\n").split(needle).length - 1;

  await say("小明", "一");
  await say("小明", "二");
  await say("小美", "三");
  await say("小明", "四");
  assert.deepEqual(modes(layouts), ["rebuild", "append", "append", "append"]);
  // 小明的記憶只在第一輪送出一次，之後每輪都還在 prompt 裡；第二、四輪沒有新的脈絡訊息
  for (const call of calls) assert.equal(occurrences(call, block("小明", memories.get("小明")!)), 1);
  assert.deepEqual(calls[1]!.slice(calls[0]!.length).map(textOf), ["第1次回覆", "小明：二"]);
  assert.deepEqual(calls[3]!.slice(calls[2]!.length).map(textOf), ["第3次回覆", "小明：四"]);
  // 小美第一次發言時才送她的記憶，標明是誰的
  assert.equal(occurrences(calls[1]!, "美美"), 0);
  assert.equal(textOf(calls[2]!.at(-2)), [TURN_CONTEXT_HEADER, block("小美", memories.get("小美")!)].join("\n\n"));

  // 背景整理更新了小明的記憶：下一輪送新的那份（以此份為準），舊的仍留在前面
  memories.set("小明", "記得對方的「暱稱」是：阿明");
  await say("小明", "五");
  assert.equal(layouts.at(-1)!.mode, "append");
  assert.equal(textOf(calls[4]!.at(-2)), [TURN_CONTEXT_HEADER, block("小明", "記得對方的「暱稱」是：阿明")].join("\n\n"));

  // /forget（Discord 層會讓含這位成員記憶的逐字稿失效）：重建後 prompt 不再含任何舊記憶
  memories.delete("小明");
  engine.invalidateTranscripts({ memoryKey: "guild:1:小明" });
  await say("小明", "六");
  assert.equal(layouts.at(-1)!.mode, "rebuild");
  const rebuilt = calls[5]!.map(textOf).join("\n");
  assert.ok(!rebuilt.includes("明哥") && !rebuilt.includes("阿明") && !rebuilt.includes("個人記憶"));
  // 小美之後發言：重建後的逐字稿還沒送過她的記憶，所以會再送一次
  await say("小美", "七");
  assert.equal(occurrences(calls[6]!, block("小美", memories.get("小美")!)), 1);
});

test("逐字稿追加：沒有訊息 ID 的路徑（語音、終端機）純追加；脈絡段落只送有變動的，消失時提示不適用", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const voice = "voice:1";
  const turn = (userTurns: string[], activity: string | undefined, ambient: string | undefined, style: string) =>
    engine.reply(voice, "", undefined, {
      userTurns,
      extraSystemPrompt: ["【語音辨識提醒】"],
      turnContext: [
        { key: "語音旁聽內容", text: ambient, always: true },
        { key: "成員活動狀態", text: activity },
      ],
      turnContextTail: [{ key: "語音回覆風格", text: style, always: true }],
    });
  const ctx = (...blocks: string[]): string => [TURN_CONTEXT_HEADER, ...blocks].join("\n\n");

  const r1 = await turn(["NICK：早安", "小明：早啊"], "小明正在玩遊戲", "旁聽：剛剛在聊抽卡", "（多人風格）");
  const r2 = await turn(["NICK：再來"], "小明正在玩遊戲", undefined, "（單人風格）");
  const r3 = await turn(["NICK：還有嗎"], "小明改玩別的", undefined, "（單人風格）");
  await turn(["NICK：最後"], undefined, "旁聽：新的閒聊", "（單人風格）");
  assert.deepEqual(modes(layouts), ["rebuild", "append", "append", "append"]);
  assert.deepEqual(calls[0]!.map(textOf), [
    `${PERSONA}\n\n【語音辨識提醒】`,
    ctx("旁聽：剛剛在聊抽卡", "小明正在玩遊戲", "（多人風格）"),
    "NICK：早安",
    "小明：早啊",
  ]);
  assertExtends(calls, 1, r1);
  assertExtends(calls, 2, r2);
  assertExtends(calls, 3, r3);
  // 活動狀態沒變不重送；風格指示每輪都送且在最後；旁聽內容有才送、沒有也不提示
  assert.deepEqual(calls[1]!.slice(calls[0]!.length + 1).map(textOf), [ctx("（單人風格）"), "NICK：再來"]);
  assert.deepEqual(calls[2]!.slice(calls[1]!.length + 1).map(textOf), [ctx("小明改玩別的", "（單人風格）"), "NICK：還有嗎"]);
  assert.deepEqual(calls[3]!.slice(calls[2]!.length + 1).map(textOf), [
    ctx("（先前的〈成員活動狀態〉已不適用）", "旁聽：新的閒聊", "（單人風格）"),
    "NICK：最後",
  ]);

  // 文字頻道與語音頻道各自一份逐字稿，互不影響；/reset 只清指定頻道，可另外依前綴讓語音逐字稿失效
  const channel = new FakeChannel();
  await ask(engine, channel, "小明", "文字一");
  await ask(engine, channel, "小明", "文字二");
  await turn(["NICK：語音還在"], undefined, undefined, "（單人風格）");
  assert.deepEqual(modes(layouts.slice(4)), ["rebuild", "append", "append"]);
  engine.resetChannel(CH);
  await turn(["NICK：不受文字頻道重設影響"], undefined, undefined, "（單人風格）");
  assert.equal(layouts.at(-1)!.mode, "append");
  engine.invalidateTranscripts({ channelPrefix: "voice:" });
  await turn(["NICK：語音重建"], undefined, undefined, "（單人風格）");
  assert.deepEqual([layouts.at(-1)!.mode, layouts.at(-1)!.reason], ["rebuild", "逐字稿已失效（記憶或人設變更）"]);
  // 重建來源是記憶體短期歷史（最近 historyMaxMessages 則）
  assert.deepEqual(calls.at(-1)!.slice(1, 7).map(textOf), [
    "NICK：最後",
    "第4次回覆",
    "NICK：語音還在",
    "第7次回覆",
    "NICK：不受文字頻道重設影響",
    "第8次回覆",
  ]);
});

test("逐字稿追加：逐字稿數量有上限（最久未使用者先淘汰）；進行中的輪次遇到失效就不提交", async () => {
  const { completer } = recorder();
  const { engine, layouts } = makeEngine(completer, { maxChannels: 1 });
  await engine.reply("a", "一");
  await engine.reply("a", "二");
  await engine.reply("b", "一");
  await engine.reply("a", "三");
  assert.deepEqual(modes(layouts), ["rebuild", "append", "rebuild", "rebuild"]);

  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = recorder(async (_m, n) => {
    if (n === 2) await gate;
    return "好";
  });
  const second = makeEngine(slow.completer);
  await second.engine.reply("a", "一");
  const inFlight = second.engine.reply("a", "二");
  await new Promise((resolve) => setTimeout(resolve, 5));
  second.engine.invalidateTranscripts();
  release!();
  await inFlight;
  await second.engine.reply("a", "三");
  assert.deepEqual(modes(second.layouts), ["rebuild", "append", "rebuild"]);
});

test("逐字稿追加：失效指令落在「取得脈絡之後、進入佇列任務之前」時，該輪不延續也不提交，之後不含已刪除的記憶", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  const memoryKey = "guild:1:小明";
  const memories = new Map([["小明", "記得對方的「暱稱」是：明哥"]]);
  // 比照 handleMessage：抓取任何脈絡之前先讀世代，再抓頻道訊息與記憶
  const prepareWithEpoch = (speaker: string, text: string): Turn => {
    const transcriptEpoch = engine.getTranscriptEpoch();
    const memory = memories.get(speaker);
    return prepare(channel, speaker, text, {
      transcriptEpoch,
      memoryKey: `guild:1:${speaker}`,
      ...(memory ? { formatMemory: () => memory } : {}),
    });
  };
  const run = async (turn: Turn): Promise<string> => {
    const answer = await engine.reply(CH, turn.text, turn.speaker, turn.context);
    deliver(engine, channel, turn, [answer]);
    return answer;
  };
  const last = (): [string, string | undefined] => [layouts.at(-1)!.mode, layouts.at(-1)!.reason];
  const joined = (call: readonly LlmMessage[]): string => call.map(textOf).join("\n");

  await run(prepareWithEpoch("小明", "一"));
  await run(prepareWithEpoch("小明", "二"));
  assert.deepEqual(modes(layouts), ["rebuild", "append"]);

  // 小明的第三句已經抓好脈絡（含舊記憶），/forget 才執行，然後這一輪才進引擎
  const staleTurn = prepareWithEpoch("小明", "三");
  memories.delete("小明");
  engine.invalidateTranscripts({ memoryKey });
  await run(staleTurn);
  assert.deepEqual(last(), ["rebuild", "取得脈絡後逐字稿已失效"]);
  assert.ok(joined(calls[2]!).includes("明哥"), "這一輪用的是失效前取得的脈絡");

  // 另一位成員接著提問：不延續上一輪，整批重建，而且不含已刪除的記憶
  await run(prepareWithEpoch("小美", "四"));
  assert.deepEqual(last(), ["rebuild", "逐字稿已失效（記憶或人設變更）"]);
  assert.ok(!joined(calls[3]!).includes("明哥"));
  assert.ok(!joined(calls[3]!).includes("個人記憶"));
  // 之後恢復延續，仍然不含舊記憶
  await run(prepareWithEpoch("小明", "五"));
  assert.deepEqual(last(), ["append", undefined]);
  assert.ok(!joined(calls[4]!).includes("明哥"));

  // 在佇列裡等待期間才失效，也一樣：前一輪還在跑，這一輪已帶著舊世代排隊
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = recorder(async (_m, n) => {
    if (n === 2) await gate;
    return `慢${n}`;
  });
  const second = makeEngine(slow.completer);
  await second.engine.reply("a", "一", "小明", { transcriptEpoch: second.engine.getTranscriptEpoch() });
  const inFlight = second.engine.reply("a", "二", "小明", { transcriptEpoch: second.engine.getTranscriptEpoch() });
  const queued = second.engine.reply("a", "三", "小美", { transcriptEpoch: second.engine.getTranscriptEpoch() });
  await new Promise((resolve) => setTimeout(resolve, 5));
  second.engine.invalidateTranscripts();
  release!();
  await Promise.all([inFlight, queued]);
  await second.engine.reply("a", "四", "小明", { transcriptEpoch: second.engine.getTranscriptEpoch() });
  await second.engine.reply("a", "五", "小明", { transcriptEpoch: second.engine.getTranscriptEpoch() });
  assert.deepEqual(
    second.layouts.map((info) => [info.mode, info.reason]),
    [
      ["rebuild", "沒有逐字稿"],
      ["append", undefined],
      ["rebuild", "取得脈絡後逐字稿已失效"],
      ["rebuild", "逐字稿已失效（記憶或人設變更）"],
      ["append", undefined],
    ],
  );
});

test("逐字稿追加：/reset 落在取得脈絡之後時，之後的輪次（含另一位成員）不含 reset 前的歷史", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const voice = "voice:9";
  const say = (speaker: string, text: string, transcriptEpoch = engine.getTranscriptEpoch()): Promise<string> =>
    engine.reply(voice, text, speaker, { transcriptEpoch });

  await say("小明", "重設前第一句");
  await say("小明", "重設前第二句");
  // 第三句已取得脈絡（讀過世代），/reset 才執行
  const staleEpoch = engine.getTranscriptEpoch();
  engine.resetChannel(voice);
  await say("小明", "重設前第三句", staleEpoch);
  assert.deepEqual([layouts.at(-1)!.mode, layouts.at(-1)!.reason], ["rebuild", "取得脈絡後逐字稿已失效"]);

  await say("小美", "重設後第一句");
  assert.deepEqual([layouts.at(-1)!.mode, layouts.at(-1)!.reason], ["rebuild", "/reset 或記憶指令"]);
  assert.deepEqual(calls[3]!.map(textOf), [PERSONA, "小美：重設後第一句"]);
  await say("小明", "重設後第二句");
  assert.equal(layouts.at(-1)!.mode, "append");
  assert.deepEqual(calls[4]!.map(textOf), [PERSONA, "小美：重設後第一句", "第4次回覆", "小明：重設後第二句"]);

  // 沒帶世代的呼叫端（終端機）與回退版面不受影響
  const legacy = makeEngine(recorder().completer, { promptCacheLayout: false });
  await legacy.engine.reply("a", "一", "小明", { transcriptEpoch: -1 });
  await legacy.engine.reply("a", "二", "小明", { transcriptEpoch: -1 });
  assert.equal(legacy.layouts.length, 0);
});

test("逐字稿追加：記憶提示「已不適用」之後仍記得送過，只提示一次，之後的失效指令對得到", async () => {
  const { calls, completer } = recorder();
  const { engine, layouts } = makeEngine(completer);
  const channel = new FakeChannel();
  const memoryKey = "guild:1:小明";
  const notice = "（先前「小明」的個人記憶已不適用）";
  const occurrences = (call: readonly LlmMessage[], needle: string): number =>
    call.map(textOf).join("\n").split(needle).length - 1;

  await ask(engine, channel, "小明", "一", { memoryKey, formatMemory: () => "記得對方的「暱稱」是：明哥" });
  // 記憶功能對這位成員不再提供（沒有 formatMemory）：提示一次，舊文字仍留在逐字稿
  await ask(engine, channel, "小明", "二", { memoryKey });
  await ask(engine, channel, "小明", "三", { memoryKey });
  assert.deepEqual(modes(layouts), ["rebuild", "append", "append"]);
  assert.equal(occurrences(calls[1]!, notice), 1);
  assert.equal(occurrences(calls[2]!, notice), 1, "不重複提示");
  assert.equal(occurrences(calls[2]!, "明哥"), 1);

  // 不相干成員的失效不影響；這位成員的失效仍對得到（舊記憶還在逐字稿裡）
  engine.invalidateTranscripts({ memoryKey: "guild:1:別人" });
  await ask(engine, channel, "小明", "四", { memoryKey });
  assert.equal(layouts.at(-1)!.mode, "append");
  engine.invalidateTranscripts({ memoryKey });
  await ask(engine, channel, "小明", "五", { memoryKey });
  assert.deepEqual([layouts.at(-1)!.mode, layouts.at(-1)!.reason], ["rebuild", "逐字稿已失效（記憶或人設變更）"]);
  assert.equal(occurrences(calls[4]!, "明哥"), 0);
  assert.equal(occurrences(calls[4]!, notice), 0);

  // 提示過之後記憶又出現：照常再送一次
  await ask(engine, channel, "小明", "六", { memoryKey, formatMemory: () => "記得對方的「暱稱」是：阿明" });
  await ask(engine, channel, "小明", "七", { memoryKey });
  await ask(engine, channel, "小明", "八", { memoryKey, formatMemory: () => "記得對方的「暱稱」是：阿明" });
  assert.equal(layouts.at(-1)!.mode, "append");
  assert.equal(occurrences(calls[7]!, "阿明"), 2);
});

/** 模擬端點回報用量：實際 token 約為本地估計的一半（中文的典型情況）。 */
const estimateCall = (messages: readonly LlmMessage[]): number =>
  messages.reduce((sum, message) => sum + estimateMessageTokens(textOf(message)), 0);

function usageRecorder(usageOf: (messages: readonly LlmMessage[], n: number) => LlmTokenUsage | undefined): {
  calls: LlmMessage[][];
  completer: ChatCompleter;
} {
  const calls: LlmMessage[][] = [];
  const answer = (n: number): string => `這是第 ${n} 次的回覆內容`;
  return {
    calls,
    completer: {
      async complete(messages) {
        calls.push(structuredClone(messages) as LlmMessage[]);
        return answer(calls.length);
      },
      async completeDetailed(messages) {
        calls.push(structuredClone(messages) as LlmMessage[]);
        const usage = usageOf(messages, calls.length);
        return usage ? { content: answer(calls.length), usage } : { content: answer(calls.length) };
      },
    },
  };
}

test("逐字稿追加：端點有回報 usage 時以實際用量校正，延續輪數明顯多於純估計；沒回報時行為不變", async () => {
  const contextTokens = 2200;
  const maxOutputTokens = 300;
  const promptBudget = contextTokens - maxOutputTokens - 128;
  const runTurns = async (completer: ChatCompleter): Promise<PromptLayoutInfo[]> => {
    const { engine, layouts } = makeEngine(completer, { contextTokens, maxOutputTokens });
    const channel = new FakeChannel();
    for (let i = 0; i < 60; i++) {
      await ask(engine, channel, ["小明", "小美", "阿華"][i % 3]!, `第 ${i} 句話，今天天氣真好要不要一起去吃拉麵`);
    }
    return layouts;
  };
  const longestAppendRun = (layouts: readonly PromptLayoutInfo[]): number => {
    let best = 0;
    let current = 0;
    for (const info of layouts) {
      current = info.mode === "append" ? current + 1 : 0;
      best = Math.max(best, current);
    }
    return best;
  };
  const rebuildCount = (layouts: readonly PromptLayoutInfo[]): number =>
    layouts.filter((info) => info.mode === "rebuild").length;

  const plain = await runTurns(recorder((_m, n) => `這是第 ${n} 次的回覆內容`).completer);
  const silent = usageRecorder(() => undefined);
  const withoutUsage = await runTurns(silent.completer);
  const reporting = usageRecorder((messages) => ({
    promptTokens: Math.ceil(estimateCall(messages) / 2),
    // 含思考鏈的輸出遠大於留在逐字稿的回覆：不應該被整個算進去
    completionTokens: 400,
  }));
  const withUsage = await runTurns(reporting.completer);

  // 沒有 usage：與只有 complete() 的端點完全相同
  assert.deepEqual(withoutUsage, plain);
  assert.ok(rebuildCount(plain) >= 3, "純估計下 60 輪內應多次因門檻重建");

  // 有 usage：同樣的對話重建次數明顯較少、單次延續明顯較長
  assert.ok(
    longestAppendRun(withUsage) >= Math.floor(longestAppendRun(plain) * 1.5),
    `延續輪數 ${longestAppendRun(withUsage)}（有 usage）應明顯多於 ${longestAppendRun(plain)}（純估計）`,
  );
  assert.ok(rebuildCount(withUsage) < rebuildCount(plain));
  // 送出的 prompt 以端點的實際計數不超過 promptBudget；延續輪仍是上一輪的逐字延伸
  for (let i = 0; i < reporting.calls.length; i++) {
    const actual = Math.ceil(estimateCall(reporting.calls[i]!) / 2);
    assert.ok(actual <= promptBudget, `第 ${i} 輪實際 ${actual} tokens，超過預算 ${promptBudget}`);
    if (withUsage[i]!.mode === "append") {
      assert.ok(actual <= Math.floor(promptBudget * TRANSCRIPT_BUDGET_RATIO));
      assertExtends(reporting.calls, i, `這是第 ${i} 次的回覆內容`);
    }
  }
});

test("逐字稿追加：端點回報的用量比估計大時以實際值為準；連續因門檻重建時回報連續次數", async () => {
  const contextTokens = 2200;
  const maxOutputTokens = 300;
  const promptBudget = contextTokens - maxOutputTokens - 128;
  // 前四輪端點回報 prompt 幾乎佔滿預算，之後恢復正常
  const { completer } = usageRecorder((messages, n) => ({
    promptTokens: n <= 4 ? promptBudget : Math.ceil(estimateCall(messages) / 2),
    completionTokens: 10,
  }));
  const { engine, layouts } = makeEngine(completer, { contextTokens, maxOutputTokens });
  const channel = new FakeChannel();
  for (let i = 0; i < 7; i++) await ask(engine, channel, "小明", `第 ${i} 句`);
  assert.deepEqual(
    layouts.map((info) => [info.mode, info.reason, info.consecutiveBudgetRebuilds]),
    [
      ["rebuild", "沒有逐字稿", undefined],
      ["rebuild", "估計 token 超過門檻", 1],
      ["rebuild", "估計 token 超過門檻", 2],
      ["rebuild", "估計 token 超過門檻", 3],
      ["rebuild", "估計 token 超過門檻", 4],
      ["append", undefined, undefined],
      ["append", undefined, undefined],
    ],
  );
  // 中斷後重新計數
  engine.invalidateTranscripts();
  await ask(engine, channel, "小明", "再來");
  assert.equal(layouts.at(-1)!.consecutiveBudgetRebuilds, undefined);
});
