import { createSignal } from "@mastra/core/agent";
import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { FishAgent, threadsIntegration } from "../src/threads.js";

test("Mastra 依當輪訊息載入原生技能和工具，串流和一般對話互不影響", async () => {
  const key = "x".repeat(40);
  const requests: string[] = [];
  const integration = threadsIntegration(
    resolve(import.meta.dirname, "../.."),
    {
      THREADS_READER_URL: "http://127.0.0.1:8787",
      THREADS_READER_KEY: key,
      VISION_ENABLED: "true", LLM_API_URL: "http://localhost/v1", LLM_MODEL: "test",
    },
    async (url) => {
      requests.push(String(url));
      return Response.json({ data: [{ text: "fixture", ...(String(url).endsWith("/preview") ?
        { storyboard: "/9j/AAAA", album: { total: 1, photos: [{ index: 1, dataUrl: "data:image/jpeg;base64,/9j/" }] } } : {}) }] });
    },
  )!;
  const seen: boolean[] = [];
  let previews = 0;
  const model = createOpenAICompatible({
    name: "mock",
    baseURL: "http://localhost/v1",
    fetch: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      const names = body.tools?.map((t: any) => t.function.name) ?? [];
      if (JSON.stringify(body.messages).includes("/post/abc")) {
        assert.ok(JSON.stringify(body.messages).includes("fixture"));
        assert.match(body.messages.at(-1).content[0].text, /影片六格抽樣.*無音訊/);
        assert.equal(body.messages.at(-1).content[1].image_url.url, "data:image/jpeg;base64,/9j/AAAA");
        assert.equal(body.messages.at(-1).content.at(-1).image_url.url, "data:image/jpeg;base64,/9j/");
        assert.ok(!names.includes("threads"));
        previews++;
      }
      seen.push(names.includes("threads"));
      assert.ok(!names.some((name: string) => name.startsWith("skill")));
      assert.equal(JSON.stringify(body.tools ?? []).includes("Threads 唯讀查詢"), names.includes("threads"));
      assert.ok(!JSON.stringify(body).includes(key));
      const call =
        names.includes("threads") && !body.stream && !body.messages.some((m: any) => m.role === "tool");
      const message = call
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                type: "function",
                id: "read1",
                function: { name: "threads", arguments: JSON.stringify({ action: "search", value: "test" }) },
              },
            ],
          }
        : { role: "assistant", content: "ok" };
      const data = {
        id: "mock",
        model: "test",
        created: 1,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }],
      };
      if (body.stream)
        return new Response(
          "data: " +
            JSON.stringify({ ...data, choices: [{ index: 0, delta: message, finish_reason: "stop" }] }) +
            "\n\ndata: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      return Response.json(data);
    },
  });
  const agent = new FishAgent({
    id: "fish",
    name: "fish",
    instructions: "test",
    model: model.chatModel("test"),
    ...integration,
  });
  await agent.generate("你好");
  await agent.generate("幫我查脆上有什麼");
  await agent.generate([
    { role: "user", content: "Threads" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "晚安" },
  ]);
  const streamed = await agent.stream("今天晚上有什麼脆熱門的");
  await streamed.text;
  for (const contents of ["今天脆上有甚麼熱門的", [{ type: "text" as const, text: "今天脆上有甚麼熱門的" }], "你好"]) {
    const signal = createSignal({type: "user", contents, attributes: { timeZone: "Asia/Taipei" }});
    await (await agent.stream(signal)).text;
  }
  assert.deepEqual(seen, [false, true, true, false, true, true, true, false]);
  assert.deepEqual(requests, ["http://127.0.0.1:8787/threads/search?q=test"]);
  await (await agent.stream("https://www.threads.com/@user/post/abc")).text;
  assert.equal(previews, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1], "http://127.0.0.1:8787/threads/posts/abc/preview");
});
