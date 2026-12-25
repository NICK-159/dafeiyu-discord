import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActivityStageHub, type ActivityStageMessage } from "../src/activity/stage-hub.js";
import { attachPerformance, performanceAt, type SongPerformance } from "../src/voice/song-performance.js";
import { GiantRvcRenderer, performanceScript } from "../src/voice/song-renderer.js";
import { attachVocalEnvelope, vocalAt } from "../src/voice/vocal-envelope.js";

const FRAME_BYTES = 9600; // 50 ms 的 48 kHz 雙聲道 16-bit

/** 2 秒 40 格：前半 60、後半 72，能量四格，拍點每 500 ms。 */
function sample(overrides: Record<string, unknown> = {}) {
  return {
    version: 1, frameMs: 50, energyMs: 500, bpm: 120,
    pitch: Array.from({ length: 40 }, (_, i) => i < 4 ? 0 : i < 20 ? 60 : 72.5),
    pitchLow: 60, pitchHigh: 72.5,
    energy: [0.1, 0.4, 0.8, 1],
    beats: [20, 520, 1020, 1520],
    ...overrides,
  };
}
const bytes = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const song = () => Buffer.alloc(FRAME_BYTES * 40);

test("表演譜通過驗證才掛載，且不帶入未約定的欄位", () => {
  const pcm = song();
  assert.equal(performanceAt(pcm, 0), undefined);
  assert.ok(attachPerformance(pcm, bytes(sample({ extra: "x" }))));
  const { bpm: _bpm, version: _version, ...expected } = sample();
  assert.deepEqual(performanceAt(pcm, 0), expected);
  // 最後一格不足 50 ms 也算一格，與嘴型時間軸相同。
  const ragged = Buffer.alloc(FRAME_BYTES * 39 + 4);
  assert.ok(attachPerformance(ragged, bytes(sample())));
  // 整首沒有音高、也沒有可靠拍點。
  const silent = song();
  assert.ok(attachPerformance(silent, bytes(sample({ pitch: Array(40).fill(0), pitchLow: 0, pitchHigh: 0, beats: [] }))));
  assert.deepEqual(performanceAt(silent, 0)?.beats, []);
});

test("表演譜格式、長度或數值不合時整份拒絕", () => {
  const pitch = sample().pitch;
  const invalid: unknown[] = [
    "", "{", "null", "[]", "1",
    sample({ version: 2 }), sample({ version: undefined }),
    sample({ frameMs: 20 }), sample({ energyMs: 250 }),
    sample({ pitch: pitch.slice(1) }), sample({ pitch: [...pitch, 60] }), sample({ pitch: "60" }),
    sample({ pitch: pitch.map((n, i) => i === 9 ? "60" : n) }),
    sample({ pitch: pitch.map((n, i) => i === 9 ? null : n) }),
    sample({ pitch: pitch.map((n, i) => i === 9 ? -1 : n) }),
    sample({ pitch: pitch.map((n, i) => i === 9 ? 500 : n) }),
    sample({ energy: [0.1, 0.4, 0.8] }), sample({ energy: [0.1, 0.4, 0.8, 1.2] }),
    sample({ energy: [0.1, 0.4, -0.1, 1] }), sample({ energy: undefined }),
    sample({ beats: [20, 20] }), sample({ beats: [520, 20] }), sample({ beats: [-5, 20] }),
    sample({ beats: [20.5] }), sample({ beats: [2000] }), sample({ beats: {} }),
    sample({ pitchLow: 80 }), sample({ pitchLow: 0 }), sample({ pitchHigh: "72" }), sample({ pitchHigh: 300 }),
    sample({ pitch: Array(40).fill(0) }),
    // JSON 不允許 NaN 與 Infinity，損壞的檔案在解析時就會被擋下。
    JSON.stringify(sample()).replace("72.5", "NaN"), JSON.stringify(sample()).replace("0.4", "Infinity"),
  ];
  for (const value of invalid) {
    const pcm = song();
    assert.equal(attachPerformance(pcm, bytes(value)), false, JSON.stringify(value).slice(0, 80));
    assert.equal(performanceAt(pcm, 0), undefined);
  }
  assert.equal(attachPerformance(Buffer.alloc(0), bytes(sample())), false);
  // 驗證失敗不會蓋掉先前有效的表演譜。
  const pcm = song();
  assert.ok(attachPerformance(pcm, bytes(sample())));
  assert.equal(attachPerformance(pcm, bytes(sample({ beats: [5, 1] }))), false);
  assert.equal(performanceAt(pcm, 0)?.beats.length, 4);
});

test("依播放位置切片：音高與嘴型同格、拍點改以新原點計時", () => {
  const pcm = song();
  assert.ok(attachPerformance(pcm, bytes(sample())));
  assert.ok(attachVocalEnvelope(pcm, Buffer.alloc(160)));
  const whole = performanceAt(pcm, 0)!;
  for (const seconds of [0, 0.05, 0.52, 0.999, 1, 1.234, 1.95]) {
    const part = performanceAt(pcm, seconds)!;
    const frame = Math.floor(seconds * 20);
    assert.equal(part.pitch.length, vocalAt(pcm, seconds)!.length, "與人聲強度同長");
    assert.deepEqual(part.pitch, whole.pitch.slice(frame));
    assert.deepEqual(part.energy, whole.energy.slice(Math.floor(frame / 10)));
    assert.deepEqual(part.beats, whole.beats.filter(b => b >= frame * 50).map(b => b - frame * 50));
    assert.deepEqual([part.pitchLow, part.pitchHigh, part.frameMs, part.energyMs], [60, 72.5, 50, 500]);
  }
  assert.deepEqual(performanceAt(pcm, 0.52)!.beats, [20, 520, 1020]);
  assert.deepEqual(performanceAt(pcm, 1.55)!.beats, []);
  const past = performanceAt(pcm, 9)!;
  assert.deepEqual([past.pitch, past.energy, past.beats], [[], [], []]);
  // 切片是副本，舞台端改動不會影響下一次播放。
  performanceAt(pcm, 0)!.pitch.fill(1);
  performanceAt(pcm, 0)!.beats.length = 0;
  assert.deepEqual(performanceAt(pcm, 0), whole);
  assert.deepEqual(performanceAt(pcm, -3), whole);
});

const mouth = () => ({
  spread: Array.from({ length: 40 }, (_, i) => (i - 20) / 20),
  open: Array.from({ length: 40 }, (_, i) => i / 40),
});

test("母音嘴形為選用欄位：兩者同在同缺，與音高同格驗證與切片", () => {
  const pcm = song();
  assert.ok(attachPerformance(pcm, bytes(sample(mouth()))));
  const whole = performanceAt(pcm, 0)!;
  assert.deepEqual([whole.spread, whole.open], [mouth().spread, mouth().open]);
  const part = performanceAt(pcm, 0.52)!;
  assert.deepEqual([part.spread, part.open], [mouth().spread.slice(10), mouth().open.slice(10)]);
  part.spread!.fill(0);
  assert.deepEqual(performanceAt(pcm, 0), whole);
  // 舊表演譜照常通過，切片也不會多出欄位。
  const old = song();
  assert.ok(attachPerformance(old, bytes(sample())));
  assert.equal("spread" in performanceAt(old, 0.5)!, false);
  assert.equal("open" in performanceAt(old, 0.5)!, false);
  const { spread, open } = mouth();
  for (const value of [
    { spread }, { open }, { spread, open: null }, { spread: spread.slice(1), open }, { spread, open: [...open, 0.5] },
    { spread: spread.map((n, i) => i === 3 ? -1.01 : n), open }, { spread: spread.map((n, i) => i === 3 ? 1.01 : n), open },
    { spread, open: open.map((n, i) => i === 3 ? -0.1 : n) }, { spread, open: open.map((n, i) => i === 3 ? 1.1 : n) },
    { spread: spread.map((n, i) => i === 3 ? null : n), open }, { spread, open: "0.5" },
  ]) assert.equal(attachPerformance(song(), bytes(sample(value))), false, JSON.stringify(value).slice(0, 80));
});

function stage() {
  const hub = new ActivityStageHub({ now: () => 1000 });
  const messages: ActivityStageMessage[] = [];
  hub.setGuildChannel("g", "c");
  hub.subscribe("g", message => messages.push(message), "c");
  messages.length = 0;
  return { hub, messages };
}

function singing() {
  const pcm = song();
  assert.ok(attachPerformance(pcm, bytes(sample())));
  const levels = Buffer.alloc(160);
  for (let i = 0; i < 40; i++) levels.writeFloatLE(i / 400, i * 4);
  assert.ok(attachVocalEnvelope(pcm, levels));
  return pcm;
}

test("舞台嘴型包帶上人聲標記與表演譜，訂閱者各自拿到副本", () => {
  const { hub, messages } = stage();
  const pcm = singing();
  const performance = performanceAt(pcm, 0)!;
  hub.startLipSync("g", pcm, vocalAt(pcm, 0), performance);
  const [start] = messages;
  assert.ok(start?.type === "lipsync_start");
  assert.equal(start.lipSync.vocal, true);
  assert.equal(start.lipSync.values.length, 40);
  assert.deepEqual(start.lipSync.performance, performance);
  assert.deepEqual(JSON.parse(JSON.stringify(start)).lipSync.performance, performance, "可序列化送給前端");
  // 推播出去的是深拷貝，改動不影響房間狀態與晚加入的觀眾。
  start.lipSync.performance!.pitch.length = 0;
  start.lipSync.performance!.beats.push(1);
  start.lipSync.performance!.energy[0] = 9;
  performance.pitch[5] = 99;
  const late: ActivityStageMessage[] = [];
  hub.subscribe("g", message => late.push(message), "c");
  assert.ok(late[0]?.type === "snapshot");
  assert.deepEqual(late[0].room.lipSync?.performance, { ...performanceAt(pcm, 0)!, pitch: performance.pitch });
  assert.equal(late[0].room.lipSync?.vocal, true);
  late[0].room.lipSync!.performance!.beats.length = 0;
  assert.equal(hub.getSnapshot("g").lipSync?.performance?.beats.length, 4);
  hub.dispose();
});

test("舞台嘴型包的母音嘴形同樣是深拷貝", () => {
  const { hub, messages } = stage();
  const pcm = song();
  assert.ok(attachPerformance(pcm, bytes(sample(mouth()))));
  hub.startLipSync("g", pcm, new Float32Array(40), performanceAt(pcm, 0));
  const [start] = messages;
  assert.ok(start?.type === "lipsync_start");
  start.lipSync.performance!.spread!.length = 0;
  start.lipSync.performance!.open!.fill(9);
  assert.deepEqual(hub.getSnapshot("g").lipSync?.performance, performanceAt(pcm, 0));
  hub.dispose();
});

test("一般狀態更新不重送整首歌的表演譜，其他頻道也看不到", () => {
  const { hub, messages } = stage();
  const pcm = singing();
  hub.startLipSync("g", pcm.subarray(FRAME_BYTES * 10), vocalAt(pcm, 0.5), performanceAt(pcm, 0.5));
  const other: ActivityStageMessage[] = [];
  hub.subscribe("g", message => other.push(message), "elsewhere");
  messages.length = 0;
  hub.updateVoiceOverlay("g", "c", { state: "speaking", replyText: "唱歌中" });
  hub.applyDirectives("g", ["重設"]);
  assert.deepEqual(messages.map(m => m.type), ["stage_update", "live2d_update"]);
  for (const message of messages) {
    assert.ok(message.type === "stage_update" || message.type === "live2d_update");
    assert.ok(message.room.lipSync);
    assert.deepEqual(message.room.lipSync.values, []);
    assert.equal("performance" in message.room.lipSync, false);
    assert.equal(message.room.lipSync.vocal, true);
  }
  assert.ok(other[0]?.type === "snapshot");
  assert.equal(other[0].room.lipSync, null);
  // 房間內仍保有完整資料，供之後加入的觀眾補發。
  const kept = hub.getSnapshot("g").lipSync!;
  assert.equal(kept.values.length, 30);
  assert.deepEqual(kept.performance, performanceAt(pcm, 0.5));
  hub.stopLipSync("g");
  assert.equal(hub.getSnapshot("g").lipSync, null);
  hub.dispose();
});

test("沒有人聲強度時不帶表演譜，講話的嘴型包維持原樣", () => {
  const { hub, messages } = stage();
  const pcm = singing();
  hub.startLipSync("g", pcm, undefined, performanceAt(pcm, 0));
  hub.startLipSync("g", pcm, vocalAt(pcm, 0));
  const [speech, plain] = messages;
  assert.ok(speech?.type === "lipsync_start" && plain?.type === "lipsync_start");
  assert.deepEqual(Object.keys(speech.lipSync).sort(), ["frameMs", "id", "startedAt", "values"]);
  assert.deepEqual(Object.keys(plain.lipSync).sort(), ["frameMs", "id", "startedAt", "values", "vocal"]);
  hub.dispose();
});

async function rendererFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "song-perf-"));
  const config = path.join(dir, "config.json");
  for (const name of ["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"]) {
    const file = path.join(dir, "assets", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
  // rvcPython 指向資料夾，分析步驟必定啟動失敗。
  await writeFile(config, JSON.stringify({
    giantPython: dir, giantYaml: config, giantWeights: config, giantImports: [], rvcPython: dir,
    rvcRoot: dir, rvcIndex: config, songs: [], secondLeadDir: false,
  }));
  return { dir, renderer: new GiantRvcRenderer(config) };
}

function wav(pcmBytes: number) {
  const file = Buffer.alloc(44 + pcmBytes);
  file.write("RIFF", 0, "ascii");
  file.writeUInt32LE(36 + pcmBytes, 4);
  file.write("WAVEfmt ", 8, "ascii");
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(2, 22);
  file.writeUInt32LE(48000, 24);
  file.writeUInt32LE(192000, 28);
  file.writeUInt16LE(4, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36, "ascii");
  file.writeUInt32LE(pcmBytes, 40);
  return file;
}

test("分析表演譜失敗只略過這一步，中止時才往外拋", async t => {
  const { dir, renderer } = await rendererFixture();
  t.after(async () => { renderer.close(); await rm(dir, { recursive: true, force: true }); });
  assert.ok(existsSync(performanceScript()), "performance.py 與其他轉唱腳本放在一起");
  const labels: string[] = [];
  const signal = new AbortController().signal;
  assert.equal(await renderer["analyze"](dir, signal, label => labels.push(label)), undefined);
  assert.deepEqual(labels, ["⑥ 分析音高與節拍"]);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(renderer["analyze"](dir, cancel.signal, () => undefined), { name: "AbortError" });
});

test("讀取快取時一併掛上表演譜；缺少或損壞時仍能播放", async t => {
  const { dir, renderer } = await rendererFixture();
  t.after(async () => { renderer.close(); await rm(dir, { recursive: true, force: true }); });
  const track = { title: "測試歌曲", videoId: "UsjsYMo3O1Q" };
  const output = await renderer["cachePath"](track);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, wav(FRAME_BYTES * 40));
  const signal = new AbortController().signal;
  const load = async () => performanceAt(await renderer.render(track, signal), 0);
  assert.equal(await load(), undefined, "舊快取沒有表演譜");
  await writeFile(output + ".perf", bytes(sample({ pitch: [60] })));
  assert.equal(await load(), undefined, "與成品長度不符的表演譜不使用");
  await writeFile(output + ".perf", bytes(sample()));
  assert.deepEqual((await load())?.beats, [20, 520, 1020, 1520]);
});

test("快取缺表演譜時照常播放並在背景補算，同時只跑一個、失敗不重試", async t => {
  const { dir, renderer: plain } = await rendererFixture();
  plain.close();
  const calls: { mix: string; rms?: string }[] = [];
  const gates: (() => void)[] = [];
  let running = 0, peak = 0;
  const renderer = new GiantRvcRenderer(path.join(dir, "config.json"), undefined, undefined,
    async (mix, rms, out) => {
      calls.push({ mix, rms });
      peak = Math.max(peak, ++running);
      await new Promise<void>(resolve => gates.push(resolve));
      running--;
      // 第二首寫出不合格的內容。
      await writeFile(out, bytes(sample(calls.length === 2 ? { version: 2 } : {})));
    });
  t.after(async () => { renderer.close(); await rm(dir, { recursive: true, force: true }); });
  const signal = new AbortController().signal;
  const tracks = ["UsjsYMo3O1Q", "dQw4w9WgXcQ"].map(videoId => ({ title: videoId, videoId }));
  const outputs: string[] = [];
  for (const track of tracks) {
    const output = await renderer["cachePath"](track);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, wav(FRAME_BYTES * 40));
    outputs.push(output);
  }
  await writeFile(outputs[0]! + ".rms", Buffer.alloc(160));
  const load = async (i: number) => performanceAt(await renderer.render(tracks[i]!, signal), 0);
  // 分析卡住時播放照常回傳。
  assert.equal(await load(0), undefined);
  assert.equal(await load(1), undefined);
  assert.equal(await load(0), undefined);
  const release = async () => {
    while (!gates.length) await new Promise(resolve => setImmediate(resolve));
    gates.shift()!();
  };
  await release();
  await release();
  await renderer["backfillTail"];
  assert.deepEqual(calls, [{ mix: outputs[0], rms: outputs[0] + ".rms" }, { mix: outputs[1], rms: undefined }]);
  assert.equal(peak, 1);
  assert.deepEqual((await load(0))?.beats, [20, 520, 1020, 1520]);
  assert.equal(await load(1), undefined);
  await renderer["backfillTail"];
  assert.equal(calls.length, 2);
  assert.equal(existsSync(outputs[1]! + ".perf"), false);
  assert.equal(existsSync(outputs[1]! + ".perf.tmp"), false);
});

test("應援只送到同一語音頻道、不帶身分，每房每秒有上限", () => {
  let now = 1000;
  const hub = new ActivityStageHub({ now: () => now });
  const inbox = (channel: string, guild = "g") => {
    const messages: ActivityStageMessage[] = [];
    hub.subscribe(guild, message => { if (message.type === "cheer") messages.push(message); }, channel);
    return messages;
  };
  hub.setGuildChannel("g", "c");
  const first = inbox("c"), second = inbox("c"), other = inbox("d"), foreign = inbox("c", "h");
  hub.cheer("g", "c", 0.25, 1);
  assert.deepEqual(first, [{ type: "cheer", id: 1, x: 0.25, y: 1, at: 1000 }]);
  assert.deepEqual(second, first);
  assert.deepEqual([other, foreign], [[], []]);
  for (let i = 0; i < 30; i++) hub.cheer("g", "c", 0, 0);
  assert.equal(first.length, 20);
  // 上限按頻道分開，不受別房影響。
  hub.cheer("g", "d", 0, 0);
  assert.equal(other.length, 1);
  now = 2000;
  hub.cheer("g", "c", 0, 0);
  assert.equal(first.length, 21);
  // 沒有機器人的本機預覽房間也收得到。
  const preview = inbox("dev:voice", "dev:x");
  hub.cheer("dev:x", "dev:voice", 0.5, 0.5);
  assert.equal(preview.length, 1);
  hub.dispose();
});
