import test from "node:test";
import assert from "node:assert/strict";
import { parsePublicThread } from "../src/threads-html.js";
import { directThreadsPost } from "../src/tools/threads-skill.js";

test("只有明確單篇 Threads 連結才預讀", () => {
  const url = "https://www.threads.com/@user/post/abc-123?ref=1";
  assert.equal(directThreadsPost(url), "abc-123");
  assert.equal(directThreadsPost("你看 <https://threads.net/share/a_B>"), "a_B");
  assert.equal(directThreadsPost("請摘要 https://threads.com/t/ABC"), "ABC");
  for (const text of ["只看原文 " + url, url + " " + url, "https://example.org/" + url,
    "https://threads.com.example.org/t/abc", "搜尋脆上新聞", "https://threads.com/share/../login"]) {
    assert.equal(directThreadsPost(text), undefined);
  }
});

test("結構化資料僅保留能連回指定原文的留言，漏掉留言或原文時回退", () => {
  const media = (pk: string, parent?: string) => ({
    pk, code: "code" + pk, user: { username: "u" }, caption: { text: "文" + pk },
    text_post_app_info: { reply_to_post_id: parent, direct_reply_count: 1 },
  });
  const html = (...rows: unknown[]) => '<script type="application/json">' + JSON.stringify(rows) + "</script>";
  const root = media("1");
  const rows = parsePublicThread(html(root, media("3","2"), media("2","1_33"), media("4","9")), "code1");
  assert.deepEqual(rows.map(r => r.level), ["post", "reply", "nested"]);
  assert.equal(rows[2]?.groupId, "code2");
  assert.deepEqual(parsePublicThread(html(root), "code1"), []);
  assert.deepEqual(parsePublicThread(html(root), "code2"), []);
  assert.deepEqual(parsePublicThread('<script type="application/json">{</script>', "code1"), []);
});
