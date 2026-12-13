import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { loadAppConfig } from "../src/config.js";
import { readerServer, parseLookup } from "../src/threads-http.js";
import { allowedRead, canonicalPage, postContent } from "../src/threads-browser.js";
import { createToolsFromConfig } from "../src/tools/tools.js";
import { readerTools } from "../src/tools/threads-reader.js";

test("播放器提示與作者內文分開", () => {
  const error = "很抱歉，播放此影片時發生問題。";
  const result = postContent(["第一段", "第二段\n翻譯", error, "瞭解詳情"]);
  assert.equal(result.text, "第一段 第二段");
  assert.ok(result.mediaNote);
  assert.deepEqual(postContent([error]), { text: error });
});

const key = "x".repeat(40);
test("Threads 拒絕操作端點、任意網址及參數夾帶", () => {
  for (const path of [
    "posts/abc/like",
    "users/me/follow",
    "messages",
    "post",
    "posts/../login",
    "search?q=x&url=y",
    "users/%2e%2e",
    "search?q=",
    "posts/https://example.com",
    "logout",
  ]) {
    assert.equal(parseLookup("/threads/" + path), null);
  }
  const target = "https://www.threads.com/post/id";
  for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
    assert.equal(allowedRead(method, "document", new URL(target), target), false);
  }
  assert.ok(allowedRead("GET", "document", new URL(target), target));
  for (const path of ["/api/graphql", "/messages", "/logout", "/like", "/ajax/bootloader-endpoint/extra"]) {
    assert.equal(allowedRead("GET", "xhr", new URL(path, target), target), false);
  }
  const post = parseLookup("/threads/posts/id/replies")!;
  assert.ok(canonicalPage(post, "https://www.threads.com/@threads/post/id"));
  assert.ok(!canonicalPage(post, "https://www.threads.com/@threads/post/wrong"));
  assert.ok(!canonicalPage(post, "https://example.org/t/id"));
  assert.ok(!canonicalPage(post, "https://www.threads.com/t/id?follow=1"));
});

test("Threads 工具不向模型開放私人動態，金鑰不出現在定義", () => {
  const env = {
    LLM_API_URL: "http://127.0.0.1:8081",
    LLM_MODEL: "test",
    THREADS_READER_KEY: key,
    THREADS_READER_URL: "http://127.0.0.1:8787",
    THREADS_ACCESS_TOKEN: "fake",
  };
  const tools = createToolsFromConfig(loadAppConfig(env).tools)!;
  assert.equal(tools.names.filter((n) => n === "threads_search").length, 1);
  assert.ok(tools.names.includes("threads_conversation"));
  assert.ok(!tools.names.includes("threads_feed"));
  assert.ok(!JSON.stringify(tools.definitions).includes(key));
  assert.throws(() => loadAppConfig({ ...env, THREADS_READER_URL: "https://example.com" }));
});

test("Threads 內部 HTTP 只接受授權 GET，工具只查預設路徑", async (t) => {
  let calls = 0;
  const server = readerServer(key, async (lookup) => {
    calls++;
    assert.equal(lookup.kind, "search");
    assert.equal(lookup.path, "/search?q=a%26b");
    return [{ text: "sample" }];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const headers = { Authorization: "Bearer " + key };
  assert.equal((await fetch(url + "/threads/feed")).status, 401);
  assert.equal((await fetch(url + "/threads/feed", { headers, method: "POST" })).status, 405);
  assert.equal((await fetch(url + "/threads/users/a/follow", { headers })).status, 400);
  const search = readerTools({ url, key }).find((x) => x.name === "threads_search")!;
  await search.execute({ q: "a", action: "post" });
  assert.equal(calls, 0);
  assert.match(await search.execute({ q: "a&b" }), /sample/);
  assert.equal(calls, 1);
});

test("背景搜尋鎖定專屬瀏覽器，但不佔前景貼文讀取名額", async t => {
  let release!: () => void, ready!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { ready = resolve; });
  const server = readerServer(key, async lookup => {
    if (lookup.background) { ready(); await pending; }
    return [{ id: "abc" }];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { release(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port + "/threads/";
  const headers = { Authorization: "Bearer " + key };
  const background = { ...headers, "X-Threads-Background": "trends" };
  assert.equal((await fetch(url + "feed", { headers: background })).status, 400);
  const search = fetch(url + "search?q=fruit", { headers: background });
  await Promise.race([started, search.then(() => assert.fail("背景搜尋未進入 Reader"))]);
  assert.equal((await fetch(url + "trending", { headers })).status, 429);
  assert.equal((await fetch(url + "posts/abc/conversation", { headers })).status, 200);
  release();
  assert.equal((await search).status, 200);
});
