import { test } from "node:test";
import assert from "node:assert/strict";
import { deliverReaction } from "../src/discord/reaction.js";

test("成功時只對原訊息加一次反應，關閉時略過", async () => {
  const calls: string[] = [];
  const message = { async react(emoji: string) { calls.push(emoji); } };
  for (const enabled of [true, false]) {
    assert.equal(await deliverReaction(message, "😂", enabled, "笑死", () => result => {
      assert.equal(result.status, enabled ? "success" : "skipped");
    }), "笑死");
  }
  assert.deepEqual(calls, ["😂"]);
});

test("拒絕時補表情但不重複，逾時或連線異常仍保留原句", async () => {
  const denied = { async react() { throw { code: 50013 }; } };
  assert.equal(await deliverReaction(denied, "😂", true, "笑死"), "笑死 😂");
  assert.equal(await deliverReaction(denied, "❤️", true, "❤"), "❤");
  assert.equal(await deliverReaction(denied, "😂", true, "……"), "😂");
  const offline = { async react() { throw Error("network"); } };
  assert.equal(await deliverReaction(offline, "😂", true, "笑死"), "笑死");
  let status = "";
  assert.equal(await deliverReaction({ react: () => new Promise(() => {}) }, "😂", true,
    "笑死", () => result => { status = result.status; }, 5), "笑死");
  assert.equal(status, "timeout");
});
