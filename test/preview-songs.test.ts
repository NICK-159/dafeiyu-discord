import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { ActivityServer } from "../src/activity/activity-server.js";
import { PreviewSongs } from "../src/activity/preview-songs.js";
import { ActivityStageHub } from "../src/activity/stage-hub.js";
import { mouthFromLevel } from "../src/live2d/vts.js";

const A = "a".repeat(64), B = "b".repeat(64), C = "c".repeat(64), D = "d".repeat(64);
const FRAMES = 20; // 一秒

function wav(seconds = 1) {
  const data = Buffer.alloc(Math.round(seconds * 192000), 1);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(48000, 24);
  head.writeUInt32LE(192000, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

function rms(frames = FRAMES) {
  const bytes = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) bytes.writeFloatLE(i % 2 ? 0.2 : 0, i * 4);
  return bytes;
}

const perf = (frames = FRAMES) => JSON.stringify({
  version: 1, frameMs: 50, energyMs: 500, pitch: new Array(frames).fill(60), pitchLow: 60, pitchHigh: 60,
  energy: new Array(Math.ceil(frames / 10)).fill(0.5), beats: [0, 500],
});

async function start(t: TestContext, options: { preview?: boolean; config?: boolean; analyze?: (mix: string, rms: string, out: string) => Promise<void> } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "preview-songs-"));
  const cache = path.join(root, "singing", "cache"), perfDir = path.join(root, "local", "perf");
  mkdirSync(cache, { recursive: true });
  const config = path.join(root, "singing", "config.json");
  // 實際的設定檔帶有 BOM
  if (options.config !== false) writeFileSync(config, String.fromCharCode(0xfeff) + JSON.stringify({ rvcPython: "python-that-does-not-exist" }));
  writeFileSync(path.join(cache, A + ".wav"), wav());
  writeFileSync(path.join(cache, A + ".wav.rms"), rms());
  writeFileSync(path.join(cache, A + ".wav.perf"), perf());
  writeFileSync(path.join(cache, B + ".wav"), wav(2));
  writeFileSync(path.join(cache, B + ".wav.rms"), rms(40));
  writeFileSync(path.join(cache, C + ".wav"), wav()); // 沒有 .rms
  writeFileSync(path.join(cache, D + ".wav"), Buffer.from("不是 WAV"));
  writeFileSync(path.join(cache, D + ".wav.rms"), rms());
  writeFileSync(path.join(cache, "notes.wav"), wav());
  utimesSync(path.join(cache, A + ".wav"), new Date(2000), new Date(2000));
  utimesSync(path.join(cache, B + ".wav"), new Date(9000), new Date(9000));
  const before = readdirSync(cache).sort();
  const hub = new ActivityStageHub();
  const songs = new PreviewSongs({ config, script: "performance.py", perfDir, analyze: options.analyze });
  const server = new ActivityServer({
    host: "127.0.0.1", port: 0, fadeMs: 1000, clientId: "", clientSecret: "", hub, previewSongs: songs,
    allowDevPreview: options.preview !== false, authorizeMember: () => ({ allowed: false }), onLog() {},
  });
  await server.start();
  t.after(async () => {
    await server.stop();
    hub.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const get = (rest: string, headers?: Record<string, string>) => fetch(server.url + "/api/preview/songs" + rest, { headers });
  return { get, cache, perfDir, unchanged: () => assert.deepEqual(readdirSync(cache).sort(), before, "歌曲快取目錄不可被寫入") };
}

test("預覽歌曲清單只列有人聲強度的成品，新到舊排列", async t => {
  const { get } = await start(t);
  const res = await get("");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { songs: [
    { hash: B, seconds: 2, modifiedAt: 9000 },
    { hash: A, seconds: 1, modifiedAt: 2000 },
  ] });
});

test("預覽歌曲端點拒絕非法代號、沒有人聲強度的歌與跨站請求", async t => {
  const { get } = await start(t);
  for (const rest of ["/" + A.toUpperCase() + "/audio", "/" + A.slice(1) + "/audio", "/..%2f..%2fconfig.json/audio",
    "/" + A + "/other", "/" + A + "/audio/extra", "/" + A]) {
    assert.equal((await get(rest)).status, 400, rest);
  }
  for (const hash of [C, D, "e".repeat(64)]) {
    assert.equal((await get("/" + hash + "/audio")).status, 404);
    assert.equal((await get("/" + hash + "/timeline")).status, 404);
  }
  assert.equal((await get("", { "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await get("/" + A + "/audio", { "x-forwarded-for": "203.0.113.5" })).status, 403);
  assert.equal((await get("", { "sec-fetch-site": "same-origin" })).status, 200);
});

test("非預覽模式沒有預覽歌曲端點，設定檔不存在時回空清單與提示", async t => {
  const closed = await start(t, { preview: false });
  for (const rest of ["", "/" + A + "/audio", "/" + A + "/timeline"]) assert.equal((await closed.get(rest)).status, 404);
  const missing = await start(t, { config: false });
  const list = await (await missing.get("")).json();
  assert.deepEqual(list.songs, []);
  assert.match(list.hint, /--songs/);
  assert.equal((await missing.get("/" + A + "/timeline")).status, 404);
});

test("時間軸與正式舞台同形狀，優先採用歌曲旁通過驗證的表演譜", async t => {
  let calls = 0;
  const { get, unchanged } = await start(t, { analyze: async () => { calls++; } });
  const res = await get("/" + A + "/timeline");
  assert.equal(res.status, 200);
  const timeline = await res.json();
  assert.deepEqual(Object.keys(timeline).sort(), ["frameMs", "performance", "values", "vocal"]);
  assert.equal(timeline.frameMs, 50);
  assert.equal(timeline.vocal, true);
  assert.deepEqual(timeline.values, Array.from({ length: FRAMES }, (_, i) => i % 2 ? mouthFromLevel(Math.fround(0.2), 7.5) : 0));
  assert.deepEqual(timeline.performance, {
    frameMs: 50, pitch: new Array(FRAMES).fill(60), pitchLow: 60, pitchHigh: 60, energyMs: 500, energy: [0.5, 0.5], beats: [0, 500],
  });
  assert.equal(calls, 0);
  unchanged();
});

test("缺表演譜時補做分析並快取在本機目錄，失敗時仍回傳只有樂句的時間軸", async t => {
  const seen: string[][] = [];
  let fail = false;
  const { get, cache, perfDir, unchanged } = await start(t, { analyze: async (mix, levels, out) => {
    seen.push([mix, levels, out]);
    if (fail) throw new Error("示範\n失敗");
    writeFileSync(out, perf(40));
  } });
  const [first, again] = await Promise.all([get("/" + B + "/timeline"), get("/" + B + "/timeline")]);
  const timeline = await first.json();
  assert.equal(timeline.values.length, 40);
  assert.equal(timeline.performance.pitch.length, 40);
  assert.equal(timeline.note, undefined);
  assert.deepEqual(await again.json(), timeline);
  const wavPath = path.join(cache, B + ".wav"), local = path.join(perfDir, B + ".perf");
  assert.deepEqual(seen, [[wavPath, wavPath + ".rms", local]], "同時的請求只分析一次");
  assert.ok(existsSync(local));
  assert.ok((await (await get("/" + B + "/timeline")).json()).performance);
  assert.equal(seen.length, 1, "第二次直接用本機快取");
  unchanged();

  // 快取的內容不符格數時重新分析；這次失敗，回傳原因
  writeFileSync(local, perf(3));
  fail = true;
  const broken = await (await get("/" + B + "/timeline")).json();
  assert.equal(seen.length, 2);
  assert.equal(broken.performance, undefined);
  assert.equal(broken.note, "分析失敗：示範 失敗");
  assert.equal(broken.values.length, 40);
  unchanged();
});

test("未注入分析函式時執行設定檔的 Python，啟動失敗只影響表演譜", async t => {
  const { get, unchanged } = await start(t);
  const timeline = await (await get("/" + B + "/timeline")).json();
  assert.equal(timeline.values.length, 40);
  assert.equal(timeline.performance, undefined);
  assert.match(timeline.note, /^分析失敗：/);
  unchanged();
});

test("音檔支援整檔與 Range 讀取", async t => {
  const { get } = await start(t);
  const size = 44 + 192000;
  const whole = await get("/" + A + "/audio");
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("content-type"), "audio/wav");
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal((await whole.arrayBuffer()).byteLength, size);
  const part = await get("/" + A + "/audio", { range: "bytes=40-47" });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 40-47/" + size);
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [0, 238, 2, 0, 1, 1, 1, 1]);
  const tail = await get("/" + A + "/audio", { range: "bytes=-4" });
  assert.equal(tail.headers.get("content-range"), "bytes " + (size - 4) + "-" + (size - 1) + "/" + size);
  const open = await get("/" + A + "/audio", { range: "bytes=" + (size - 2) + "-" });
  assert.equal((await open.arrayBuffer()).byteLength, 2);
  assert.equal((await get("/" + A + "/audio", { range: "bytes=" + size + "-" })).status, 416);
});
