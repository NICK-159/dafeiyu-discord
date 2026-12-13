import test from "node:test";
import assert from "node:assert/strict";
import { parsePublicThread, readPublicPost } from "../src/threads-html.js";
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

test("串流跨分塊讀中文與留言，在資料足夠後取消剩餘內容", async () => {
  for (const onlyRoot of [true, false]) {
    let cancelled = false;
    let video = false;
    const script = (pk: string) => new TextEncoder().encode('<script type="application/json">' +
      JSON.stringify({ code: "p" + pk, pk, user: { username: "u" }, caption: { text: "內容" + pk },
        video_versions: [{ url: "https://a.fbcdn.net/test.mp4" }],
        text_post_app_info: { direct_reply_count: 1, reply_to_post_id: pk === "2" ? "1" : null } }) + "</script>");
    const root = script("1");
    const cut = root.indexOf(0xe5) + 1;
    const chunks = [root.slice(0, cut), root.slice(cut, -3), root.slice(-3), script("2")];
    const rows = await readPublicPost("u", "p1", !onlyRoot, {
      onlyRoot,
      request: async (url, init) => {
        assert.equal(url, "https://www.threads.com/@u/post/p1");
        assert.equal(init?.redirect, "manual");
        assert.equal(new Headers(init?.headers).get("Accept"), "text/html");
        return new Response(new ReadableStream({
          pull(controller) {
            const chunk = chunks.shift();
            if (!chunk) controller.close();
            else controller.enqueue(chunk);
          },
          cancel() { cancelled = true; },
        }, { highWaterMark: 0 }), { headers: { "Content-Type": "text/html" } });
      },
      render: async () => {
        video = true;
        assert.equal(chunks.length, 1);
        return "preview";
      },
    });
    assert.equal(cancelled, true);
    assert.equal(video, !onlyRoot);
    assert.equal(rows.length, onlyRoot ? 1 : 2);
    assert.equal(rows[0]?.text, "內容1");
    assert.equal("storyboard" in rows[0]!, !onlyRoot);
  }
});

test("原生讀取拒絕任意路徑及轉址，不把摘要頁誤認為完整資料", async () => {
  let calls = 0;
  const request = async () => { calls++; return Response.redirect("https://example.org"); };
  assert.deepEqual(await readPublicPost("../x", "a", false, { request }), []);
  assert.equal(calls, 0);
  assert.deepEqual(await readPublicPost("u", "a", false, { request }), []);
  assert.equal(calls, 1);
  assert.deepEqual(await readPublicPost("u", "a", false, {
    request: async () => new Response("<title>test</title>", { headers: { "Content-Type": "text/html" } }),
  }), []);
});

test("原文直接嵌入的影片可抽格，不取留言影片，也不在純文字模式下載", async () => {
  const clip = "https://a.fbcdn.net/inline.mp4";
  const html = '<script type="application/json">' + JSON.stringify([
    { pk: "1", code: "root", user: { username: "a" }, caption: { text: "甜點" },
      media_type: 19, video_versions: null, text_post_app_info: { direct_reply_count: 1,
        linked_inline_media: { media_type: 2, video_versions: [{ url: clip }] } } },
    { pk: "2", code: "reply", user: { username: "b" }, caption: { text: "留言" },
      video_versions: [{ url: "https://a.fbcdn.net/other.mp4" }], text_post_app_info: { reply_to_post_id: "1" } },
  ]) + "</script>";
  for (const preview of [true, false]) {
    const calls: string[][] = [];
    const rows = await readPublicPost("a", "root", preview, {
      request: async () => new Response(html, { headers: { "Content-Type": "text/html" } }),
      render: async urls => { calls.push(urls); return "jpeg"; },
    });
    assert.deepEqual(calls, preview ? [[clip]] : []);
    assert.equal("storyboard" in rows[0]!, preview);
    assert.equal(rows[1]?.text, "留言");
  }
});

test("混合輪播同時取得原圖和第一部影片，優先順序不受後續影片解析度影響", async () => {
  const first = "https://v.fbcdn.net/first.mp4";
  const second = "https://v.fbcdn.net/second.mp4";
  const post = { pk: "1", code: "mixed", user: { username: "a" }, caption: { text: "測試" }, media_type: 8,
    text_post_app_info: { direct_reply_count: 0 },
    carousel_media: [
      { media_type: 1, image_versions2: { candidates: [{ width: 640, height: 640, url: "https://a.fbcdn.net/photo" }] } },
      { media_type: 2, video_versions: [{ url: first, width: 908 }] },
      { media_type: 2, video_versions: [{ url: second, width: 320 }] },
    ] };
  const rows = await readPublicPost("a", "mixed", true, {
    request: async url => String(url).endsWith("/photo")
      ? new Response(new Uint8Array([255,216,255,0,0,0,0,0,0,0,0,0]))
      : new Response('<script type="application/json">' + JSON.stringify(post) + "</script>", { headers: { "Content-Type": "text/html" } }),
    render: async urls => { assert.equal(urls[0], first); return "frames"; },
  });
  assert.ok("album" in rows[0]!);
  assert.ok("storyboard" in rows[0]!);
});
