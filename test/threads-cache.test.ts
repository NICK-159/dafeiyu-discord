import assert from "node:assert/strict";
import test from "node:test";
import { ThreadsCache } from "../src/tools/threads-cache.js";
import { threadsTool } from "../src/tools/threads-skill.js";
import { readerTools } from "../src/tools/threads-reader.js";
import { readerServer } from "../src/threads-http.js";
import { once } from "node:events";

test("快取不延長期限、不保留失敗結果，並合併同時請求", async () => {
  let now = 0, loads = 0;
  const cache = new ThreadsCache<number | undefined>("post-cache", 30000, () => now);
  await assert.rejects(cache.read("a", async () => { throw Error("offline"); }));
  await cache.read("a", async () => undefined);
  const read = () => cache.read("a", async () => ++loads);
  assert.deepEqual(await Promise.all([read(), read()]), [1, 1]);
  now = 29999;
  assert.equal(await read(), 1);
  now++;
  assert.equal(await read(), 2);
});

test("分享碼與原網址共用短碼快取，強制更新會重新讀留言但相同影格不重複辨識", async t => {
  const key = "t".repeat(40);
  let redirects = 0, descriptions = 0;
  const authors: (string | undefined)[] = [];
  const server = readerServer(key, async lookup => {
    authors.push(lookup.author);
    return [{ username: "nick", text: "文", storyboard: "/9j/frame" },
      { username: "b", text: "留言" + authors.length }];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const readers = readerTools({ key, url: "http://127.0.0.1:" + address.port }, fetch, async () => {
    descriptions++;
    return "描述";
  });
  const direct = "https://www.threads.com/@nick/post/AbC";
  const share = () => threadsTool(readers, "https://www.threads.com/share/alias", async () => {
    redirects++;
    return Response.redirect(direct);
  }).execute({ action: "post", value: "alias" });
  const post = (text: string) => threadsTool(readers, text).execute({action: "post", value: "AbC"});
  const first = await Promise.all([share(), share()]);
  assert.match(first[0], /留言1/);
  assert.equal(first[0], first[1]);
  assert.equal(await share(), first[0]);
  assert.equal(await post(direct), first[0]);
  assert.equal(redirects, 1);
  assert.match(await post("查最新留言 " + direct), /留言2/);
  assert.equal(descriptions, 1);
  assert.deepEqual(authors, ["nick", "nick"]);
  await post("重新讀 https://www.threads.com.evil/@bad/post/AbC");
  assert.equal(authors.at(-1), undefined);
});
