import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { WebSocketServer } from "ws";
import { createLiveSpeech } from "../src/voice/gemini-live.js";

test("Gemini 串流只合併定稿，設定階段 1011 只重試一次，失敗或只有暫稿時捨棄", async t => {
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

    ws.on("message", data => {
      const {setup, realtimeInput} = JSON.parse(data.toString());
      if (setup) {
        assert.equal(setup.model, "models/gemini-transcribe-live-1");
        if ([2, 4, 5].includes(index)) return ws.close(1011);
        ws.send(JSON.stringify({setupComplete: {}}));
      }
      if (realtimeInput?.audio) bytes += Buffer.from(realtimeInput.audio.data, "base64").length;
      if (realtimeInput?.activityEnd) {
        if (index === 6) {
          ws.send(JSON.stringify({serverContent: {interimInputTranscription: {text: "只有暫稿"}}}));
          return ws.close(1011);
        }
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
  // 這個逾時只防卡死，沒有案例靠它結束；3 秒在機器忙碌時連啟動 ffmpeg 轉檔都不夠
  const open = () => createLiveSpeech("test", [], 15_000, () => false, undefined, "ws://127.0.0.1:" + address.port);
  const speech = open();
  speech.write(pcm);
  assert.equal(await speech.finish(pcm), "大肥魚、Jett はどこ？");
  assert.equal(bytes, 32000);
  assert.equal(await open().finish(pcm), "你好啊，大肥魚");
  assert.equal(bytes, 64000);
  assert.equal(connections, 3);
  assert.equal(await open().finish(pcm), "");
  assert.equal(connections, 5);
  assert.equal(await open().finish(pcm), "");
  assert.equal(connections, 6);
});
