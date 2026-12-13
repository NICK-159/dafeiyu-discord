import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ChatEngine } from "../src/core/chat.js";
import { createToolsFromConfig, ToolRegistry, createCurrentTimeTool } from "../src/tools/tools.js";
import { readerTools } from "../src/tools/threads-reader.js";
import { threadsInstructions, wantsThreads } from "../src/tools/threads-skill.js";

test("本輪明確提及 Threads 平台才啟用", () => {
  for (const s of [
    "看一下脆",
    "今天晚上有什麼脆熱門的",
    "今天晚上有甚麼脆熱門的",
    "脆上在吵什麼",
    "幫我查 thead",
    "thread 上的貼文",
    "THREADS",
    "https://www.threads.net/@u/post/abc",
    "幫我看https://threads.com/t/abc",
  ]) {
    assert.equal(wantsThreads(s), true, s);
  }
  for (const s of [
    "幫我查新聞",
    "乾脆上網搜",
    "脆皮雞排",
    "我想吃洋芋脆片",
    "Discord threads",
    "CPU threads",
    "Java thread pool",
    "<thead>",
    "https://example.org/threads",
    "https://threads.com.evil.org/x",
  ]) {
    assert.equal(wantsThreads(s), false, s);
  }
});

test("4096 預算下切換技能，無關輪次即使偽造呼叫也不能執行", async () => {
  const tools = new ToolRegistry().register(createCurrentTimeTool());
  let requests = 0;
  for (const tool of readerTools({ url: "http://127.0.0.1:8787", key: "fake" }, async (input) => {
    requests++;
    assert.equal(String(input), "http://127.0.0.1:8787/threads/search?q=test");
    return Response.json({ data: [{ text: "reader-sample" }] });
  }))
    tools.register(tool);
  const web = createToolsFromConfig({
    enabled: true,
    search: {
      provider: "tavily",
      tavilyApiKey: "fake",
      searxngUrl: undefined,
      maxResults: 4,
      timeoutMs: 1000,
    },
  })!;
  tools.register({
    name: "web_search",
    definition: web.definitions.find((t) => t.function.name === "web_search")!,
    execute: async () => "",
  });
  let active = false,
    step = 0;
  const engine = new ChatEngine({
    persona: readFileSync(new URL("../personas/dafeiyu.md", import.meta.url), "utf8"),
    contextTokens: 4096,
    maxOutputTokens: 512,
    historyMaxMessages: 6,
    queueMaxPending: 4,
    tools,
    completer: {
      async complete() {
        throw Error("unexpected");
      },
      async completeWithTools(messages, defs) {
        assert.deepEqual(
          defs?.map((d) => d.function.name),
          active ? ["get_current_time", "web_search", "threads"] : ["get_current_time", "web_search"],
        );
        assert.equal(String(messages[0]?.content).includes(threadsInstructions()), active);
        assert.equal(String(messages[0]?.content).split("## 朋友分享東西時").length, 2);
        if (step++ === 0) {
          assert.ok(!messages.some((m) => m.role === "tool" && String(m.content).includes("reader-sample")));
          return {
            type: "tool_calls",
            content: null,
            toolCalls: [{ id: "x", name: "threads", arguments: '{"action":"search","value":"test"}' }],
          };
        }
        assert.equal(String(messages.at(-1)?.content).includes("reader-sample"), active);
        return { type: "text", content: "完成" };
      },
    },
  });
  for (const text of ["早安", "幫我查脆上最新消息", "今天幾號"]) {
    active = text.includes("脆");
    step = 0;
    await engine.reply("one", text, "Threads", {
      historyEntries: [],
      turnContext: [{ key: "topic", text: "脆上" }],
    });
    assert.equal(step, 2);
  }
  assert.equal(requests, 1);
});

test("貼文預設一次讀取原文與十則留言，明確只看原文時不查留言", async () => {
  const urls: string[] = [];
  const registry = new ToolRegistry();
  const data = [{ level: "post", text: "原文" }, ...Array.from({ length: 12 }, (_, id) => ({
    level: id ? "nested" : "reply", id: String(id), username: "user", text: "回應", groupId: id ? "0" : undefined,
  }))];
  for (const tool of readerTools({ url: "http://localhost", key: "test" }, async url => {
    urls.push(String(url));
    return Response.json({ data: String(url).endsWith("/conversation") ? data : data.slice(0, 1) });
  })) registry.register(tool);
  const turn = registry.forTurn("https://www.threads.com/@user/post/abc");
  assert.equal(turn.sharedLink, true);
  const summary = registry.forTurn("請摘要 https://www.threads.com/@user/post/abc");
  assert.equal(summary.sharedLink, false);
  assert.equal(turn.instructions, summary.instructions);
  assert.equal(turn.instructions, threadsInstructions());
  assert.match(turn.instructions, /分享者未必是作者/);
  assert.doesNotMatch(turn.instructions, /大肥魚|嘴饞|接梗|只回一句|限30字/);
  const run = (action: string) => turn.execute({
    id: "1", name: "threads", arguments: JSON.stringify({ action, value: "abc" }),
  }, 4096);
  const result = await run("post");
  assert.match(result, /原文/);
  assert.doesNotMatch(result, /接梗|朋友只分享|點評留言/);
  assert.equal(result.match(/回應/g)?.length, 10);
  assert.match(result, /回#1/);
  assert.doesNotMatch(await run("original"), /回應/);
  assert.deepEqual(urls, ["http://localhost/threads/posts/abc/conversation", "http://localhost/threads/posts/abc"]);
});

test("單貼連結才標示舊問題為群聊背景，不改動原始歷史", async () => {
  const tools = new ToolRegistry();
  for (const tool of readerTools({ url: "http://localhost", key: "test" })) tools.register(tool);
  tools.register(createCurrentTimeTool());
  const historyEntries = [{ id: "100", role: "user" as const, content: "小明：明天來得及嗎？" }];
  const seen: string[] = [];
  const engine = new ChatEngine({
    persona: "test", tools, contextTokens: 8192, maxOutputTokens: 512, historyMaxMessages: 6, queueMaxPending: 4,
    completer: {
      async complete() { throw Error("unexpected"); },
      async completeWithTools(messages) {
        seen.push(String(messages.find(m => String(m.content).includes("小明"))?.content));
        return { type: "text", content: "好" };
      },
    },
  });
  const link = "https://www.threads.com/@user/post/abc";
  for (const text of [link, "請摘要 " + link, "你好"]) {
    await engine.reply(text, text, "NICK", { historyEntries, triggerId: "101" });
  }
  const original = "小明：明天來得及嗎？";
  assert.deepEqual(seen, ["【先前群聊，僅供參考，不需回答】" + original, original, original]);
  assert.equal(historyEntries[0]?.content, original);
});

test("官方搜尋模式也按需開放，拒絕未提供的操作", async () => {
  const registry = createToolsFromConfig({
    enabled: true,
    search: null,
    threads: { accessToken: "fake", maxResults: 4, timeoutMs: 1500 },
  })!;
  assert.deepEqual(registry.forTurn("一般聊天").names, ["get_current_time"]);
  const turn = registry.forTurn("Threads");
  assert.deepEqual(turn.names, ["get_current_time", "threads"]);
  for (const action of ["publish", "follow", "feed", "post", "__proto__"]) {
    assert.match(
      await turn.execute({ id: "1", name: "threads", arguments: JSON.stringify({ action }) }, 256),
      /不支援/,
    );
  }
});
