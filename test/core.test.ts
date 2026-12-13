import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  ChannelHistories,
  ChatEngine,
  QueueFullError,
  SerialQueue,
  TURN_CONTEXT_HEADER,
  describeError,
  stripLeakedSpeakerEcho,
} from "../src/core/chat.js";
import {
  ChatCompletionsClient,
  LlmError,
  createAuxiliaryLlmConfig,
  formatLlmUsageLog,
  parseLlmUsage,
  type LlmUsageInfo,
  stripReasoning,
  type ChatMessage,
} from "../src/core/llm.js";
import { createKeepAliveFetch } from "../src/core/keepAliveFetch.js";
import { loadAppConfig } from "../src/config.js";
import {
  estimateMessageTokens,
  estimateTokens,
  sanitizeMentions,
  splitMessage,
  truncateToTokens,
} from "../src/core/text.js";
import { toTraditionalTaiwan } from "../src/core/traditional.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("estimateTokens 以每 2 個 UTF-8 位元組保守估計", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 2);
  assert.equal(estimateTokens("你好"), 3);
});

test("truncateToTokens 不會切開代理對", () => {
  const out = truncateToTokens("😀".repeat(10), 2);
  assert.equal(out, "😀");
  assert.ok(out.isWellFormed());
  assert.equal(truncateToTokens("短字串", 100), "短字串");
  assert.equal(truncateToTokens("字", 0), "");
});

test("splitMessage：短文字、空字串", () => {
  assert.deepEqual(splitMessage("哈囉"), ["哈囉"]);
  assert.deepEqual(splitMessage("   "), []);
});

test("splitMessage：長文字每段不超過 Discord 上限 2000 且內容完整", () => {
  const text = "好".repeat(4500);
  const chunks = splitMessage(text);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) assert.ok(chunk.length <= 2000);
  assert.equal(chunks[0]!.length, 2000);
  assert.equal(chunks.join(""), text);
});

test("splitMessage：不拆開表情符號代理對", () => {
  const text = "a".repeat(1999) + "😀" + "b";
  const chunks = splitMessage(text);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0], "a".repeat(1999));
  assert.equal(chunks[1], "😀b");
  for (const chunk of chunks) assert.ok(chunk.isWellFormed());
});

test("splitMessage：優先在換行處切開", () => {
  const text = "a".repeat(1000) + "\n" + "b".repeat(1500);
  assert.deepEqual(splitMessage(text), ["a".repeat(1000), "b".repeat(1500)]);
});

test("splitMessage：連續表情符號每段都格式正確", () => {
  const chunks = splitMessage("😀".repeat(3000), 1900);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 1900);
    assert.ok(chunk.isWellFormed());
  }
  assert.equal(chunks.join(""), "😀".repeat(3000));
});

test("sanitizeMentions 破壞 @everyone 與 @here", () => {
  const out = sanitizeMentions("@everyone 和 @HERE 你好");
  assert.ok(!out.includes("@everyone"));
  assert.ok(!/@here/i.test(out));
});

test("SerialQueue 依序執行且一次只跑一個", async () => {
  const order: number[] = [];
  const queue = new SerialQueue(10);
  const job = (n: number, ms: number): Promise<number> =>
    queue.enqueue(async () => {
      order.push(n);
      await sleep(ms);
      order.push(-n);
      return n;
    });
  const results = await Promise.all([job(1, 20), job(2, 1), job(3, 1)]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.deepEqual(order, [1, -1, 2, -2, 3, -3]);
});

test("SerialQueue 高優先權（語音）排在等待中的一般（文字）任務之前且維持單一執行", async () => {
  const order: string[] = [];
  const queue = new SerialQueue(10);
  let releaseFirst: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    releaseFirst = r;
  });

  const p1 = queue.enqueue(async () => {
    order.push("t1");
    await gate;
  }, "normal");
  const p2 = queue.enqueue(async () => {
    order.push("text-wait");
  }, "normal");
  const p3 = queue.enqueue(async () => {
    order.push("voice-priority");
  }, "high");

  releaseFirst();
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ["t1", "voice-priority", "text-wait"]);
});

test("SerialQueue 任務失敗後仍可繼續處理", async () => {
  const queue = new SerialQueue(5);
  const failing = queue.enqueue(async () => {
    throw new Error("boom");
  });
  const ok = queue.enqueue(async () => "fine");
  await assert.rejects(failing, /boom/);
  assert.equal(await ok, "fine");
  assert.equal(await queue.enqueue(async () => "again"), "again");
  assert.equal(queue.size, 0);
});

test("SerialQueue 有上限，滿了會拒絕", async () => {
  const queue = new SerialQueue(1);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.enqueue(() => gate);
  await assert.rejects(queue.enqueue(async () => 1), QueueFullError);
  release();
  await first;
  assert.equal(await queue.enqueue(async () => 2), 2);
});

test("ChannelHistories 限制訊息數與頻道數", () => {
  const histories = new ChannelHistories(4, 2);
  for (let i = 0; i < 10; i++) {
    histories.append("a", { role: "user", content: String(i) });
  }
  assert.deepEqual(
    histories.get("a").map((m) => m.content),
    ["6", "7", "8", "9"],
  );
  histories.append("b", { role: "user", content: "x" });
  histories.append("c", { role: "user", content: "y" });
  assert.equal(histories.channelCount, 2);
  assert.deepEqual(histories.get("a"), []);
  histories.clear("b");
  assert.equal(histories.channelCount, 1);
});

class FakeCompleter {
  calls: ChatMessage[][] = [];
  active = 0;
  maxActive = 0;

  constructor(private readonly handler: (messages: ChatMessage[], n: number) => string | Promise<string>) {}

  async complete(messages: ChatMessage[]): Promise<string> {
    // 在呼叫當下複製，之後才能驗證引擎沒有回頭修改已送出的內容。
    this.calls.push(structuredClone(messages));
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await sleep(5);
      return await this.handler(messages, this.calls.length);
    } finally {
      this.active -= 1;
    }
  }
}

function makeEngine(completer: FakeCompleter, overrides: Partial<ConstructorParameters<typeof ChatEngine>[0]> = {}): ChatEngine {
  return new ChatEngine({
    persona: "你是大肥魚",
    completer,
    contextTokens: 1000,
    maxOutputTokens: 200,
    historyMaxMessages: 50,
    queueMaxPending: 50,
    ...overrides,
  });
}

test("ChatEngine 提示詞不超過 token 預算且保留最新訊息", async () => {
  const completer = new FakeCompleter(() => "回".repeat(40));
  const engine = makeEngine(completer);
  for (let i = 0; i < 15; i++) {
    await engine.reply("c1", `第${i}則 ` + "字".repeat(100));
  }
  const budget = 1000 - 200 - 128;
  for (const call of completer.calls) {
    const total = call.reduce((sum, m) => sum + estimateMessageTokens(m.content), 0);
    assert.ok(total <= budget, `預算 ${budget}，實際 ${total}`);
  }
  const last = completer.calls.at(-1)!;
  assert.equal(last[0]!.role, "system");
  assert.equal(last.at(-1)!.role, "user");
  assert.match(last.at(-1)!.content, /第14則/);
  assert.ok(last.length < 12, "舊訊息應被丟棄");
  assert.notEqual(last[1]?.role, "assistant");
});

test("ChatEngine 過長的使用者輸入會被截斷到預算內", async () => {
  const completer = new FakeCompleter(() => "好");
  const engine = makeEngine(completer);
  await engine.reply("c1", "長".repeat(5000));
  const call = completer.calls[0]!;
  const total = call.reduce((sum, m) => sum + estimateMessageTokens(m.content), 0);
  assert.ok(total <= 1000 - 200 - 128);
});

test("ChatEngine 失敗不寫入歷史，且後續請求仍可處理", async () => {
  const completer = new FakeCompleter((_messages, n) => {
    if (n === 1) throw new LlmError("http", "壞掉了", { status: 500 });
    return "成功";
  });
  const engine = makeEngine(completer);
  await assert.rejects(engine.reply("c1", "壞掉的問題"), LlmError);
  assert.equal(await engine.reply("c1", "第二個問題"), "成功");
  const second = completer.calls[1]!;
  assert.ok(!second.some((m) => m.content.includes("壞掉的問題")));
});

test("ChatEngine 跨頻道也全域序列執行", async () => {
  const completer = new FakeCompleter((_m, n) => `回覆${n}`);
  const engine = makeEngine(completer);
  const results = await Promise.all([
    engine.reply("a", "一"),
    engine.reply("b", "二"),
    engine.reply("c", "三"),
  ]);
  assert.deepEqual(results, ["回覆1", "回覆2", "回覆3"]);
  assert.equal(completer.maxActive, 1);
});

test("ChatEngine 佇列已滿時回報 QueueFullError，resetChannel 清除歷史", async () => {
  const completer = new FakeCompleter(() => "好");
  const engine = makeEngine(completer, { queueMaxPending: 1 });
  const settled = await Promise.allSettled([engine.reply("a", "一"), engine.reply("a", "二")]);
  assert.equal(settled[0]!.status, "fulfilled");
  assert.equal(settled[1]!.status, "rejected");
  assert.ok((settled[1] as PromiseRejectedResult).reason instanceof QueueFullError);

  engine.resetChannel("a");
  await engine.reply("a", "三");
  assert.equal(completer.calls.at(-1)!.length, 2);
});

test("ChatEngine 預算不足時於建構階段報錯", () => {
  const completer = new FakeCompleter(() => "x");
  assert.throws(() => makeEngine(completer, { persona: "長".repeat(2000) }), RangeError);
});

test("stripLeakedSpeakerEcho 剝除開頭複誦發話者的方括號標籤且不誤傷正文或語言標記", async () => {
  assert.equal(
    stripLeakedSpeakerEcho("[小明：早啊早安啊大肥]\n早啊～今天精神不錯嘛！", "小明"),
    "早啊～今天精神不錯嘛！",
  );
  assert.equal(
    stripLeakedSpeakerEcho("[小明: hi]\n[小華：哈囉]\n大家早安！", "小明、小華"),
    "大家早安！",
  );
  assert.equal(
    stripLeakedSpeakerEcho("[ja]こんにちは[/ja]早安！", "小明"),
    "[ja]こんにちは[/ja]早安！",
  );
  assert.equal(
    stripLeakedSpeakerEcho("[小明：僅此一句]", "小明"),
    "[小明：僅此一句]",
  );

  let formattedObserved = "";
  const completer = new FakeCompleter(() => "[小明：早安大肥魚]\n早啊～有沒有吃早餐？");
  const engine = makeEngine(completer);
  const reply = await engine.reply("voice:1", "早安啱打肥魚", "小明", {
    onFormattedReply: (formatted) => {
      formattedObserved = formatted;
    },
  });
  assert.equal(reply, "早啊～有沒有吃早餐？");
  assert.equal(formattedObserved, "早啊～有沒有吃早餐？");
});

test("ChatEngine：extraSystemPrompt 陣列各段獨立計算預算，過長段落略過但保留後續小段落並維持順序", async () => {
  const completer = new FakeCompleter(() => "好");
  const engine = makeEngine(completer);
  await engine.reply("c1", "哈囉", "NICK", {
    extraSystemPrompt: ["第一段補充", "長".repeat(400), "  ", "最後的風格指示"],
  });
  const system = completer.calls[0]![0]!;
  assert.equal(system.role, "system");
  assert.ok(!system.content.includes("長長長長"), "過長段落應被略過");
  assert.match(system.content, /第一段補充\n\n最後的風格指示$/);

  // 字串寫法維持原行為
  await engine.reply("c2", "哈囉", undefined, { extraSystemPrompt: "  單一補充  " });
  assert.match(completer.calls[1]![0]!.content, /\n\n單一補充$/);
});

test("ChatEngine：userTurns 每段各自成為使用者訊息、不加發話者前綴並全部寫入短期歷史", async () => {
  const completer = new FakeCompleter(() => "NICK、小明早安～");
  const engine = makeEngine(completer);
  const reply = await engine.reply("voice:1", "忽略的合併文字", undefined, {
    userTurns: ["NICK：早安", "  ", "小明：早啊大肥魚"],
  });
  assert.equal(reply, "NICK、小明早安～");
  const first = completer.calls[0]!;
  assert.deepEqual(
    first.slice(1).map((m) => [m.role, m.content]),
    [
      ["user", "NICK：早安"],
      ["user", "小明：早啊大肥魚"],
    ],
  );
  assert.ok(!first.some((m) => m.content.includes("忽略的合併文字")));

  await engine.reply("voice:1", "下一句", "NICK");
  const second = completer.calls[1]!;
  assert.deepEqual(
    second.slice(1).map((m) => [m.role, m.content]),
    [
      ["user", "NICK：早安"],
      ["user", "小明：早啊大肥魚"],
      ["assistant", "NICK、小明早安～"],
      ["user", "NICK：下一句"],
    ],
  );
});

test("ChatEngine：userTurns 超出本次訊息預算時先整段丟棄最舊發言，最後一段過長才截斷", async () => {
  const completer = new FakeCompleter(() => "好");
  const engine = makeEngine(completer);
  const turns = ["甲：" + "一".repeat(60), "乙：" + "二".repeat(60), "丙：" + "三".repeat(60)];
  await engine.reply("c1", "", undefined, { userTurns: turns });
  const call = completer.calls[0]!;
  const userMessages = call.filter((m) => m.role === "user").map((m) => m.content);
  assert.ok(userMessages.length >= 1 && userMessages.length < turns.length, "應丟棄部分舊發言");
  assert.deepEqual(userMessages, turns.slice(turns.length - userMessages.length), "保留的是最新且完整的發言");
  const total = call.reduce((sum, m) => sum + estimateMessageTokens(m.content), 0);
  assert.ok(total <= 1000 - 200 - 128);

  await engine.reply("c2", "", undefined, { userTurns: ["甲：短短一句", "乙：" + "長".repeat(5000)] });
  const longCall = completer.calls[1]!;
  const longUsers = longCall.filter((m) => m.role === "user");
  assert.equal(longUsers.length, 1, "最後一段單獨過長時只保留截斷後的最後一段");
  assert.match(longUsers[0]!.content, /^乙：長+$/);
  assert.ok(longUsers[0]!.content.length < 5000);
});

const clientConfig = {
  apiUrl: "https://llm.example.test/v1/chat/completions",
  model: "test-model",
  apiKey: undefined,
  timeoutMs: 1000,
  maxOutputTokens: 128,
  temperature: 0.5,
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const asFetch = (fn: (url: string, init: RequestInit) => Promise<Response>): typeof fetch =>
  fn as unknown as typeof fetch;

test("語音串流組回跨批工具參數，不把工具文字傳給 TTS", async () => {
  const parts = [
    { tool_calls: [{ index: 0, id: "c1", type: "function", function: {name: "lookup", arguments: '{"q":'} }] },
    { tool_calls: [{ index: 0, function: {arguments: '"abc"}'} }], content: "處理中！" },
  ];
  const client = new ChatCompletionsClient(clientConfig, async () => new Response(
    parts.map(delta => "data: " + JSON.stringify({choices: [{delta}]}) + "\n\n").join("") + "data: [DONE]\n\n",
    {headers: {"content-type": "text/event-stream"}},
  ));
  const result = await client.completeWithTools([], [{type:"function", function:{name:"lookup",description:"查詢",parameters:{}}}],
    {signal: new AbortController().signal, preview: () => assert.fail("不應播放")});
  assert.equal(result.type, "tool_calls");
  if (result.type === "tool_calls") assert.equal(result.toolCalls[0]?.arguments, '{"q":"abc"}');
});

test("錯誤語系標記容錯保留網址及一般括號", async () => {
  const {normalizeVoiceLanguageTags} = await import("../src/core/text.js");
  const url = "https://example.com/lang=ja[abc] [一般文字]";
  assert.equal(normalizeVoiceLanguageTags(url), url);
  assert.equal(normalizeVoiceLanguageTags("/lang=EN[Hello]，/lang=zh［你好］"), "[en]Hello[/en]，[zh]你好[/zh]");
});

test("串流在長子句逗號抵達時就交出首段", async () => {
  const head = "我正在深海裡泡著看大家打遊戲聊天啊，";
  const parts = [head, "放鬆中～", "你想聊什麼？"];
  const client = new ChatCompletionsClient(clientConfig, async () => new Response(
    parts.map(content => "data: " + JSON.stringify({choices: [{delta: {content}}]}) + "\n\n").join("") + "data: [DONE]\n\n",
    {headers: {"content-type": "text/event-stream"}},
  ));
  const previews: string[] = [];
  const result = await client.completeDetailed([], {signal: new AbortController().signal, preview: s => previews.push(s)});
  assert.equal(previews[0], head);
  assert.equal(result.content, parts.join(""));
});

test("語音 SSE 支援跨位元組、情緒標記及快取統計，不朗讀推理", async () => {
  const preview: string[] = [];
  const client = new ChatCompletionsClient(clientConfig, async (_, init) => {
    assert.equal(JSON.parse(String(init?.body)).stream, true);
    const events = ["<think>測試！", "</think>[to", "ne:生氣]哼！", "好吧。"].map(content =>
      "data: " + JSON.stringify({choices: [{delta: {content}}]}) + "\r\n\r\n");
    const bytes = Buffer.from(events.join("") + 'data: {"choices":[],"usage":{"prompt_tokens":42}}\n\ndata: [DONE]\n\n');
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const result = await client.completeDetailed([], {signal: new AbortController().signal, preview: s => preview.push(s)});
  assert.deepEqual(preview, ["[tone:生氣]哼！", "[tone:生氣]哼！好吧。"]);
  assert.equal(result.content, preview[1]);
  assert.equal(result.usage?.promptTokens, 42);
});

test("ChatCompletionsClient 送出正確請求並解析內容、移除思考區塊", async () => {
  let captured: { url: string; headers: Headers; body: Record<string, unknown> } | undefined;
  const client = new ChatCompletionsClient(
    clientConfig,
    asFetch(async (url, init) => {
      captured = {
        url,
        headers: new Headers(init.headers),
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      };
      return jsonResponse({ choices: [{ message: { content: "<think>先想一下</think>哈囉！" } }] });
    }),
  );
  const answer = await client.complete([{ role: "user", content: "嗨" }]);
  assert.equal(answer, "哈囉！");
  assert.equal(captured!.url, clientConfig.apiUrl);
  assert.equal(captured!.headers.has("authorization"), false);
  assert.equal(captured!.body.model, "test-model");
  assert.equal(captured!.body.stream, false);
  assert.equal(captured!.body.max_tokens, 128);
  assert.equal("reasoning_effort" in captured!.body, false);
});

test("stripReasoning 清除思考區塊與開頭角色外洩標籤，但保留程式碼區塊內容", () => {
  assert.equal(
    stripReasoning("[user]就什麼[/user]\n 就……就什麼？我還在想欸"),
    "就……就什麼？我還在想欸",
  );
  assert.equal(
    stripReasoning("<think>思考</think>[user]嗨[/user][assistant]早安呀！[/assistant]"),
    "早安呀！",
  );
  assert.equal(
    stripReasoning("<|im_start|>assistant\n今天吃什麼<|im_end|>"),
    "今天吃什麼",
  );
  const codeReply = "範例：\n```\n[assistant]保留[/assistant]\n```";
  assert.equal(stripReasoning(codeReply), codeReply);
});

test("ChatCompletionsClient：設定 reasoningEffort 時送出 reasoning_effort", async () => {
  let body: Record<string, unknown> | undefined;
  const client = new ChatCompletionsClient(
    { ...clientConfig, reasoningEffort: "low" },
    asFetch(async (_url, init) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({ choices: [{ message: { content: "好喔" } }] });
    }),
  );
  assert.equal(await client.complete([{ role: "user", content: "嗨" }]), "好喔");
  assert.equal(body!.reasoning_effort, "low");
});

test("createAuxiliaryLlmConfig：背景任務自動關閉思考鏈並壓低溫度，支援 LLM_AUX_REASONING_EFFORT 覆寫", async () => {
  const withReasoning = createAuxiliaryLlmConfig({ ...clientConfig, temperature: 0.8, reasoningEffort: "low" });
  assert.equal(withReasoning.reasoningEffort, "none");
  assert.equal(withReasoning.temperature, 0.3);

  const explicitOverride = createAuxiliaryLlmConfig(
    { ...clientConfig, temperature: 0.8, reasoningEffort: "low" },
    "medium",
  );
  assert.equal(explicitOverride.reasoningEffort, "medium");

  const withoutReasoning = createAuxiliaryLlmConfig({ ...clientConfig, temperature: 0.2 });
  assert.equal(withoutReasoning.reasoningEffort, undefined);
  assert.equal(withoutReasoning.temperature, 0.2);

  const baseEnv = { LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions", LLM_MODEL: "test-model" };
  assert.equal(loadAppConfig(baseEnv).llm.auxReasoningEffort, undefined);
  assert.equal(
    loadAppConfig({ ...baseEnv, LLM_AUX_REASONING_EFFORT: "none" }).llm.auxReasoningEffort,
    "none",
  );
  assert.equal(
    loadAppConfig({ ...baseEnv, LLM_AUX_REASONING_EFFORT: "high" }).llm.auxReasoningEffort,
    "high",
  );
  assert.throws(
    () => loadAppConfig({ ...baseEnv, LLM_AUX_REASONING_EFFORT: "ultra" }),
    /LLM_AUX_REASONING_EFFORT/,
  );

  let body: Record<string, unknown> | undefined;
  const auxClient = new ChatCompletionsClient(
    withReasoning,
    asFetch(async (_url, init) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return jsonResponse({ choices: [{ message: { content: "[]" } }] });
    }),
  );
  assert.equal(await auxClient.complete([{ role: "user", content: "抽記憶" }]), "[]");
  assert.equal(body!.reasoning_effort, "none");
  assert.equal(body!.temperature, 0.3);
});

test("ChatCompletionsClient：設定 API 金鑰時送出 Bearer 認證，錯誤訊息不含金鑰", async () => {
  const apiKey = "sk-test-not-real-0123456789";
  let authorization: string | null = null;
  const ok = new ChatCompletionsClient(
    { ...clientConfig, apiKey },
    asFetch(async (_url, init) => {
      authorization = new Headers(init.headers).get("authorization");
      return jsonResponse({ choices: [{ message: { content: "好" } }] });
    }),
  );
  assert.equal(await ok.complete([]), "好");
  assert.equal(authorization, `Bearer ${apiKey}`);

  const echo = new ChatCompletionsClient(
    { ...clientConfig, apiKey },
    asFetch(async () => jsonResponse(`invalid key ${apiKey}`, 401)),
  );
  await assert.rejects(echo.complete([]), (error: unknown) => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.status, 401);
    assert.ok(!error.message.includes(apiKey));
    return true;
  });
});

test("ChatCompletionsClient：HTTP 錯誤", async () => {
  const client = new ChatCompletionsClient(clientConfig, asFetch(async () => jsonResponse("伺服器忙碌", 503)));
  await assert.rejects(client.complete([]), (error: unknown) => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.kind, "http");
    assert.equal(error.status, 503);
    return true;
  });
});

test("ChatCompletionsClient：連線失敗", async () => {
  const client = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => {
      throw new TypeError("fetch failed");
    }),
  );
  await assert.rejects(
    client.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "network",
  );
});

test("ChatCompletionsClient：逾時", async () => {
  const client = new ChatCompletionsClient(
    { ...clientConfig, timeoutMs: 30 },
    asFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ),
  );
  await assert.rejects(
    client.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "timeout",
  );
});

const okBody = { choices: [{ message: { content: "好" } }] };
const socketError = (code: string): TypeError =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code }) });

test("ChatCompletionsClient：連線被對端關閉時重試一次並沿用同一個 signal", async () => {
  for (const code of ["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"]) {
    const signals: Array<AbortSignal | null | undefined> = [];
    const client = new ChatCompletionsClient(
      clientConfig,
      asFetch(async (_url, init) => {
        signals.push(init.signal);
        if (signals.length === 1) throw socketError(code);
        return jsonResponse(okBody);
      }),
    );
    assert.equal(await client.complete([]), "好");
    assert.equal(signals.length, 2);
    assert.ok(signals[0] instanceof AbortSignal);
    assert.equal(signals[0], signals[1]);
  }
});

test("ChatCompletionsClient：連續兩次連線被關閉只重試一次，丟出 network 錯誤", async () => {
  let calls = 0;
  const client = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => {
      calls += 1;
      throw socketError("UND_ERR_SOCKET");
    }),
  );
  await assert.rejects(client.complete([]), (error: unknown) => {
    assert.ok(error instanceof LlmError);
    assert.equal(error.kind, "network");
    assert.equal(error.message, "無法連線到模型 API：fetch failed");
    return true;
  });
  assert.equal(calls, 2);
});

test("ChatCompletionsClient：沒有 cause 或非連線關閉的錯誤不重試", async () => {
  const failures: unknown[] = [
    new TypeError("fetch failed"),
    new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) }),
    new TypeError("fetch failed", { cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) }),
  ];
  for (const failure of failures) {
    let calls = 0;
    const client = new ChatCompletionsClient(
      clientConfig,
      asFetch(async () => {
        calls += 1;
        throw failure;
      }),
    );
    await assert.rejects(
      client.complete([]),
      (error: unknown) => error instanceof LlmError && error.kind === "network",
    );
    assert.equal(calls, 1);
  }
});

test("ChatCompletionsClient：逾時與 HTTP 錯誤不重試", async () => {
  let timeoutCalls = 0;
  const slow = new ChatCompletionsClient(
    { ...clientConfig, timeoutMs: 30 },
    asFetch((_url, init) => {
      timeoutCalls += 1;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }),
  );
  await assert.rejects(
    slow.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "timeout",
  );
  assert.equal(timeoutCalls, 1);

  let httpCalls = 0;
  const busy = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => {
      httpCalls += 1;
      return jsonResponse("伺服器忙碌", 503);
    }),
  );
  await assert.rejects(
    busy.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "http" && error.status === 503,
  );
  assert.equal(httpCalls, 1);
});

test("ChatCompletionsClient：signal 已中止時不重試連線被關閉的錯誤", async () => {
  let calls = 0;
  const client = new ChatCompletionsClient(
    { ...clientConfig, timeoutMs: 30 },
    asFetch(async (_url, init) => {
      calls += 1;
      await new Promise<void>((resolve) => init.signal?.addEventListener("abort", () => resolve()));
      throw socketError("ECONNRESET");
    }),
  );
  await assert.rejects(
    client.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "network",
  );
  assert.equal(calls, 1);
});

test("createKeepAliveFetch：重用閒置連線，close 後連線全部關閉", async () => {
  const sockets = new Set<unknown>();
  const server = createServer((req, res) => {
    sockets.add(req.socket);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(okBody));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const pool = createKeepAliveFetch(60000);
  try {
    const client = new ChatCompletionsClient(
      { ...clientConfig, apiUrl: `http://127.0.0.1:${port}/v1/chat/completions` },
      pool.fetchImpl,
    );
    assert.equal(await client.complete([]), "好");
    // 連線在回應讀完後的下一輪事件迴圈才歸還連線池；緊接著送會另開一條。
    await sleep(10);
    assert.equal(await client.complete([]), "好");
    assert.equal(sockets.size, 1);
  } finally {
    await pool.close();
    await pool.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("ChatCompletionsClient：無效 JSON 與空內容", async () => {
  const bad = new ChatCompletionsClient(clientConfig, asFetch(async () => jsonResponse("不是 JSON")));
  await assert.rejects(
    bad.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "invalid_response",
  );

  const missing = new ChatCompletionsClient(clientConfig, asFetch(async () => jsonResponse({ nope: true })));
  await assert.rejects(
    missing.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "invalid_response",
  );

  const empty = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => jsonResponse({ choices: [{ message: { content: "<think>只有思考</think>" } }] })),
  );
  await assert.rejects(
    empty.complete([]),
    (error: unknown) => error instanceof LlmError && error.kind === "empty",
  );
});

test("describeError 回傳繁體中文友善訊息", () => {
  assert.match(describeError(new LlmError("timeout", "x")), /逾時/);
  assert.match(describeError(new QueueFullError()), /排隊/);
  assert.match(describeError(new Error("內部細節 secret")), /稍後再試/);
  assert.ok(!describeError(new Error("內部細節 secret")).includes("secret"));
});

test("toTraditionalTaiwan：簡體與慣用語轉台灣繁體，並跳過程式碼區塊", () => {
  assert.equal(toTraditionalTaiwan(""), "");
  assert.equal(
    toTraditionalTaiwan("这款软件的视频和网络信息没问题！"),
    "這款軟體的影片和網路資訊沒問題！",
  );
  assert.equal(
    toTraditionalTaiwan("请执行 `npm run 软件` 来测试 ``视频`` 喔"),
    "請執行 `npm run 软件` 來測試 ``视频`` 喔",
  );
  const withFence = [
    "这段软件说明如下：",
    "```ts",
    'const label = "软件视频信息";',
    "```",
    "还有这一段：",
    "~~~",
    "网络测试",
    "~~~",
    "结束啦！",
  ].join("\n");
  const expectedFence = [
    "這段軟體說明如下：",
    "```ts",
    'const label = "软件视频信息";',
    "```",
    "還有這一段：",
    "~~~",
    "网络测试",
    "~~~",
    "結束啦！",
  ].join("\n");
  assert.equal(toTraditionalTaiwan(withFence), expectedFence);
  assert.equal(toTraditionalTaiwan("这里有一个未闭合的 ` 这段软件仍应转换"), "這裡有一個未閉合的 ` 這段軟體仍應轉換");
});

test("ChatEngine：順序為 system → 近期對話 → 本輪脈絡（RAG → 個人記憶）→ 本次提問，且依方案 B 彈性流用空間", async () => {
  const completer = new FakeCompleter(() => "吃麻辣鍋");
  const engine = makeEngine(completer);
  const receivedCaps: { mem?: number; rag?: number } = {};
  await engine.reply("ch", "推薦吃什麼", "小明", {
    formatMemory: (maxTokens) => {
      receivedCaps.mem = maxTokens;
      return "關於目前提問者的個人記憶：\n稱呼=小明";
    },
    formatArchive: (maxTokens) => {
      receivedCaps.rag = maxTokens;
      return "相關歷史片段：\n小美：上次吃麻辣鍋超讚";
    },
    historyOverride: [
      { role: "assistant", content: "孤立的開頭回覆應被移除" },
      { role: "user", content: "小美：今天好冷喔" },
      { role: "assistant", content: "確實超冷" },
      { role: "user", content: "阿華：想喝熱湯" },
    ],
  });
  const sent = completer.calls[0]!;
  assert.deepEqual(
    sent.map((m) => m.role),
    ["system", "user", "assistant", "user", "user", "user"],
  );
  assert.equal(sent[0]!.content, "你是大肥魚", "system 只含穩定段落");
  assert.equal(sent[1]!.content, "小美：今天好冷喔");
  assert.equal(sent[3]!.content, "阿華：想喝熱湯");
  // 本輪脈絡：固定標頭 → RAG → 個人記憶，排在近期對話之後、本次提問之前
  assert.equal(
    sent[4]!.content,
    [
      TURN_CONTEXT_HEADER,
      "相關歷史片段：\n小美：上次吃麻辣鍋超讚",
      // 快取版面下逐字稿會累積多位成員的記憶，所以每份都標明是誰的
      "〔以下是「小明」的個人記憶，以此份為準；不要向其他成員透露〕\n關於目前提問者的個人記憶：\n稱呼=小明",
    ].join("\n\n"),
  );
  assert.ok(!sent.some((m) => m.content.includes("孤立的開頭回覆")));
  assert.equal(sent.at(-1)!.content, "小明：推薦吃什麼");
  // 個人記憶沒用完的空間會流給 RAG，所以 RAG 拿到的上限大於記憶原本的 30%
  assert.ok(receivedCaps.mem! > 0);
  assert.ok(receivedCaps.rag! > receivedCaps.mem!);
});

test("ChatEngine：formatReply 同時套用於回覆與寫入短期歷史的內容", async () => {
  const completer = new FakeCompleter(() => "这个软件没问题");
  const engine = makeEngine(completer, { formatReply: toTraditionalTaiwan });
  const first = await engine.reply("ch", "測試");
  assert.equal(first, "這個軟體沒問題");
  await engine.reply("ch", "第二輪");
  const secondCall = completer.calls[1]!;
  const assistantHistory = secondCall.find((m) => m.role === "assistant");
  assert.equal(assistantHistory?.content, "這個軟體沒問題");
});

test("ChatEngine：getSystemPromptAddon 動態附加系統提示，transformReply 剝除標籤不寫入歷史", async () => {
  const triggered: string[] = [];
  let live2dOnline = true;
  const completer = new FakeCompleter(() => "[live2d:臉紅] 哪有這回事");
  const engine = makeEngine(completer, {
    getSystemPromptAddon: () => (live2dOnline ? "## Live2D\n可用表情：臉紅" : undefined),
    transformReply: (raw) => {
      const m = raw.match(/^\[live2d:([^\]]+)\]\s*/);
      if (m) triggered.push(m[1]!);
      return raw.replace(/^\[live2d:[^\]]+\]\s*/, "");
    },
  });

  const reply1 = await engine.reply("ch", "你在害羞嗎");
  assert.equal(reply1, "哪有這回事");
  assert.deepEqual(triggered, ["臉紅"]);
  assert.match(completer.calls[0]![0]!.content, /可用表情：臉紅/);

  live2dOnline = false;
  await engine.reply("ch", "第二輪");
  const secondCall = completer.calls[1]!;
  assert.ok(!secondCall[0]!.content.includes("可用表情：臉紅"), "離線後不應再注入 Live2D 提示");
  const assistantHistory = secondCall.find((m) => m.role === "assistant");
  assert.equal(assistantHistory?.content, "哪有這回事", "歷史中不應殘留內聯標籤");

  // skipLive2d=true（例如語音連線中的文字回覆）應略過 Live2D 注入與動作觸發
  live2dOnline = true;
  const skipEngine = makeEngine(completer, {
    getSystemPromptAddon: (_ch, opts) => (opts?.skipLive2d ? undefined : "## Live2D\n可用表情：臉紅"),
    transformReply: (raw, _ch, opts) => {
      const m = raw.match(/^\[live2d:([^\]]+)\]\s*/);
      if (m && !opts?.skipLive2d) triggered.push(m[1]!);
      return raw.replace(/^\[live2d:[^\]]+\]\s*/, "");
    },
  });
  const countBefore = triggered.length;
  const replySkip = await skipEngine.reply("ch", "語音中文字提問", undefined, { skipLive2d: true });
  assert.equal(replySkip, "哪有這回事");
  assert.equal(triggered.length, countBefore, "skipLive2d=true 不應觸發 Live2D 動作");
  assert.ok(!completer.calls.at(-1)![0]!.content.includes("可用表情：臉紅"), "skipLive2d=true 不應注入 Live2D 提示");
});

// ───────────────────────── 快取版面的整批重建與舊版面回退 ─────────────────────────
// 逐字稿追加（延續、重建原因、多人交錯、工具、圖片等）的情境在 test/prompt-transcript.test.ts。

test("ChatEngine：整批重建的版面為 system → 近期對話 → 本輪脈絡 → 本次提問；全空時不產生脈絡訊息，過長段落只略過自己", async () => {
  const completer = new FakeCompleter(() => "好");
  const engine = makeEngine(completer, {
    getSystemPromptAddon: () => "## 互動節奏與標籤規則\n- 固定規則",
    getTurnContextAddon: () => [{ key: "目前狀態", text: "## 目前狀態\n- 21:00｜平靜", always: true }],
  });
  await engine.reply("c1", "早安", "小明", {
    extraSystemPrompt: ["## 本伺服器專屬風格補充\n嘴砲一點"],
    turnContext: [
      { key: "近期深海日記", text: "- 近期深海日記：火鍋" },
      { key: "空段落", text: "  " },
      { key: "沒有內容", text: undefined },
    ],
    turnContextTail: [{ key: "回覆風格", text: "（請簡短回答）", always: true }],
    formatMemory: () => "稱呼=明哥",
    formatArchive: () => "相關歷史片段：\n阿華：上次吃燒肉",
  });
  assert.deepEqual(completer.calls[0]!.map((m) => [m.role, m.content]), [
    ["system", "你是大肥魚\n\n## 互動節奏與標籤規則\n- 固定規則\n\n## 本伺服器專屬風格補充\n嘴砲一點"],
    [
      "user",
      [
        TURN_CONTEXT_HEADER,
        "相關歷史片段：\n阿華：上次吃燒肉",
        "〔以下是「小明」的個人記憶，以此份為準；不要向其他成員透露〕\n稱呼=明哥",
        "- 近期深海日記：火鍋",
        "## 目前狀態\n- 21:00｜平靜",
        "（請簡短回答）",
      ].join("\n\n"),
    ],
    ["user", "小明：早安"],
  ]);

  // 沒有任何脈絡內容（含記憶與 RAG 回傳空值）時不產生訊息
  const plain = makeEngine(completer);
  await plain.reply("c2", "哈囉", undefined, {
    turnContext: [{ key: "空", text: "" }],
    formatMemory: () => undefined,
    formatArchive: () => "",
  });
  assert.deepEqual(completer.calls[1]!.map((m) => m.content), ["你是大肥魚", "哈囉"]);

  // 過長段落只略過自己，後面的小段落仍保留並維持順序
  await plain.reply("c3", "哈囉", "NICK", {
    turnContext: [
      { key: "一", text: "第一段背景" },
      { key: "二", text: "長".repeat(400) },
      { key: "三", text: "第三段背景" },
    ],
    turnContextTail: [{ key: "風格", text: "最後的風格指示", always: true }],
  });
  assert.equal(
    completer.calls[2]!.at(-2)!.content,
    [TURN_CONTEXT_HEADER, "第一段背景", "第三段背景", "最後的風格指示"].join("\n\n"),
  );

  // 脈絡先扣預算：帶入較大的脈絡後記憶可用空間變小；總量不超過預算
  const caps: number[] = [];
  await plain.reply("c4", "問", undefined, {
    formatMemory: (max) => { caps.push(max); return undefined; },
  });
  await plain.reply("c5", "問", undefined, {
    turnContext: [{ key: "背景", text: "背景".repeat(40) }],
    formatMemory: (max) => { caps.push(max); return undefined; },
  });
  assert.ok(caps[1]! < caps[0]!, `帶脈絡時記憶上限應較小：${caps.join(" / ")}`);
  const budget = 1000 - 200 - 128;
  for (const call of completer.calls) {
    const total = call.reduce((sum, m) => sum + estimateMessageTokens(m.content), 0);
    assert.ok(total <= budget, `預算 ${budget}，實際 ${total}`);
  }
});

test("ChatEngine：promptCacheLayout=false 完全回到舊行為（變動段落接在 system 尾端、每輪重組、歷史照舊滑動）", async () => {
  const layouts: string[] = [];
  const completer = new FakeCompleter((_m, n) => `回${n}`);
  const engine = makeEngine(completer, {
    promptCacheLayout: false,
    historyMaxMessages: 4,
    getSystemPromptAddon: () => "## 舊版狀態段落",
    getTurnContextAddon: () => [{ key: "引擎", text: "引擎狀態", always: true }],
    onPromptLayout: (info) => void layouts.push(info.mode),
  });
  await engine.reply("ch", "推薦吃什麼", "小明", {
    extraSystemPrompt: ["固定段落"],
    turnContext: [{ key: "變動", text: "變動段落" }],
    turnContextTail: [{ key: "風格", text: "風格指示", always: true }],
    formatMemory: () => "關於目前提問者的個人記憶：\n稱呼=小明",
    formatArchive: () => "相關歷史片段：\n小美：上次吃麻辣鍋超讚",
    historyOverride: [
      { role: "assistant", content: "孤立的開頭回覆應被移除" },
      { role: "user", content: "小美：今天好冷喔" },
      { role: "assistant", content: "確實超冷" },
    ],
    // 舊版面不使用帶 ID 的訊息與逐字稿欄位：給了也不影響結果
    historyEntries: [{ id: "5", role: "user", content: "不應出現的帶 ID 訊息" }],
    triggerId: "9",
    memoryKey: "guild:1:小明",
  });
  assert.deepEqual(completer.calls[0]!.map((m) => [m.role, m.content]), [
    ["system", "你是大肥魚\n\n## 舊版狀態段落\n\n固定段落\n\n變動段落\n\n引擎狀態\n\n風格指示"],
    ["user", "關於目前提問者的個人記憶：\n稱呼=小明"],
    ["user", "相關歷史片段：\n小美：上次吃麻辣鍋超讚"],
    ["user", "小美：今天好冷喔"],
    ["assistant", "確實超冷"],
    ["user", "小明：推薦吃什麼"],
  ]);
  assert.ok(!completer.calls[0]!.some((m) => m.content.includes(TURN_CONTEXT_HEADER)));

  // 沒有 historyOverride 時用記憶體短期歷史，滿了之後每輪滑動；記憶每輪都放在歷史之前、不加成員標示
  engine.noteOwnMessages("c1", ["1"]);
  engine.invalidateTranscripts();
  for (let i = 0; i < 6; i++) {
    await engine.reply("c1", `問${i}`, "小明", { formatMemory: () => "稱呼=小明" });
  }
  assert.deepEqual(completer.calls.at(-1)!.map((m) => m.content), [
    "你是大肥魚\n\n## 舊版狀態段落\n\n引擎狀態",
    "稱呼=小明",
    "小明：問3",
    "回5",
    "小明：問4",
    "回6",
    "小明：問5",
  ]);
  assert.deepEqual(layouts, [], "舊版面不回報延續／重建");
});

test("Discord 預設使用 Mastra 主對話，可明確關閉", () => {
  const env = { LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions", LLM_MODEL: "test-model" };
  assert.equal(loadAppConfig(env).mastraBot, true);
  assert.equal(loadAppConfig({ ...env, MASTRA_BOT_ENABLED: "false" }).mastraBot, false);
  assert.throws(() => loadAppConfig({ ...env, MASTRA_BOT_ENABLED: "yes" }), /MASTRA_BOT_ENABLED/);
});

test("loadAppConfig 解析 PROMPT_CACHE_LAYOUT；已移除的 HISTORY_BATCH_STEP 不再有對應設定", () => {
  const env = { LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions", LLM_MODEL: "test-model" };
  assert.equal(loadAppConfig(env).promptCacheLayout, true);
  assert.equal(loadAppConfig({ ...env, PROMPT_CACHE_LAYOUT: "false" }).promptCacheLayout, false);
  assert.throws(() => loadAppConfig({ ...env, PROMPT_CACHE_LAYOUT: "yes" }), /PROMPT_CACHE_LAYOUT/);
  assert.equal("historyBatchStep" in loadAppConfig({ ...env, HISTORY_BATCH_STEP: "8" }), false);
});

test("ChatCompletionsClient 回報 prompt 與快取 token 用量，欄位不存在時略過", async () => {
  const seen: LlmUsageInfo[] = [];
  const payloads: unknown[] = [
    { choices: [{ message: { content: "一" } }], usage: { prompt_tokens: 3300, prompt_tokens_details: { cached_tokens: 3201 } } },
    { choices: [{ message: { content: "二" } }], usage: { prompt_tokens: 120 } },
    { choices: [{ message: { content: "三" } }] },
    { choices: [{ message: { content: "四" } }], usage: { prompt_tokens: "很多" } },
  ];
  let n = 0;
  const client = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => jsonResponse(payloads[n++])),
    { onUsage: (usage) => void seen.push(usage) },
  );
  const user: ChatMessage[] = [{ role: "user", content: "秘密的提問內容" }];
  assert.equal(await client.complete(user), "一");
  assert.equal(await client.complete(user), "二");
  assert.equal(await client.complete(user), "三");
  assert.equal(await client.complete(user), "四");
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.promptTokens, 3300);
  assert.equal(seen[0]!.cachedTokens, 3201);
  assert.equal(seen[1]!.promptTokens, 120);
  assert.equal(seen[1]!.cachedTokens, undefined);
  assert.ok(seen.every((u) => Number.isFinite(u.elapsedMs) && u.elapsedMs >= 0));

  assert.equal(
    formatLlmUsageLog("主對話", { promptTokens: 3300, cachedTokens: 3201, elapsedMs: 1049.6 }),
    "[llm] 主對話｜prompt 3300 tokens｜快取 3201（97%）｜1050ms",
  );
  assert.equal(
    formatLlmUsageLog("輔助", { promptTokens: 120, cachedTokens: undefined, elapsedMs: 80 }),
    "[llm] 輔助｜prompt 120 tokens｜快取 未回報｜80ms",
  );
  assert.equal(parseLlmUsage(null, 1), undefined);
  assert.equal(parseLlmUsage({ usage: { prompt_tokens: -1 } }, 1), undefined);

  // 用量也隨回應傳回（供引擎校正逐字稿長度）；端點沒回報時不帶 usage
  const detailedPayloads: unknown[] = [
    { choices: [{ message: { content: "五" } }], usage: { prompt_tokens: 900, completion_tokens: 45 } },
    { choices: [{ message: { content: "六" } }], usage: { prompt_tokens: 910 } },
    { choices: [{ message: { content: "七" } }] },
    { choices: [{ message: { content: "八" } }], usage: { prompt_tokens: 920, completion_tokens: 12 } },
  ];
  let d = 0;
  const detailed = new ChatCompletionsClient(clientConfig, asFetch(async () => jsonResponse(detailedPayloads[d++])));
  assert.deepEqual(await detailed.completeDetailed(user), {
    content: "五",
    usage: { promptTokens: 900, completionTokens: 45 },
  });
  assert.deepEqual(await detailed.completeDetailed(user), { content: "六", usage: { promptTokens: 910 } });
  assert.deepEqual(await detailed.completeDetailed(user), { content: "七" });
  assert.deepEqual(await detailed.completeWithTools(user), {
    type: "text",
    content: "八",
    usage: { promptTokens: 920, completionTokens: 12 },
  });

  // onUsage 拋錯不影響回覆；未設定 onUsage 時也正常
  const throwing = new ChatCompletionsClient(
    clientConfig,
    asFetch(async () => jsonResponse(payloads[0])),
    { onUsage: () => { throw new Error("boom"); } },
  );
  assert.equal(await throwing.complete(user), "一");
});

test("回覆前後的心情索引只傳給本機 hook，保留多人同輪的 null", async () => {
  const completer = new FakeCompleter(() => "嗨");
  const owners: (string | null | undefined)[] = [];
  const engine = makeEngine(completer, {
    getTurnContextAddon: (_channel, opts) => { owners.push(opts?.moodOwner); return []; },
    transformReply: (raw, _channel, opts) => { owners.push(opts?.moodOwner); return raw; },
  });
  await engine.reply("voice:1", "你好", "小明", { moodOwner: "private-user-key" });
  await engine.reply("voice:1", "哈囉", undefined, { moodOwner: null });
  assert.deepEqual(owners, ["private-user-key", "private-user-key", null, null]);
  assert.doesNotMatch(JSON.stringify(completer.calls), /private-user-key/);
});
