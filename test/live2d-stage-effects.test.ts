import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { avatarScript } from "../src/activity/avatar-runtime.js";
import { chorusAge, chorusSections } from "../src/live2d/scenes.js";
import { bowPose, bowWeight, cheerPose, mixPose } from "../src/live2d/behavior.js";
import {
  allowCheer, buildPhrases, coverTone, curtainDue, demoSong, easeStage, particleBudget, sampleCue, stageTarget,
  type StageLook,
} from "../src/live2d/performance.js";

const song = demoSong();
const phrases = buildPhrases(song.values, song.frameMs);
const sections = chorusSections(song, phrases);
const NEUTRAL: StageLook = { zoom: 1, wash: 0, pulse: 0, spot: 0, rate: 0 };
const KEYS = Object.keys(NEUTRAL) as (keyof StageLook)[];

/** 照頁面的做法逐幀跑完整首合成歌。 */
function play(reduced: boolean, visit: (ms: number, look: StageLook, last: StageLook) => void) {
  let look = NEUTRAL;
  for (let ms = 0; ms < song.durationMs; ms += 1000 / 60) {
    const goal = stageTarget(sampleCue(song, phrases, ms), true, reduced, chorusAge(sections, ms));
    const next = easeStage(look, goal, 1 / 60, true);
    visit(ms, next, look);
    look = next;
  }
  return look;
}

test("舞台效果有限、有上限、相鄰幀平滑，副歌才推近", () => {
  const limit: StageLook = { zoom: 1.14, wash: 1, pulse: 1, spot: 1, rate: 10 };
  const step: StageLook = { zoom: 0.004, wash: 0.02, pulse: 0.2, spot: 0.03, rate: 0.3 };
  let verseZoom = 1, chorusZoom = 1, interludeRate = 0;
  play(false, (ms, look, last) => {
    for (const key of KEYS) {
      // 間奏時鏡頭會退到原位以內
      assert.ok(Number.isFinite(look[key]) && look[key] >= 0 && look[key] <= limit[key], key + " " + look[key]);
      assert.ok(Math.abs(look[key] - last[key]) <= step[key], key + " 在 " + ms + " ms 跳動");
    }
    const section = song.sections.filter(s => s[0] <= ms).pop()![1];
    if (section === "主歌") verseZoom = Math.max(verseZoom, look.zoom);
    if (section === "副歌") chorusZoom = Math.max(chorusZoom, look.zoom);
    const inter = song.sections[3]![0];
    // 光點和鏡頭一起慢慢收
    if (ms > inter + 5000 && ms < inter + 5500) interludeRate = Math.max(interludeRate, look.rate);
  });
  assert.ok(verseZoom < 1.01, "主歌不推近 " + verseZoom);
  assert.ok(chorusZoom > 1.1, "副歌推近 " + chorusZoom);
  assert.ok(interludeRate < 0.3, "間奏沒有粒子 " + interludeRate);
});

test("鏡頭：進副歌推最近後回穩、長音再近、間奏拉回，且不隨拍起伏", () => {
  const cue = { ...sampleCue(song, phrases, 20000), sustain: 0, phraseIn: 0, phraseOut: 0 };
  const zoom = (age: number | null, over = {}) => stageTarget({ ...cue, ...over }, true, false, age).zoom;
  assert.ok(zoom(0) >= 1.12 && zoom(0) <= 1.14);
  assert.ok(zoom(12000) >= 1.09 && zoom(12000) < zoom(3000) && zoom(3000) < zoom(0));
  assert.ok(zoom(12000, { sustain: 1 }) > zoom(12000) + 0.015);
  assert.ok(zoom(0, { sustain: 1 }) <= 1.14);
  assert.equal(zoom(null), 1);
  assert.equal(zoom(null, { phraseIn: 4000, phraseOut: 4000 }), 0.97);
  assert.equal(zoom(5000, { energy: 0.2 }), zoom(5000), "只看段落，不跟能量抖");
  assert.equal(zoom(5000, { beat: { phase: 0.18, index: 2, period: 500, strength: 1, half: 0 } }), zoom(5000, { beat: null }));
  assert.equal(stageTarget(cue, true, true, 0).zoom, 1);
});

test("聚光、光點與鏡頭同進同出；主歌、前奏、間奏仍有淡光", () => {
  const cue = { ...sampleCue(song, phrases, 20000), energy: 1, sustain: 0, phraseIn: 0, phraseOut: 0, rest: false, inPhrase: true };
  const verse = stageTarget(cue, true, false, null), chorus = stageTarget(cue, true, false, 0);
  assert.ok(verse.zoom === 1 && verse.spot === 0.54 && verse.rate === 0.5, "能量高但不在副歌段落 " + JSON.stringify(verse));
  assert.ok(chorus.zoom > 1.1 && chorus.spot === 1 && chorus.rate > 9);
  assert.equal(stageTarget({ ...cue, energy: 0.2 }, true, false, 0).spot, 1);
  const gap = stageTarget({ ...cue, inPhrase: false, rest: true, phraseIn: 4000, phraseOut: 4000 }, true, false, null);
  assert.ok(gap.spot === 0.54 && gap.rate === 0);
});

test("減少動態時只留色調；停止唱歌 1 秒內回到原狀", () => {
  play(true, (_, look) => {
    assert.deepEqual({ ...look, wash: 0 }, NEUTRAL);
  });
  let look: StageLook = { zoom: 1.08, wash: 0.9, pulse: 0.8, spot: 1, rate: 9 };
  for (let i = 0; i < 60; i++) look = easeStage(look, stageTarget(null, false, false), 1 / 60, false);
  assert.ok(look.zoom - 1 < 0.001 && look.wash < 0.01 && look.pulse < 0.001 && look.spot < 0.01 && look.rate < 0.01);
  assert.deepEqual(stageTarget(null, true, false), { ...NEUTRAL, wash: 0.4, spot: 0.54 }, "沒有表演提示時只有固定燈光");
  assert.deepEqual(stageTarget(null, true, true), { ...NEUTRAL, wash: 0.4 }, "減少動態時不開聚光");
});

test("粒子有數量上限且滿額不累積；應援每秒三次", () => {
  let carry = 0, alive = 0;
  for (let i = 0; i < 600; i++) {
    const out = particleBudget(carry, 10, 1 / 60, alive, 36);
    carry = out.carry;
    alive += out.spawn;
    assert.ok(alive <= 36 && carry >= 0 && carry < 1);
  }
  assert.equal(alive, 36);
  assert.equal(particleBudget(0, 1000, 30, 0, 36).spawn, 36, "久未更新也不超過上限");
  const recent: number[] = [];
  assert.deepEqual([0, 100, 200, 300, 999, 1000, 1050].map(t => allowCheer(recent, t)), [true, true, true, false, false, true, false]);
});

test("封面取主色並固定明度，灰階回傳 null", () => {
  const fill = (r: number, g: number, b: number) => Array.from({ length: 256 }, () => [r, g, b, 255]).flat();
  const red = coverTone(fill(200, 20, 30))!;
  assert.ok(red[0] > 180 && red[1] < 120 && red[2] < 140, String(red));
  const mixed = fill(0, 0, 0);
  mixed.splice(0, 200, ...fill(30, 200, 60).slice(0, 200));
  assert.ok(coverTone(mixed)![1] > 180, "黑底上的彩色仍取得到");
  assert.equal(coverTone(fill(128, 128, 128)), null);
  assert.equal(coverTone([]), null);
  for (const gray of [fill(8, 7, 10), fill(246, 245, 248), fill(0, 0, 0), fill(255, 255, 255)]) assert.equal(coverTone(gray), null);
  const dim = coverTone(fill(30, 6, 10))!, pale = coverTone(fill(250, 225, 232))!;
  assert.ok(dim[0] > 180 && pale[0] > 180 && dim[1] < 120, "暗色與粉淡封面仍取得色相 " + dim + " " + pale);
});

test("各種封面色的燈光都落在安全範圍", () => {
  const luma = (c: number[]) => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
  const tones = [[56, 189, 248]];
  for (let hue = 0; hue < 360; hue += 15) {
    const channel = (n: number) => Math.round(127 + 120 * Math.cos((hue - n) * Math.PI / 180));
    const pixels = Array.from({ length: 256 }, () => [channel(0), channel(120), channel(240), 255]).flat();
    tones.push(coverTone(pixels)!);
  }
  for (const tone of tones) {
    assert.ok(luma(tone) >= 70 && luma(tone) <= 225, "燈光亮度 " + tone);
    assert.ok(Math.max(...tone) - Math.min(...tone) >= 120, "不灰 " + tone);
  }
});

test("謝幕只在時間軸走到底時觸發", () => {
  assert.equal(curtainDue(60000, true, true, 30000), "wait");
  assert.equal(curtainDue(60000, true, true, 60000), "bow");
  assert.equal(curtainDue(60000, false, false, 59500), "bow", "停止訊息略早到");
  assert.equal(curtainDue(60000, false, false, 30000), "drop", "停止或切歌");
  assert.equal(curtainDue(60000, true, false, 30000), "drop", "暫停");
});

test("應援與謝幕的姿態疊加平滑、不動嘴型", () => {
  const base = mixPose({ time: 3, state: "idle", blink: 1, side: 1, mouth: 0.6, singing: true, cue: sampleCue(song, phrases, 20000) });
  const run = (apply: (t: number) => typeof base, until: number) => {
    let last = apply(0);
    assert.deepEqual(last, base);
    for (let t = 1 / 60; t < until; t += 1 / 60) {
      const pose = apply(t);
      for (const key of Object.keys(pose) as (keyof typeof pose)[]) {
        assert.ok(Number.isFinite(pose[key]) && Math.abs(pose[key]) <= 1.5, key);
        const max = key.startsWith("eyeOpen") ? 0.3 : 0.15;
        assert.ok(Math.abs(pose[key] - last[key]) < max, key + " 跳動 " + t);
      }
      assert.equal(pose.mouthOpen, base.mouthOpen);
      last = pose;
    }
    assert.deepEqual(apply(until), base);
  };
  run(t => cheerPose(base, 1, 0.1, 1, t), 0.8);
  run(t => bowPose(base, t), 1.8);
  const right = cheerPose(base, 1, 0.4, 1, 0.4);
  assert.ok(right.headYaw > base.headYaw && right.gazeX > 0.5 && right.eyeOpenLeft < 0.05 && right.eyeOpenRight === base.eyeOpenRight);
  const bow = bowPose(base, 0.9);
  assert.equal(bowWeight(0.9), 1);
  assert.ok(bow.headPitch < -0.5 && bow.eyeOpenLeft === 0 && bow.smile > 0.8);
});

test("舞台效果函式嵌入頁面後可獨立執行", () => {
  const api = runInNewContext(avatarScript() + "; ({stageTarget, easeStage, cheerPose, bowPose, coverTone, sampleCue})");
  const cue = api.sampleCue(song, phrases, 20000);
  assert.ok(api.easeStage(NEUTRAL, api.stageTarget(cue, true, false, 0), 0.1, true).zoom > 1);
  const pose = mixPose({ time: 1, state: "idle", blink: 1, side: 1, mouth: 0 });
  assert.ok(api.bowPose(pose, 0.9).headPitch < -0.5 && api.cheerPose(pose, 0, 0, -1, 0.4).headYaw < pose.headYaw);
});
