import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Mastra } from "@mastra/core";
import { RequestContext } from "@mastra/core/request-context";
import { z } from "zod";
import { LibSQLStore } from "@mastra/libsql";
import { observability } from "@mastra/server/handlers";
import { deliverReaction } from "../../src/discord/reaction.js";
import { parseAndStripLivenessTags } from "../../src/discord/liveness.js";
import { ChatEngine } from "../../src/core/chat.js";
import { ChatCompletionsClient, LlmError, type ChatCompleter } from "../../src/core/llm.js";
import { readerTools } from "../../src/tools/threads-reader.js";
import { ToolRegistry } from "../../src/tools/tools.js";
import { createBotRuntime } from "../bot-runtime.mjs";
import { studioStorage } from "../trace-storage.mjs";

const config = {
  persona: "SKIP_PRIVATE_PERSONA", contextTokens: 8000, maxOutputTokens: 300,
  historyMaxMessages: 8, queueMaxPending: 10,
};

const traceResponse = z.object({ spans: z.array(z.object({
  traceId: z.string(),
  spanId: z.string().optional(), parentSpanId: z.string().nullish(), startedAt: z.unknown(),
  name: z.string(),
  metadata: z.object({ dafeiyuPreviews: z.array(z.unknown()).optional() }).passthrough().nullish(),
  spanType: z.string(),
  entityId: z.string().nullish(),
  endedAt: z.unknown(),
  input: z.object({ layout: z.string().optional() }).passthrough().nullish(),
  output: z.union([z.object({ cachedTokens: z.number().optional() }).passthrough(), z.boolean()]).nullish(),
})) });

async function setup(t: TestContext, full = false) {
  const chat = new LibSQLStore({ id: "chat", url: ":memory:" });
  const traces = new LibSQLStore({ id: "traces", url: ":memory:" });
  const storage = await studioStorage(chat, traces);
  const mastra = new Mastra({ storage, logger: false });
  const turns = await createBotRuntime(".", traces, full);
  t.after(async () => {
    await turns.close();
    await mastra.shutdown();
    await chat.close();
  });
  assert.equal(await storage.getStore("memory"), await chat.getStore("memory"));
  async function read(count: number) {
    // 用 Studio 服務的實際查詢處理器。保持 Bot 運行以驗證背景匯出。
    const context = { mastra, requestContext: new RequestContext(), abortSignal: new AbortController().signal };
    for (let i = 0; i < 60; i++) {
      const page = traceResponse.parse(await observability.LIST_TRACES_ROUTE.handler(context));
      if (page.spans.length === count && page.spans.every(s => s.endedAt)) {
        const data = await Promise.all(page.spans.map(({ traceId }) =>
          observability.GET_TRACE_ROUTE.handler({ ...context, traceId })));
        assert.doesNotMatch(JSON.stringify(data), /SKIP_PRIVATE/);
        return data.flatMap(d => traceResponse.parse(d).spans);
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail("Studio 沒有及時讀到完整的追蹤");
  }
  return { turns, read };
}

for (const full of [true, false]) {
  test("熱門話題背景更新可在 Studio 獨立查詢，遵守追蹤內容設定 " + full, async t => {
    const { turns, read } = await setup(t, full);
    const trace = turns.traceTrends!(true)!;
    const hint = { topic: "芒果季", subject: "美食", name: "小白", reason: "分享過相關貼文" } as const;
    trace.child("match", { posts: 1 })!.end({ status: "success", count: 1 }, { decisions: [hint] });
    turns.traceHints!("report", [hint]);
    turns.traceHints!("chat", [hint]);
    const step = trace.child("read", { topic: "芒果季" })!;
    step.end({ status: "success", count: 1, comments: 2 }, { text: "當季水果" });
    trace.end({ status: "success", count: 1 });
    const spans = await read(3);
    for (const tag of ["match", "report", "chat"]) {
      const item = spans.find(s => s.name === "threads.trends." + tag);
      assert.ok(item && item.output && typeof item.output === "object");
      assert.equal(item.output.count, 1);
      assert.equal(JSON.stringify(item).includes("小白"), full);
    }
    assert.equal(spans.find(s => s.name === "threads.trends.refresh")?.input?.trigger, "startup");
    const output = spans.find(s => s.name === "threads.trends.read")?.output;
    assert.ok(output && typeof output === "object");
    assert.equal(output.comments, 2);
    assert.equal(JSON.stringify(spans).includes("芒果季"), full);
    assert.equal(JSON.stringify(spans).includes("當季水果"), full);
  });

  test("背景表情辨識獨立 Trace，拼圖與描述只在開啟內容追蹤時顯示 " + full, async t => {
    const { turns, read } = await setup(t, full);
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const report = await turns.traceEmoji!(1, async preview => {
      preview("data:image/png;base64," + png, ["fish_dead"]);
      return { status: "success", results: [{ index: 1, description: "躺平", tags: ["無語"] }] };
    });
    assert.equal(report.status, "success");
    const spans = await read(1);
    const vision = spans.find(s => s.name === "discord.emoji-vision")!;
    assert.ok(vision);
    assert.equal(vision.input?.count, 1);
    assert.equal(vision.metadata?.dafeiyuPreviews?.length, full ? 1 : undefined);
    assert.ok(vision.output && typeof vision.output === "object");
    assert.equal(vision.output.recognized, 1);
    assert.equal(JSON.stringify(spans).includes("躺平"), full);
    assert.equal(JSON.stringify(spans).includes("fish_dead"), full);
    assert.ok(!JSON.stringify(spans).includes(png));
  });

  test("Discord 反應與本輪共用 Trace，內容追蹤 " + full, async t => {
    const { turns, read } = await setup(t, full);
    const engine = new ChatEngine({ ...config, persona: "測試人設", turns, completer: {
      async complete() { return "[react:😂]笑死"; },
    } });
    let emoji = "";
    const answer = await engine.reply("test", "嗨", "Nick", {
      onRawReply(raw) {
        const parsed = parseAndStripLivenessTags(raw);
        emoji = parsed.reactionEmoji ?? "";
        return parsed.text;
      },
      onFinalReply: (text, trace) => deliverReaction({
        async react() { throw Object.assign(Error("SKIP_PRIVATE"), { code: 50013 }); },
      }, emoji, true, text, trace),
    });
    assert.equal(answer, "笑死 😂");
    const spans = await read(1);
    const reactions = spans.filter(s => s.name === "discord.reaction");
    assert.equal(reactions.length, 1);
    const reaction = reactions[0]!;
    assert.ok(spans.some(s => s.spanId === reaction.parentSpanId && s.traceId === reaction.traceId));
    assert.equal(reaction.input?.emoji, full ? "😂" : undefined);
    const result = reaction.output;
    assert.ok(result && typeof result === "object");
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "missing_permissions");
    assert.equal(result.code, 50013);
    assert.equal(result.fallback, true);
    assert.equal(typeof result.ms, "number");
  });
}

test("單一 Threads 分享先預讀一次，只發一次 Seppia 請求並保留處理器追蹤", async t => {
  const { turns, read } = await setup(t);
  const registry = new ToolRegistry();
  const events: string[] = [];
  for (const tool of readerTools({ url: "http://localhost", key: "test" }, async url => {
    events.push(String(url));
    await new Promise(resolve => setTimeout(resolve, 35));
    return Response.json({ data: [{ username: "author", text: "分享測試" }] }, {
      headers: { "X-Threads-Timing": JSON.stringify([
        { stage: "parse", offset: 4, ms: 8, private: "SKIP_PRIVATE_TEXT" },
        { stage: "SKIP_PRIVATE_NAME", offset: 3, ms: 4 },
        { stage: "frames", offset: -1, ms: 10 },
      ]) },
    });
  })) registry.register(tool);
  const engine = new ChatEngine({ ...config, turns, tools: registry, completer: {
    async complete() { throw Error("unexpected"); },
    async completeWithTools(messages, defs) {
      events.push("model");
      assert.equal(defs, undefined);
      assert.equal(messages.at(-1)?.role, "tool");
      assert.match(String(messages.at(-1)?.content), /分享測試/);
      return { type: "text", content: "[curl_1]好" };
    },
  } });
  assert.equal(await engine.reply("test", "https://www.threads.com/@abc/post/code", "Nick"), "好");
  assert.deepEqual(events, ["http://localhost/threads/posts/code/conversation", "model"]);
  const spans = await read(1);
  assert.ok(spans.some(s => s.spanType === "processor_run"));
  const reader = spans.find(s => s.name === "threads.reader-http")!;
  const parse = spans.find(s => s.name === "threads.parse")!;
  assert.ok(reader && parse);
  assert.ok(reader.spanId);
  assert.equal(reader.parentSpanId, spans.find(s => s.name.includes("threads-prefetch"))?.spanId);
  assert.equal(parse.parentSpanId, reader.spanId);
  assert.equal(+new Date(parse.endedAt as string) - +new Date(parse.startedAt as string), 8);
  assert.deepEqual(parse.output, { ms: 8 });
  assert.ok(!spans.some(s => s.name === "threads.frames"));
});

function tools(onExecute = () => {}) {
  return new ToolRegistry().register({
    name: "clock",
    definition: { type: "function", function: {
      name: "clock", description: "SKIP_PRIVATE_DESCRIPTION", parameters: { type: "object" },
    } },
    async execute() { onExecute(); return "SKIP_PRIVATE_TOOL_RESULT"; },
  });
}
const call = { name: "clock", arguments: '{"value":"SKIP_PRIVATE_ARGUMENT"}', id: "SKIP_PRIVATE_CALL" };

test("文字工具往返、語音串流、快取與標記沿用相同請求，Studio 只收到統計", async t => {
  const { turns, read } = await setup(t);
  async function exercise(enabled: boolean) {
    const sent: string[] = [];
    const previews: string[] = [];
    const completer = new ChatCompletionsClient({
      apiUrl: "http://localhost", apiKey: undefined, model: "SKIP_PRIVATE_MODEL", maxOutputTokens: 300,
      temperature: 0.5, timeoutMs: 5000,
    }, async (_, init) => {
      sent.push(String(init?.body));
      const usage = { prompt_tokens: 123, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 101 } };
      if (JSON.parse(sent.at(-1)!).stream) {
        const events = ["[live2d:點頭][tone:生氣]哼！", "[ja]おはよう[/ja]"].map(content => ({ choices: [{ delta: { content } }] }));
        return new Response([...events, { usage }].map(e => "data: " + JSON.stringify(e) + "\n").join("") +
          "data: [DONE]\n", { headers: { "content-type": "text/event-stream" } });
      }
      const message = sent.length === 1 ? { content: null, tool_calls: [
        { type: "function", id: call.id, function: { name: call.name, arguments: call.arguments } },
      ] } : { content: "SKIP_PRIVATE_RESPONSE" };
      return Response.json({ choices: [{ message }], usage });
    });
    let calls = 0, actions = 0;
    const engine = new ChatEngine({ ...config, completer, tools: tools(() => { calls++; }),
      transformReply(raw) {
        if (raw.includes("[live2d:點頭]")) actions++;
        return raw.replace("[live2d:點頭]", "");
      },
      turns: enabled ? turns : undefined });
    const ch = "SKIP_PRIVATE_CHANNEL";
    const a = await engine.reply(ch, "SKIP_PRIVATE_USER");
    const b = await engine.reply(ch, "再說一次");
    let marked = "";
    const c = await engine.reply("voice:" + ch, "SKIP_PRIVATE_VOICE", undefined, {
      stream: { signal: new AbortController().signal, preview: s => previews.push(s) },
      onFormattedReply: s => { marked = s; },
    });
    assert.equal(calls, 1);
    assert.equal(sent.length, 4);
    assert.ok(previews.length);
    assert.match(marked, /生氣.*\[ja\]/);
    assert.equal(actions, 1);
    assert.doesNotMatch(c, /\[ja\]|tone|live2d/);
    return { sent, previews, a, b, c, marked };
  }
  assert.deepEqual(await exercise(true), await exercise(false));
  const spans = await read(3);
  assert.equal(spans.filter(s => s.spanType === "agent_run").length, 3);
  const generations = spans.filter(s => s.spanType === "model_generation");
  assert.equal(generations.length, 3);
  assert.ok(generations.every(s => s.name.includes("dafeiyu-seppia")));
  assert.equal(spans.filter(s => s.spanType === "model_inference").length, 4);
  assert.ok(spans.some(s => s.entityId === "clock" && s.spanType === "tool_call"));
  assert.ok(spans.some(s => s.entityId === "discord-voice"));
  assert.ok(spans.some(s => s.entityId === "discord-text" && s.input?.layout === "append"));
  assert.ok(spans.some(s => typeof s.output === "object" && s.output?.cachedTokens === 101));
});

test("端點失敗不重送、保留原錯誤，語音中斷不重跑工具或提交歷史", async t => {
  const { turns, read } = await setup(t);
  const controller = new AbortController();
  const failure = new LlmError("timeout", "SKIP_PRIVATE_ERROR");
  let count = 0, executions = 0;
  const completer: ChatCompleter = {
    async complete() { throw new Error("非預期的呼叫"); },
    async completeWithTools(messages) {
      count++;
      if (count === 1) throw failure;
      if (count === 2) return { type: "tool_calls", content: null, toolCalls: [call] };
      assert.doesNotMatch(JSON.stringify(messages), /SKIP_PRIVATE_CANCEL/);
      return { type: "text", content: "成功" };
    },
  };
  const engine = new ChatEngine({ ...config, completer, turns, tools: tools(() => {
    executions++;
    controller.abort();
  }) });
  const id = "voice:local";
  await assert.rejects(engine.reply(id, "SKIP_PRIVATE_CANCEL"), e => e === failure);
  await assert.rejects(engine.reply(id, "SKIP_PRIVATE_CANCEL", undefined, {
    stream: { signal: controller.signal, preview() {} },
  }), { name: "AbortError" });
  assert.equal(await engine.reply(id, "重新開始"), "成功");
  assert.equal(count, 3);
  assert.equal(executions, 1);
  await read(3);
});

test("Agent 多輪工具保序、每輪最多三次，額度耗盡時不重放", async t => {
  const { turns, read } = await setup(t);
  async function exercise(enabled: boolean) {
    const sent: unknown[] = [];
    const executed: number[] = [];
    let busy = false;
    const registry = tools();
    registry.register({
      name: "lookup",
      definition: { type: "function", function: {
        name: "lookup", description: "查資料", parameters: { type: "object" },
      } },
      async execute({ n }) {
        assert.equal(busy, false);
        busy = true;
        await new Promise(resolve => setTimeout(resolve, 5));
        executed.push(Number(n));
        busy = false;
        return "SKIP_PRIVATE_OUTPUT_" + n;
      },
    });
    const completer: ChatCompleter = {
      async complete() { throw new Error("非預期的呼叫"); },
      async completeWithTools(messages, definitions) {
        sent.push(structuredClone({ messages, definitions }));
        const round = sent.length;
        if (round > 3) return { type: "text", content: "完成" };
        return { type: "tool_calls", content: null,
          toolCalls: [0, 1, 2, 3].map(i => ({
            name: "lookup", id: "SKIP_PRIVATE_ID_" + i, arguments: JSON.stringify({ n: round * 10 + i }),
          })) };
      },
    };
    const engine = new ChatEngine({ ...config, completer, tools: registry,
      turns: enabled ? turns : undefined });
    assert.equal(await engine.reply("local", "查一下"), "完成");
    assert.deepEqual(executed, [10, 11, 12, 20, 21, 22]);
    assert.equal(sent.length, 4);
    return sent;
  }
  assert.deepEqual(await exercise(true), await exercise(false));
  const spans = await read(1);
  assert.equal(spans.filter(s => s.spanType === "tool_call").length, 6);
});

test("同一個 Agent 同時處理兩個頻道，未註冊的工具與參數錯誤不會觸發工具或洩漏", async t => {
  const { turns, read } = await setup(t);
  async function exercise(id: string) {
    let calls = 0, actions = 0;
    const completer: ChatCompleter = {
      async complete() { throw new Error("非預期的呼叫"); },
      async completeWithTools(messages) {
        if (++calls === 1) {
          await new Promise(resolve => setTimeout(resolve, id === "A" ? 30 : 1));
          return { type: "tool_calls", content: null, toolCalls: [
            { ...call, name: "SKIP_PRIVATE_UNKNOWN_" + id },
            { ...call, id: "bad", arguments: "{bad" },
          ] };
        }
        assert.match(JSON.stringify(messages), new RegExp("SKIP_PRIVATE_UNKNOWN_" + id));
        assert.match(String(messages.at(-1)?.content), /參數格式無效/);
        return { type: "text", content: "SKIP_PRIVATE_" + id };
      },
    };
    const engine = new ChatEngine({ ...config, completer, turns, tools: tools(() => { actions++; }) });
    const text = await engine.reply(id === "A" ? "voice:A" : "B", "測試" + id);
    assert.equal(actions, 0);
    assert.equal(calls, 2);
    return text;
  }
  assert.deepEqual(await Promise.all([exercise("A"), exercise("B")]), ["SKIP_PRIVATE_A", "SKIP_PRIVATE_B"]);
  const spans = await read(2);
  assert.equal(spans.filter(s => s.spanType === "tool_call").length, 4);
});

test("完整模式從 Studio API 可讀取每一層輸入輸出，真正的工具參數與第二輪脈絡均經遮罩", async t => {
  const { turns, read } = await setup(t, true);
  const registry = new ToolRegistry().register({
    name: "lookup", definition: { type: "function", function: {
      name: "lookup", description: "查詢天氣", parameters: { type: "object" },
    } },
    async execute() { return "晴天，token=SKIP_PRIVATE_RESULT"; },
  });
  let step = 0;
  const completer: ChatCompleter = {
    async complete() { throw new Error("不該走此路徑"); },
    async completeWithTools() {
      if (!step++) return {
        type: "tool_calls", content: null, toolCalls: [{
          name: "lookup", id: "example", arguments: '{"city":"台北","apiKey":"SKIP_PRIVATE_KEY"}',
        }],
      };
      return { type: "text", content: "[tone:生氣]今天晴天！", usage: {promptTokens:111,cachedTokens:77} };
    },
  };
  const engine = new ChatEngine({ ...config, persona: "測試人設", turns, completer, tools:registry });
  assert.equal(await engine.reply("test", "台北天氣？密碼=SKIP_PRIVATE_PASSWORD"), "今天晴天！");
  const spans = await read(1);
  for (const type of ["workflow_run","workflow_step","agent_run","model_generation","model_step","model_inference","tool_call"]) {
    const found = spans.filter(s=>s.spanType === type);
    assert.ok(found.length && found.every(s=>s.input && s.output), type);
  }
  const workflow = spans.find(s=>s.spanType === "workflow_run")!;
  assert.match(JSON.stringify(workflow.input), /台北天氣/);
  assert.deepEqual(workflow.output, { answer:"今天晴天！" });
  const tool = spans.find(s=>s.spanType === "tool_call")!;
  assert.match(JSON.stringify(tool.input), /台北/);
  assert.match(JSON.stringify(tool.output), /晴天/);
  const inference = spans.find(s=>s.spanType === "model_inference" && s.name.endsWith("1"))!;
  assert.match(JSON.stringify(inference.input), /測試人設/);
  assert.match(JSON.stringify(inference.input), /晴天/);
  assert.match(JSON.stringify(inference.output), /tone:生氣/);
});

test("遮罩本機設定、憑證、圖片位元組，保留自然語言與一般工具內容", async () => {
  const { createRedactor } = await import("../trace-content.mjs");
  const clean = createRedactor({ LLM_API_KEY: "SKIP_PRIVATE_CONFIG", RTMP_STREAM_KEY: "SKIP_PRIVATE_STREAM" });
  const link = "https://www.threads.com/@user/post/Abc";
  assert.equal(clean(link), link);
  const masked = clean({
    auth: "Bearer SKIP_PRIVATE_AUTH", url: "https://example.com/?token=SKIP_PRIVATE_QUERY",
    bot: "SKIP_PRIVATE_CONFIG SKIP_PRIVATE_STREAM", text: "一般遊戲內容",
    image_url: { url: "data:image/png;base64,YWJj" }, secret: "SKIP_PRIVATE_FIELD",
    file: { type: "file", mediaType: "image/jpeg", data: "SKIP_PRIVATE_BASE64" },
    path: "D:\\Repo\\SKIP_PRIVATE_PATH",
  });
  assert.doesNotMatch(JSON.stringify(masked), /SKIP_PRIVATE|YWJj/);
  assert.match(JSON.stringify(masked), /一般遊戲內容/);
  assert.match(JSON.stringify(masked), /image\/png 3 bytes/);
});
