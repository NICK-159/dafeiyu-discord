import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { avatarScript } from "../src/activity/avatar-runtime.js";
import { mixPose } from "../src/live2d/behavior.js";
import { buildPhrases, demoSong, sampleCue, type CueSource } from "../src/live2d/performance.js";
import { analyzeRig, applyPose, bindRig } from "../src/live2d/profile.js";

const song = demoSong(100);
const phrases = buildPhrases(song.values, song.frameMs);
const bare: CueSource = { ...song, performance: { ...song.performance, spread: undefined, open: undefined } };

function source(spread: number[], open: number[]): CueSource {
  return { frameMs: 50, values: spread.map(() => 1), vocal: true,
    performance: { frameMs: 50, pitch: spread.map(() => 60), spread, open, pitchLow: 55, pitchHigh: 65,
      energyMs: 500, energy: [0.5], beats: [] } };
}

const pose = (mouth: number, spread: number, open: number) => {
  const cue = sampleCue(source(new Array(20).fill(spread), new Array(20).fill(open)), [0, 1000], 500);
  return mixPose({ time: 1, state: "idle", blink: 1, mouth, side: 1, singing: true, cue });
};

test("嘴形取樣在格間漸變，缺欄位時為 null", () => {
  const lips = source([1, 1, 1, 1, -1, -1, -1, -1], [0, 0, 0, 0, 1, 1, 1, 1]);
  const at = (ms: number) => sampleCue(lips, [], ms).shape!;
  assert.deepEqual(at(50), { spread: 1, open: 0 });
  assert.deepEqual(at(300), { spread: -1, open: 1 });
  assert.ok(Math.abs(at(175).spread) < 1e-9);
  // 每 10 ms 的變化量有限，且整個換音在 200 ms 內完成
  for (let t = 0; t < 400; t += 10) assert.ok(Math.abs(at(t + 10).spread - at(t).spread) < 0.4);
  assert.equal(at(100).spread, 1);
  assert.ok(at(250).spread < -0.8);
  assert.equal(sampleCue(bare, phrases, 12000).shape, null);
  assert.equal(sampleCue({ ...lips, performance: { ...lips.performance!, open: [0] } }, [], 50).shape, null);
});

test("沒有嘴形資料或閉嘴時，姿態與只看音量時逐軸相同", () => {
  for (let ms = 0; ms < song.durationMs; ms += 370) {
    const input = { time: ms / 1000, state: "idle" as const, blink: 1, side: 1 as const, singing: true };
    const plain = mixPose({ ...input, mouth: 0.7, cue: sampleCue(bare, phrases, ms) });
    assert.equal(plain.mouthOpen, 0.7);
    assert.equal(plain.mouthSpread, 0);
    assert.equal(plain.mouthFunnel, 0);
    assert.deepEqual(mixPose({ ...input, mouth: 0, cue: sampleCue(song, phrases, ms) }),
      mixPose({ ...input, mouth: 0, cue: sampleCue(bare, phrases, ms) }));
  }
  // 非唱歌時就算帶著提示也不套用
  const cue = sampleCue(song, phrases, 12000);
  assert.equal(mixPose({ time: 1, state: "speaking", blink: 1, mouth: 0.6, side: 1, cue }).mouthSpread, 0);
});

test("母音改變嘴角與開口，且保持在範圍內", () => {
  const i = pose(0.8, 1, 0.2), u = pose(0.8, -1, 0.15), a = pose(0.8, 0, 1), flat = pose(0.8, 0, 0.5);
  assert.ok(i.smile > flat.smile + 0.4 && u.smile < -0.8);
  assert.equal(i.mouthSpread, 1);
  assert.equal(u.mouthSpread, -1);
  assert.equal(u.mouthFunnel, 1);
  assert.equal(i.mouthFunnel, 0);
  assert.ok(u.mouthOpen < flat.mouthOpen && a.mouthOpen > flat.mouthOpen);
  assert.equal(flat.mouthOpen, 0.8);
  for (const mouth of [0, 0.01, 0.1, 0.5, 1]) {
    for (const spread of [-1, 0, 1]) {
      for (const open of [0, 0.5, 1]) {
        const out = pose(mouth, spread, open);
        assert.ok(out.mouthOpen >= 0 && out.mouthOpen <= 1);
        assert.ok(Math.abs(out.smile) <= 1);
        if (!mouth) assert.equal(out.mouthOpen, 0);
      }
    }
  }
  // 音量很小時嘴形幾乎沒有權重
  assert.equal(pose(0.02, -1, 0).mouthSpread, 0);
  assert.ok(Math.abs(pose(0.04, -1, 0).mouthSpread) < 0.1);
});

test("整首試唱的開口以音量為主，換母音時不逐格跳動", () => {
  let last: number | undefined, shaped = 0;
  for (let ms = 0; ms < song.durationMs; ms += 1000 / 60) {
    const i = Math.floor(ms / 50), a = song.values[i] ?? 0, b = song.values[i + 1] ?? 0;
    const mouth = a + (b - a) * (ms / 50 - i);
    const out = mixPose({ time: ms / 1000, state: "idle", blink: 1, mouth, side: 1, singing: true,
      cue: sampleCue(song, phrases, ms) });
    assert.ok(Math.abs(out.mouthOpen - mouth) <= mouth * 0.35 + 1e-9);
    if (!(mouth > 0.2)) { last = undefined; continue; }
    const factor = out.mouthOpen / mouth;
    // 夾在 1 時變化只會更小
    if (last !== undefined) assert.ok(Math.abs(factor - last) < 0.16, ms + " ms 開口跳動");
    last = factor;
    if (Math.abs(out.mouthSpread) > 0.5) shaped++;
  }
  assert.ok(shaped > 300, "試唱要看得到橫展與收圓");
});

test("嘴形軸綁定獨立參數，模型缺少時略過且不警告", () => {
  const table = (ids: string[]) => ({ ids, minimumValues: ids.map(id => id === "MouthFunnel" ? 0 : -1),
    maximumValues: ids.map(() => 1), defaultValues: ids.map(() => 0) });
  const display = { Parameters: ["ParamMouthForm"].map(Id => ({ Id })) };
  const profile = analyzeRig({}, display, {}, {});
  assert.ok(!profile.warnings.some(w => /mouthSpread|mouthFunnel/.test(w)));
  assert.ok(!bindRig(profile, table(["ParamMouthForm"])).some(b => b.axis.startsWith("mouthS")));
  const bindings = bindRig(profile, table(["ParamMouthForm", "MouthPuckerWiden", "MouthFunnel"]));
  const written: Record<string, number> = {};
  applyPose(bindings, pose(0.8, -1, 0.5), (id, v) => { written[id] = v; });
  assert.equal(written.MouthPuckerWiden, -1);
  assert.equal(written.MouthFunnel, 1);
  assert.ok(written.ParamMouthForm! < -0.8);
});

test("嵌入頁面的腳本能取樣嘴形", () => {
  const api = runInNewContext(`${avatarScript()}; ({ sampleCue })`, {}) as { sampleCue: typeof sampleCue };
  assert.equal(api.sampleCue(source([1, 1], [0, 0]), [], 50).shape!.spread, 1);
});
