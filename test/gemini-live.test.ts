import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { WebSocketServer } from "ws";
import { createLiveSpeech } from "../src/voice/gemini-live.js";

test("Gemini 串流只合併定稿，斷線後用原始音訊備援", async t => {
  if (!spawnSync("ffmpeg", ["-h", "filter=aresample"]).stdout?.includes("soxr")) return t.skip("缺少 SoXR");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const pcm = Buffer.alloc(192000, 7);
  let bytes = 0;
  let connections = 0;
  server.on("connection", ws => {
    const index = ++connections;
    if (index === 2) return ws.close();
    ws.on("message", data => {
      const {setup, realtimeInput} = JSON.parse(data.toString());
      if (setup) ws.send(JSON.stringify({setupComplete: {}}));
      if (realtimeInput?.audio) bytes += Buffer.from(realtimeInput.audio.data, "base64").length;
      if (realtimeInput?.activityEnd) {
        if (index === 3) {
          ws.send(JSON.stringify({serverContent: {generationComplete: true}}));
          setTimeout(() => ws.send(JSON.stringify({serverContent: {inputTranscription: {text: "你好啊，大肥魚"}}})), 30);
          return;
        }
        for (const serverContent of [
          {interimInputTranscription: {text: "打飛魚"}},
          {inputTranscription: {text: "大肥魚"}},
          {inputTranscription: {text: "、Jett はどこ？"}},
          {generationComplete: true},
        ]) ws.send(JSON.stringify({serverContent}));
      }
    });
  });
  const open = () => createLiveSpeech("test", [], 3000, {
    name: "local", async transcribe(input) { assert.equal(input, pcm); return "備援"; },
  }, () => false, undefined, "ws://127.0.0.1:" + address.port);
  const speech = open();
  speech.write(pcm);
  assert.equal(await speech.finish(pcm), "大肥魚、Jett はどこ？");
  assert.equal(bytes, 32000);
  assert.equal(await open().finish(pcm), "備援");
  assert.equal(await open().finish(pcm), "你好啊，大肥魚");
});
