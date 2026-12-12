import assert from "node:assert/strict";
import test from "node:test";
import { loadAppConfig } from "../src/config.js";
import { createToolsFromConfig } from "../src/tools/tools.js";
import { ThreadsSearchProvider } from "../src/tools/threads-search.js";
import { createWebSearchTool } from "../src/tools/web-search.js";

const options = { accessToken: "fake-secret", timeoutMs: 2000 };

test("Threads 可單獨啟用、與網搜並用或由總開關停用", () => {
  const env = {
    LLM_API_URL: "http://localhost:8081/v1/chat/completions",
    LLM_MODEL: "test-model",
    THREADS_ACCESS_TOKEN: options.accessToken,
  };
  const tools = (extra = {}) => createToolsFromConfig(loadAppConfig({ ...env, ...extra }).tools);
  assert.deepEqual(tools()?.names, ["get_current_time", "threads_search"]);
  assert.deepEqual(tools({ THREADS_ACCESS_TOKEN: " " })?.names, ["get_current_time"]);
  assert.equal(tools({ TOOLS_ENABLED: "false" }), null);
  assert.deepEqual(tools({ SEARCH_PROVIDER: "tavily", TAVILY_API_KEY: "fake" })?.names,
    ["get_current_time", "threads_search", "web_search"]);
});

test("只用授權標頭查詢最新貼文，限制來源及筆數", async () => {
  const post = { username: "fish", text: "晚安", permalink: "https://www.threads.com/@fish/post/abc" };
  const provider = new ThreadsSearchProvider(options, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin + url.pathname, "https://graph.threads.net/keyword_search");
    assert.equal(url.searchParams.get("q"), "台北 & 台中");
    assert.equal(url.searchParams.get("search_type"), "RECENT");
    assert.equal(url.href.includes(options.accessToken), false);
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fake-secret");
    return Response.json({ data: [{ permalink: "https://example.org" }, post, post] });
  });
  assert.deepEqual(await provider.search("台北 & 台中", 1),
    [{ title: "Threads @fish", snippet: "晚安", url: post.permalink }]);
});

test("Threads 錯誤不洩漏回應或底層例外", async () => {
  for (const fetchImpl of [
    async () => new Response(options.accessToken, { status: 401 }),
    async () => new Response(options.accessToken),
    async () => { throw new Error(options.accessToken); },
  ]) {
    const errors: string[] = [];
    const tool = createWebSearchTool(new ThreadsSearchProvider(options, fetchImpl), {
      onError: message => errors.push(message),
    });
    const result = await tool.execute({ query: "捷運" });
    assert.equal(errors.length, 1);
    assert.doesNotMatch(result + errors.join(), /fake-secret/);
  }
});
