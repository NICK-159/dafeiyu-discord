import test from "node:test";
import assert from "node:assert/strict";
import { pauseMs, SpeechEndpoint } from "../src/voice/endpoint.js";

test("中日英的完整問句快速收尾，呼叫名字或連接詞等待下文", () => {
  for (const s of ["你好啊，大肥魚！", "何ですか", "Ready?"]) assert.equal(pauseMs(s, 1000), 200);
  for (const s of ["大肥鱼。", "幫我…", "ちょっと待って", "I think we can but"]) assert.equal(pauseMs(s, 1000), 1000);
  assert.equal(pauseMs("", 1000), 600);
  assert.equal(pauseMs("大肥魚", 300), 300);
});

test("停頓時收到暫稿會延長等待，續講及離開取消舊計時", t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  let text = "";
  let count = 0;
  const ep = new SpeechEndpoint(1000, () => text, () => count++);
  ep.heard();
  t.mock.timers.tick(200);
  text = "大肥魚";
  t.mock.timers.tick(500);
  assert.equal(count, 0);
  ep.heard();
  text = "你在幹嘛？";
  t.mock.timers.tick(199);
  assert.equal(count, 0);
  t.mock.timers.tick(1);
  assert.equal(count, 1);
  ep.heard();
  ep.stop();
  t.mock.timers.tick(2000);
  assert.equal(count, 1);
});
