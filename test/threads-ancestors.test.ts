import test from "node:test";
import assert from "node:assert/strict";
import { parsePublicThread, readPublicPost } from "../src/threads-html.js";
import { prepareAlbum, readerTools } from "../src/tools/threads-reader.js";
import { ChatEngine } from "../src/core/chat.js";
import { ToolRegistry } from "../src/tools/tools.js";

const post = (pk: string, parent?: string) => ({
  pk, code: "c" + pk, user: { username: "u" + pk }, caption: { text: "內容" + pk },
  text_post_app_info: { direct_reply_count: 0, reply_to_post_id: parent && parent + "_99" },
  video_versions: [{ url: "https://v.fbcdn.net/" + pk + ".mp4" }],
});
const script = (...posts: unknown[]) => '<script type="application/json">' + JSON.stringify(posts) + "</script>";

test("指定回覆先抵達，等候三層上文；略過旁支，保留下方留言，影片並行且標明來源", async () => {
  const chunks = [script({ ...post("4", "3"), video_versions: [] }, post("5", "4")),
    script({ ...post("3", "2"), video_versions: [] }, post("6", "2")),
    script(post("2", "1"), post("1"))];
  const videos: string[] = [];
  let requests = 0;
  const data = await readPublicPost("u4", "c4", true, {
    request: async () => {
      requests++;
      return new Response(new ReadableStream({
        pull(controller) {
          if (chunks.length) controller.enqueue(new TextEncoder().encode(chunks.shift()));
          else controller.close();
        },
      }), { headers: { "Content-Type": "text/html" } });
    },
    render: async urls => {
      videos.push(urls[0]!);
      await Promise.resolve();
      assert.equal(videos.length, 2);
      return urls[0]!.endsWith("1.mp4") ? "/9j/AAAA" : "/9j/BBBB";
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(data.map(p => p.id), ["c4", "c1", "c2", "c3", "c5"]);
  assert.deepEqual(data.map(p => p.level), ["post", "ancestor", "ancestor", "ancestor", "reply"]);
  assert.equal(data[0]?.groupId, "c3");
  const tools = new ToolRegistry();
  for (const tool of readerTools({ key: "test", url: "http://localhost" },
    async () => Response.json({ data }), async () => "unused")) tools.register(tool);
  let received = false;
  const result = await tools.forTurn("https://www.threads.com/@u4/post/c4").execute({
    id: "1", name: "threads", arguments: JSON.stringify({ action: "post", value: "c4" }),
  }, 480, album => {
    received = true;
    const { urls, text } = prepareAlbum(album);
    assert.deepEqual(urls.map(url => url.slice(-4)), ["AAAA", "BBBB"]);
    assert.match(text, /上文1 @u1.*上文2 @u2/);
    assert.equal(prepareAlbum(album, 768).urls.length, 1);
  });
  assert.ok(received);
  assert.match(result, /分享目標 @u4.*上文1 @u1.*上文2 @u2.*上文3 @u3.*#1 @u5/s);
  assert.doesNotMatch(result, /@u6|base64|僅有文字/);
});

test("Threads 熱門工具執行後過濾開頭的虛構引用，保留一般括號文字", async () => {
  const tools = new ToolRegistry();
  for (const tool of readerTools({ key: "test", url: "http://localhost" },
    async () => Response.json({ data: [{ text: "熱門話題" }] }))) tools.register(tool);
  let output = "[curl_1]現在[熱門]話題";
  const engine = new ChatEngine({
    persona: "測試", contextTokens: 8000, maxOutputTokens: 300, historyMaxMessages: 8, queueMaxPending: 10,
    tools, completer: {
      async complete() { throw Error("unexpected"); },
      async completeWithTools(messages) {
        if (messages.at(-1)?.role === "tool") return { type: "text", content: output };
        return { type: "tool_calls", content: null, toolCalls: [
          { id: "call_1", name: "threads", arguments: '{"action":"trending"}' },
        ] };
      },
    },
  });
  assert.equal(await engine.reply("test", "脆上有什麼熱門的", "Nick"), "現在[熱門]話題");
  output = "[wonder] 這水流也太快了吧";
  assert.equal(await engine.reply("river", "脆上有什麼熱門的", "Nick"), "這水流也太快了吧");
  assert.equal(await engine.reply("literal", "脆上有人提到 [wonder] 嗎", "Nick"), output);
  output = "[wonder](https://example.org)";
  assert.equal(await engine.reply("link", "脆上有什麼熱門的", "Nick"), output);
});

test("循環、斷鏈及只看原文不引入其他貼文", async () => {
  const html = script(post("1", "2"), post("2", "1"), post("3", "9"));
  assert.deepEqual(parsePublicThread(html, "c1").map(p => p.id), ["c1", "c2"]);
  assert.deepEqual(parsePublicThread(html, "c3").map(p => p.id), ["c3"]);
  const rows = await readPublicPost("u1", "c1", true, {
    onlyRoot: true, request: async () => new Response(html, { headers: { "Content-Type": "text/html" } }),
  });
  assert.deepEqual(rows.map(p => p.id), ["c1"]);
});
