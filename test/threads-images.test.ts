import test from "node:test";
import assert from "node:assert/strict";
import { readPublicPost } from "../src/threads-html.js";
import { downloadAlbum } from "../src/threads-images.js";
import { ToolRegistry } from "../src/tools/tools.js";
import { readerTools } from "../src/tools/threads-reader.js";

const image = (url: string) => ({ media_type: 1, image_versions2: { candidates: [
  { width: 720, height: 1440, url }, { width: 640, height: 640, url: "https://a.fbcdn.net/crop" },
] } });
const jpeg = () => new Response(new Uint8Array([255,216,255,0,0,0,0,0,0,0,0,0]));

test("收到原文即開始下載，留言讀完才釋放圖片。僅正式同作者串文優先", async () => {
  let started = false;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const post = (pk: string, parent?: string) => ({
    id: pk + "_7", pk, code: "p" + pk, user: { username: "u" }, caption: { text: pk },
    text_post_app_info: { reply_to_post_id: parent, direct_reply_count: 30 },
  });
  const chunks = [
    { ...post("1"), ...image("https://a.fbcdn.net/photo") },
    [post("2", "1"), post("3", "2")],
    { id: "1_7", text_post_app_info: { self_thread: { posts: { edges: [{ node: post("4", "1_7") }] } } } },
  ];
  const rows = await readPublicPost("u", "p1", true, { request: async url => {
    if (url === "https://a.fbcdn.net/photo") {
      started = true;
      await ready;
      return jpeg();
    }
    return new Response(new ReadableStream({
      pull(c) {
        if (chunks.length === 2) assert.ok(started);
        if (!chunks.length) { release(); c.close(); return; }
        c.enqueue(new TextEncoder().encode('<script type="application/json">' + JSON.stringify(chunks.shift()) + "</script>"));
      },
    }, { highWaterMark: 0 }), { headers: { "content-type": "text/html" } });
  } });
  assert.deepEqual(rows.map(r => r.level), ["post", "continuation", "reply", "nested"]);
  assert.ok("album" in rows[0]!);
});

test("多圖依原序回傳，排除裁切圖、外站、非圖片及影片封面", async () => {
  const calls: string[] = [];
  const album = await downloadAlbum({ carousel_media: [
    image("https://a.fbcdn.net/1"), image("https://a.fbcdn.net.evil.org/2"),
    image("https://a.cdninstagram.com/3"), image("https://a.fbcdn.net/4"),
    { ...image("https://a.fbcdn.net/5"), media_type: 2 },
  ] }, async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, "error");
    if (String(url).endsWith("1")) await new Promise(resolve => setImmediate(resolve));
    return String(url).endsWith("4") ? new Response("error") : jpeg();
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(album?.photos.map(p => p.index), [1, 3]);
});

test("重新讀取留言仍共用相同圖片辨識，辨識失敗可重試，不傳圖片位元組到對話", async () => {
  let calls = 0;
  const describe = Object.assign(async () => "", { images: async () => ++calls === 1 ? "" : "退款" });
  const tools = readerTools({ key: "test", url: "http://localhost" }, async () => Response.json({ data: [
    { text: "原", username: "a", album: { total: 1, photos: [{ index: 1, dataUrl: "data:image/jpeg;base64,/9j/" }] } },
    { level: "continuation", text: "後來" }, { level: "reply", username: "b", text: "留言" },
  ] }), describe);
  const read = (refresh = false) => tools.find(t => t.name === "threads_post")!.execute({ id: "p" }, { refresh });
  assert.match(await read(), /辨識失敗/);
  const result = await read();
  assert.match(result, /作者續文 後來.*退款.*#1 @b 留言/s);
  assert.doesNotMatch(result, /base64/);
  assert.equal(await read(true), result);
  assert.equal(calls, 2);
});

test("單篇連結預讀與快取命中都直接供圖，無辨識請求或工具文字夾帶圖片", async () => {
  let downloads = 0, summaries = 0;
  const describe = Object.assign(async () => "", { images: async () => { summaries++; return "摘要"; } });
  const registry = new ToolRegistry();
  for (const tool of readerTools({ key: "test", url: "http://localhost" }, async () => {
    downloads++;
    return Response.json({ data: [
      { text: "原文", username: "a", album: { total: 1, photos: [
        { index: 1, dataUrl: "data:image/jpeg;base64,/9j/" },
        { index: 2, dataUrl: "https://example.com/invalid" },
      ] } },
      { username: "b", text: "留言" },
    ] });
  }, describe)) registry.register(tool);
  for (let i = 0; i < 2; i++) {
    const turn = registry.forTurn("https://www.threads.com/@a/post/abc");
    const urls: string[] = [];
    const result = await turn.execute({ id: "x", name: "threads", arguments: '{"action":"post","value":"abc"}' },
      480, album => urls.push(...album.photos.map(p => p.dataUrl)));
    assert.deepEqual(urls, ["data:image/jpeg;base64,/9j/"]);
    assert.match(result, /原文.*@b 留言/s);
    assert.doesNotMatch(result, /base64|example.com/);
  }
  assert.equal(summaries, 0);
  assert.equal(downloads, 1);
});
