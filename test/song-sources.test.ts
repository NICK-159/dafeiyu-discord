import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile, truncate } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { SongSources, inputSeconds } from "../src/voice/song-sources.js";
import { GiantRvcRenderer, parseSearchResult } from "../src/voice/song-renderer.js";
import { processFailure, songMessage } from "../src/voice/song-error.js";

const track = { title: "測試", videoId: "UsjsYMo3O1Q" };
const signal = new AbortController().signal;

test("保存原曲後，關閉網路搜尋仍能用連結確認同一首歌，拒絕損壞的副本", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "song-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, "source");
  const root = path.join(dir, "sources");
  const library = new SongSources(root);
  await writeFile(source, "original");
  await library.save(track, source, 2, signal);
  const config = path.join(dir, "config.json");
  const settings = { giantPython: dir, giantYaml: dir, giantWeights: dir, giantImports: [],
    rvcPython: dir, rvcRoot: dir, rvcIndex: dir, songs: [], youtube: false };
  const url = "https://www.youtube.com/watch?v=" + track.videoId + "&list=RD";
  await writeFile(config, JSON.stringify(settings));
  assert.equal(await new GiantRvcRenderer(config).find(url, signal), undefined);
  await writeFile(config, JSON.stringify({ ...settings, keepSources: true }));
  assert.deepEqual(await new GiantRvcRenderer(config).find(url, signal), track);
  assert.deepEqual(await new GiantRvcRenderer(config).find(track.title, signal), track);
  assert.equal(await library.lookup(track.videoId.toLowerCase()), undefined);
  assert.equal(await library.restore(track.videoId, source, signal), true);
  assert.equal(await readFile(source, "utf8"), "original");
  const folder = path.join(root, (await readdir(root))[0]!);
  assert.equal(JSON.parse(await readFile(path.join(folder, "metadata.json"), "utf8")).duration, 2);
  await writeFile(path.join(folder, "source"), "modified");
  await assert.rejects(library.restore(track.videoId, source, signal), { kind: "storage" });
});

test("以實際音訊資料判定長度，包含首尾邊界", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "length-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wav = path.join(dir, "input.wav");
  for (const seconds of [0.5, 1, 360, 361]) {
    const header = Buffer.alloc(44);
    header.write("fmt ", 12);
    header.writeUInt32LE(16, 16);
    header.write("data", 36);
    header.writeUInt32LE(seconds * 384000, 40);
    await writeFile(wav, header);
    await truncate(wav, seconds * 384000 + 44);
    if (seconds === 1 || seconds === 360) assert.equal(await inputSeconds(wav), seconds);
    else await assert.rejects(inputSeconds(wav), { kind: "length" });
  }
});

test("子程序只傳回固定錯誤分類，排除第三方訊息", () => {
  for (const [message, kind] of [
    ["Sign in to confirm you’re not a bot", "verification"], ["Private video", "private"],
    ["Video unavailable", "unavailable"], ["HTTP Error 429", "limited"],
    ["connection timed out", "timeout"], ["unknown", "youtube"],
  ]) {
    const err = processFailure("yt-dlp", {}, message + " PRIVATE_DATA");
    assert.equal(err.kind, kind);
    assert.doesNotMatch(songMessage(err)!, /PRIVATE_DATA/);
  }
  assert.equal(processFailure("ffmpeg", {}, "").kind, "decode");
  assert.equal(processFailure("ffmpeg", { code: "ENOENT" }, "").kind, "missing");
  assert.equal(songMessage(new Error("PRIVATE_DATA")), undefined);
  const hit = { id: track.videoId, title: track.title };
  assert.throws(() => parseSearchResult(JSON.stringify({ ...hit, duration: 361 }), true), { kind: "length" });
  assert.throws(() => parseSearchResult(JSON.stringify({ ...hit, live_status: "is_live" }), true), { kind: "live" });
});

test("常駐推論缺少執行檔時回報分類，隱藏本機路徑", async () => {
  const { SongWorker } = await import("../src/voice/song-worker.js");
  const worker = new SongWorker(path.join(tmpdir(), "missing-song-worker", "python"), [], {}, () => {});
  await assert.rejects(worker.ready(signal), { kind: "missing" });
});
