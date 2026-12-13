import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { SpanType } from "@mastra/core/observability";
import { captureTurn, createRedactor } from "../trace-content.mjs";
import { cleanPreviews, previewWriter, readPreview } from "../trace-preview.mjs";

test("Input 只參照同一輪的本機預覽，不含原圖，過期後不能再讀取", async t => {
  const root = await mkdtemp(join(tmpdir(), "fish-preview-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preview = previewWriter(root);
  const capture = captureTurn({ question: "預覽" }, createRedactor({}), preview);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const input = [{ role: "user", content: [
    { type: "text", text: "第一張是影片六格抽樣（上文1）。第2張是影片六格抽樣（上文2）。" },
    { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
    { type: "image_url", image_url: { url: "data:image/png;base64," + png } },
    { type: "image_url", image_url: { url: "https://example.org/a.jpg" } },
  ] }];
  capture.beginStep().request(input);
  const saved: any = {};
  capture.attach({type: SpanType.MODEL_INFERENCE, attributes: {stepIndex: 0}}, saved);
  const items = saved.metadata.dafeiyuPreviews;
  assert.deepEqual(items.map((item: {kind: string}) => item.kind), ["frames", "frames"]);
  assert.ok(!JSON.stringify(saved).includes(png));
  const other: any = {};
  capture.beginStep().request([{role:"user", content:"下一輪"}]);
  capture.attach({type: SpanType.MODEL_STEP, attributes: {stepIndex: 1}}, other);
  assert.equal(other.metadata, undefined);
  assert.equal(await readPreview(root, "../file"), undefined);
  const id = items[0].id;
  let image;
  for (let tries = 0; tries < 80 && !image; tries++) {
    await wait(50);
    image = await readPreview(root, id);
  }
  assert.equal(image?.readUInt16BE(0), 0xffd8);
  const file = join(root, "data/studio/trace-previews", id + ".jpg");
  await utimes(file, new Date(0), new Date(0));
  assert.equal(await readPreview(root, id), undefined);
  await cleanPreviews(root);
});
