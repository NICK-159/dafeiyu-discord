import assert from "node:assert/strict";
import test from "node:test";
import { parseLookup } from "../src/threads-http.js";
import { renderFrames, videoSource } from "../src/threads-video.js";
import { readerTools } from "../src/tools/threads-reader.js";
import { resolveShare, threadsTool } from "../src/tools/threads-skill.js";

const config = { url: "http://localhost", key: "test" };
test("分享碼誤選搜尋仍只讀指定貼文，拒絕外站、非貼文轉址", async () => {
  const link = "https://www.threads.com/share/abc_1";
  const readers = readerTools(config, async url => {
    assert.equal(String(url), config.url + "/threads/posts/real/conversation");
    return Response.json({ data: [{ text: "fixture", username: "u" }] });
  });
  const tool = threadsTool(readers, link, async (url, options) => {
    assert.equal(url, link);
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.headers, undefined);
    return Response.redirect("https://www.threads.com/@user/post/real?ref=ignored");
  });
  assert.match(await tool.execute({action:"search",value:"abc_1"}), /fixture/);
  for (const target of ["https://example.com/@user/post/id", "https://www.threads.com/login"]) {
    assert.equal(await resolveShare("abc", async () => Response.redirect(target)), undefined);
  }
});

test("限定公開影片 CDN 與預覽路徑，無效檔案不啟動解碼", async () => {
  assert.ok(videoSource("https://cdn.fbcdn.net/path/test.mp4?key=x"));
  for (const url of ["http://cdn.fbcdn.net/test.mp4", "https://fbcdn.net.example.com/a.mp4",
      "https://localhost/a.mp4", "https://a.fbcdn.net:5000/test.mp4", "https://a.fbcdn.net/test.m3u8"]) {
    assert.equal(videoSource(url), false);
  }
  assert.equal(await renderFrames(Buffer.from("bad")), undefined);
  assert.equal(parseLookup("/threads/posts/id/preview")?.preview, true);
  assert.equal(parseLookup("/threads/posts/id/preview?url=x"), null);
});

test("模型只收到影格描述，辨識失敗仍保留貼文與留言", async () => {
  const storyboard = "/9j/hidden";
  const request: typeof fetch = async url => {
    assert.equal(String(url), config.url + "/threads/posts/abc/preview");
    return Response.json({ data: [{text:"測試內文",username:"u",storyboard}, {text:"留言甲",username:"v"}] });
  };
  for (const fails of [true, false]) {
    const tool = threadsTool(readerTools(config, request, async jpeg => {
      assert.equal(jpeg, storyboard);
      if (fails) throw Error("private");
      return "揮手";
    }));
    const result = await tool.execute({action:"post",value:"abc"});
    assert.match(result, fails ? /畫面辨識失敗/ : /揮手/);
    assert.match(result, /測試內文/);
    assert.match(result, /留言甲/);
    assert.doesNotMatch(result, /hidden|private/);
  }
});
