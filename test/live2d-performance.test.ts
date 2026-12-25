import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { renderActivityHtml } from "../src/activity/activity-page.js";
import { avatarScript } from "../src/activity/avatar-runtime.js";
import { previewScript } from "../src/activity/model-preview.js";
import { mixPose, type FrameInput } from "../src/live2d/behavior.js";
import { buildPhrases, demoSong, sampleCue, type CueSource } from "../src/live2d/performance.js";
import type { Pose } from "../src/live2d/profile.js";

// 加入表演提示前的 mixPose 原樣保留在此，鎖住 VTS 與舊歌走的路徑。
/** 純函式，兩種輸出共用。角度與位移轉成相對於中立點的比例，嘴型由音訊獨佔。 */
function legacyMixPose(input: FrameInput): Pose {
  const { time: t, mouth: mouthVal, state, side, offset, action, elapsed = 0 } = input;
  const drift = input.drift ?? { angleX: 0, angleY: 0, angleZ: 0, posX: 0, posY: 0 };
  const gaze = input.gaze ?? { x: 0.19 * Math.sin(t * 0.83), y: 0.08 * Math.cos(t * 0.65) };
  const breathY = Math.sin(t * 1.65) * 0.65;
  const microX = Math.sin(t * 0.73) * 2.4 + Math.cos(t * 0.41) * 1.5;
  const microZ = Math.cos(t * 0.59) * 2.2;

  const isSpeaking = state === "speaking" || mouthVal > 0.02;
  let targetAngleX = drift.angleX + microX;
  let targetAngleY = drift.angleY + Math.sin(t * 0.52) * 2.0;
  let targetAngleZ = drift.angleZ + microZ;
  let targetPosX = drift.posX + Math.sin(t * 0.47) * 0.4;
  let targetPosY = drift.posY + breathY;
  let targetPosZ = Math.sin(t * 0.38) * 0.45;
  const neutralBrows = 0.5;
  let targetEyeX = gaze.x;
  let targetEyeY = gaze.y;
  let targetBrows = neutralBrows + Math.sin(t * 0.5) * 0.04;

  if (isSpeaking) {
    // 說話時眼神回到看著對方，並跟著語音音量與節奏自然點頭擺動
    const cadence = Math.sin(t * 3.1);
    const sway = Math.sin(t * 1.7);
    targetAngleX = sway * 10.5 + Math.cos(t * 0.85) * 3.5;
    targetAngleY = -mouthVal * 7.5 + cadence * 3.5 + 1.5;
    targetAngleZ = Math.cos(t * 1.9) * 8.5;
    targetPosX = sway * 1.0;
    targetPosY = breathY * 0.6 + mouthVal * 0.65;
    targetPosZ = -1.3; // 講話時微微湊近顯得投入
    targetEyeX = Math.sin(t * 0.9) * 0.12;
    targetEyeY = Math.cos(t * 0.7) * 0.08;
    targetBrows = 0.54 + mouthVal * 0.24;
  } else if (state === "listening") {
    // 正在聽對方講話：專注看著鏡頭、微微湊近並輕輕跟著晃動傾聽
    targetAngleX = Math.sin(t * 0.85) * 4.5;
    targetAngleY = 2.0 + Math.sin(t * 1.6) * 2.5;
    targetAngleZ = 4.5 * Math.sin(t * 0.65);
    targetPosX = Math.sin(t * 0.5) * 0.5;
    targetPosY = 0.25 + breathY * 0.55;
    targetPosZ = -0.9;
    targetEyeX = Math.sin(t * 0.6) * 0.08;
    targetEyeY = 0.04;
    targetBrows = 0.58;
  } else if (state === "thinking") {
    // 思考時微微歪頭、眼神往斜上方瞄
    targetAngleX = 8 * side + Math.sin(t * 0.7) * 2.5;
    targetAngleY = 6.5 + Math.sin(t * 0.9) * 1.5;
    targetAngleZ = 13.5 * side + Math.cos(t * 0.8) * 2.0;
    targetPosX = 0.8 * side;
    targetPosY = 0.4 + breathY * 0.5;
    targetPosZ = 0.5;
    targetEyeX = 0.62 * side;
    targetEyeY = 0.52;
    targetBrows = 0.65;
  }


  if (input.singing) {
    targetAngleZ += Math.sin(t * 3.6) * 5;
    targetAngleY += mouthVal * 8;
    targetPosX += Math.sin(t * 3.6) * 0.7;
  }
  const blink = input.blink > 0 ? Math.min(1, input.blink + (offset?.eyeOpenBoost ?? 0)) : 0;
  const brows = (targetBrows - 0.5 + (offset?.brows ?? 0)) * 2;
  const pose: Pose = {
    headYaw: (targetAngleX + (offset?.angleX ?? 0)) / 30,
    headPitch: (targetAngleY + (offset?.angleY ?? 0)) / 30,
    headRoll: (targetAngleZ + (offset?.angleZ ?? 0)) / 30,
    bodyYaw: (targetPosX + (offset?.posX ?? 0)) / 6,
    bodyPitch: (targetPosY + (offset?.posY ?? 0)) / 6,
    bodyRoll: (targetPosZ + (offset?.posZ ?? 0)) / 6,
    gazeX: targetEyeX + (offset?.eyeX ?? 0), gazeY: targetEyeY + (offset?.eyeY ?? 0),
    eyeOpenLeft: blink, eyeOpenRight: blink, browLeft: brows, browRight: brows,
    smile: 0.3 + mouthVal * 0.4, breath: 0.5 + 0.5 * Math.sin(t * 1.65), mouthOpen: mouthVal,
    mouthSpread: 0, mouthFunnel: 0,
  };
  if (action && elapsed >= 0 && elapsed < action.duration) {
    const edge = Math.min(1, elapsed / 0.22, (action.duration - elapsed) / 0.32);
    const weight = edge * edge * (3 - 2 * edge);
    for (const key of Object.keys(action.pose) as (keyof Pose)[]) {
      if (key === "mouthOpen") continue;
      const mirror = action.mirror && ["headYaw", "headRoll", "gazeX", "bodyYaw"].includes(key);
      pose[key] += weight * action.pose[key]! * (mirror ? side : 1);
    }
  }
  return pose;
}

const song = demoSong();
const phrases = buildPhrases(song.values, song.frameMs);
const AXES = ["headYaw", "headPitch", "headRoll", "bodyYaw", "bodyPitch", "bodyRoll", "gazeX", "gazeY", "browLeft", "browRight"] as const;

function mouthAt(source: CueSource, ms: number) {
  const x = ms / source.frameMs, i = Math.floor(x);
  const a = source.values[i] ?? 0, b = source.values[i + 1] ?? 0;
  return a + (b - a) * (x - i);
}

function perform(source: CueSource, list: number[], ms: number, extra: Partial<FrameInput> = {}) {
  return mixPose({
    time: 100 + ms / 1000, state: "idle", blink: 1, side: 1, singing: true,
    mouth: mouthAt(source, ms), cue: sampleCue(source, list, ms), ...extra,
  });
}

test("buildPhrases 合併短停頓、丟掉過短的聲音並回傳扁平的起訖時間", () => {
  const values = new Array(200).fill(0);
  const sing = (from: number, to: number) => { for (let i = from; i < to; i++) values[i] = 0.5; };
  sing(10, 20);   // 500–1000
  sing(26, 40);   // 停 300 ms，併入上一句
  sing(47, 60);   // 停 350 ms，另起一句
  sing(100, 104); // 只有 200 ms，丟掉
  values[150] = 0.03; // 低於門檻
  assert.deepEqual(buildPhrases(values, 50), [500, 2000, 2350, 3000]);
  assert.deepEqual(buildPhrases([], 50), []);
  assert.deepEqual(buildPhrases(values, 0), []);
  for (let i = 0; i + 3 < phrases.length; i += 2) {
    assert.ok(phrases[i + 1]! - phrases[i]! >= 300);
    assert.ok(phrases[i + 2]! - phrases[i + 1]! >= 350);
  }
  assert.equal(phrases.length, 2 * (5 + 4 + 4));
});

test("sampleCue 以二分搜尋取得拍點相位，頭尾外推四拍後歸零", () => {
  const source: CueSource = {
    frameMs: 50, values: [], vocal: true,
    performance: { frameMs: 50, pitch: [], pitchLow: 60, pitchHigh: 70, energyMs: 500, energy: [0.2, 0.8], beats: [1000, 1500, 2100, 2700] },
  };
  const beat = (ms: number) => sampleCue(source, [], ms).beat;
  assert.deepEqual(beat(1000), { phase: 0, index: 0, period: 500, strength: 1, half: 0 });
  assert.deepEqual(beat(1250), { phase: 0.5, index: 0, period: 500, strength: 1, half: 0 });
  assert.deepEqual(beat(1800), { phase: 0.5, index: 1, period: 600, strength: 1, half: 0 });
  assert.deepEqual(beat(2700), { phase: 0, index: 3, period: 600, strength: 1, half: 0 });
  assert.deepEqual(beat(3900), { phase: 0, index: 5, period: 600, strength: 0.5, half: 0 });
  assert.deepEqual(beat(750), { phase: 0.5, index: -1, period: 500, strength: 0.875, half: 0 });
  assert.equal(beat(2700 + 4 * 600), null);
  assert.equal(beat(1000 - 4 * 500 - 1), null);
  assert.equal(sampleCue(source, [], 0).energy, 0.2);
  assert.ok(Math.abs(sampleCue(source, [], 250).energy - 0.5) < 1e-9);
  assert.equal(sampleCue(source, [], 99999).energy, 0.8);
  source.performance!.beats = [1000];
  assert.equal(beat(1000), null);
});

test("sampleCue 回報樂句位置、空檔、音高與長音", () => {
  const first = phrases[0]!, firstEnd = phrases[1]!;
  const intro = sampleCue(song, phrases, 1000);
  assert.deepEqual([intro.inPhrase, intro.rest, intro.phraseOut, intro.phraseIn, intro.pitch, intro.held],
    [false, true, Infinity, first - 1000, null, 0]);
  assert.equal(sampleCue(song, phrases, first - 300).rest, false);
  const inside = sampleCue(song, phrases, first + 400);
  assert.deepEqual([inside.inPhrase, inside.phraseAge, inside.phraseIn, inside.phraseOut], [true, 400, 0, 0]);
  const after = sampleCue(song, phrases, firstEnd + 100);
  assert.deepEqual([after.inPhrase, after.phraseOut, after.phraseIn], [false, 100, phrases[2]! - firstEnd - 100]);
  assert.equal(sampleCue(song, phrases, song.durationMs + 5000).phraseIn, Infinity);

  // 副歌第一句的長音（MIDI 71）從 600 ms 起，持續 1350 ms
  const hook = phrases[10]!;
  const early = sampleCue(song, phrases, hook + 700), late = sampleCue(song, phrases, hook + 1800);
  assert.ok(early.pitch! > 1 && early.pitch! <= 1.2 && late.tone > 1);
  assert.ok(Math.abs(early.held - 100) < 1 && early.sustain === 0);
  assert.ok(Math.abs(late.held - 1200) < 1 && late.sustain > 0.6);
  // 低音為負值，換音後 held 重新計算
  const low = sampleCue(song, phrases, first + 100);
  assert.ok(low.pitch! < -1 && low.held < 150);
  // 長音結束後不會瞬間歸零
  const released = sampleCue(song, phrases, hook + 1950 + 100);
  assert.ok(released.held === 0 && released.sustain > 0.3 && released.sustain < late.sustain + 0.4);
  assert.equal(sampleCue(song, phrases, hook + 1950 + 600).sustain, 0);
});

test("沒有表演譜時只有樂句資訊", () => {
  const plain: CueSource = { frameMs: song.frameMs, values: song.values, vocal: true };
  const cue = sampleCue(plain, phrases, phrases[0]! + 500);
  assert.deepEqual(cue, {
    beat: null, energy: 0.5, pitch: null, tone: 0, held: 0, sustain: 0,
    phraseIn: 0, phraseOut: 0, inPhrase: true, phraseAge: 500, shape: null, rest: false,
  });
  const empty = sampleCue({ ...plain, performance: { frameMs: 50, pitch: [], pitchLow: 0, pitchHigh: 0, energyMs: 500, energy: [], beats: [] } }, phrases, 500);
  assert.deepEqual([empty.beat, empty.energy, empty.pitch], [null, 0.5, null]);
});

test("從中途切片後的時間軸與原曲對齊", () => {
  const cut = 20000, p = song.performance;
  const sliced: CueSource = {
    frameMs: song.frameMs, vocal: true, values: song.values.slice(cut / song.frameMs),
    performance: {
      ...p, pitch: p.pitch.slice(cut / p.frameMs), energy: p.energy.slice(cut / p.energyMs),
      beats: p.beats.filter(b => b >= cut).map(b => b - cut),
    },
  };
  const list = buildPhrases(sliced.values, sliced.frameMs);
  for (const ms of [730, 1810, 5555, 9040, 12345]) {
    const a = sampleCue(sliced, list, ms), b = sampleCue(song, phrases, ms + cut);
    assert.equal(a.beat!.phase.toFixed(6), b.beat!.phase.toFixed(6));
    assert.equal(Math.abs(a.beat!.index - b.beat!.index) % 2, 0, "強弱拍不因切片對調");
    assert.deepEqual([a.energy, a.pitch, a.inPhrase, a.rest], [b.energy, b.pitch, b.inPhrase, b.rest]);
    assert.ok(Math.abs(a.tone - b.tone) < 1e-9 && Math.abs(a.sustain - b.sustain) < 1e-9);
  }
});

test("沒有表演提示時 mixPose 與加入前逐軸相同", () => {
  const offset = { angleX: 3, angleY: -2, angleZ: 1, posX: 0.2, posY: 0.1, posZ: -0.4, eyeX: 0.1, eyeY: 0, brows: 0.1, eyeOpenBoost: 0.2 };
  const action = { duration: 2, pose: { headYaw: 0.4, smile: 0.2, mouthOpen: 1 }, mirror: true };
  const cue = sampleCue(song, phrases, 18000);
  let checked = 0;
  for (const state of ["idle", "listening", "thinking", "speaking"] as const) {
    for (const singing of [false, true, undefined]) {
      for (const mouth of [0, 0.015, 0.3, 0.9]) {
        for (const time of [0, 0.37, 12.5, 987.654]) {
          for (const blink of [0, 0.4, 1]) {
            const input: FrameInput = { time, state, mouth, blink, side: time > 1 ? -1 : 1, singing, offset: blink ? offset : null, action, elapsed: 1 };
            const want = legacyMixPose(input);
            assert.deepStrictEqual(mixPose(input), want);
            assert.deepStrictEqual(mixPose({ ...input, cue: null }), want);
            if (!singing) assert.deepStrictEqual(mixPose({ ...input, cue }), want, "未在唱歌時不採用表演提示");
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 4 * 3 * 4 * 4 * 3);
});

test("有表演提示時整首歌的姿態有限、在範圍內且相鄰幀不抖", () => {
  // 母音嘴型另在 live2d-vowel.test.ts 檢查，這裡只看表演本身
  const plain: CueSource = { ...song, performance: { ...song.performance, spread: undefined, open: undefined } };
  for (const source of [plain, { frameMs: song.frameMs, values: song.values, vocal: true } as CueSource]) {
    let last: Pose | undefined;
    for (let frame = -30; frame < 60 * 60; frame++) {
      const ms = frame * 1000 / 60;
      const pose = perform(source, phrases, ms);
      for (const [axis, value] of Object.entries(pose)) {
        assert.ok(Number.isFinite(value), axis + " 在 " + ms + " ms 不是有限值");
        const unit = axis.startsWith("eyeOpen") || axis === "smile" || axis === "breath" || axis === "mouthOpen";
        assert.ok(value <= 1 && value >= (unit ? 0 : -1), axis + " 在 " + ms + " ms 超出範圍：" + value);
      }
      assert.ok(Math.abs(pose.headYaw) <= 22 / 30 + 1e-9 && Math.abs(pose.headPitch) <= 20 / 30 + 1e-9);
      assert.ok(Math.abs(pose.bodyPitch) <= 0.5 + 1e-9);
      assert.equal(pose.mouthOpen, mouthAt(source, ms), "嘴型只由音訊決定");
      if (last) {
        for (const axis of AXES) {
          assert.ok(Math.abs(pose[axis] - last[axis]) < 0.08, axis + " 在 " + ms + " ms 跳動 " + (pose[axis] - last[axis]));
        }
        // 眼睛不經舞台平滑，句尾眨眼最快，仍不得一幀內開合超過四分之一
        assert.ok(Math.abs(pose.eyeOpenLeft - last.eyeOpenLeft) < 0.25, "眼睛在 " + ms + " ms 跳動");
        // 笑容隨嘴型的部分本來就跟著音訊走，只檢查表演加上去的部分
        const grin = pose.smile - 0.4 * pose.mouthOpen - (last.smile - 0.4 * last.mouthOpen);
        assert.ok(Math.abs(grin) < 0.06, "smile 在 " + ms + " ms 跳動 " + grin);
        assert.ok(Math.abs(pose.breath - last.breath) < 0.1, "breath 在 " + ms + " ms 跳動 " + (pose.breath - last.breath));
      }
      last = pose;
    }
  }
});

test("副歌的身體擺幅明顯大於主歌，空檔仍跟拍輕點頭", () => {
  const range = (from: number, to: number, axis: keyof Pose) => {
    let min = Infinity, max = -Infinity;
    for (let ms = from; ms < to; ms += 1000 / 60) {
      const value = perform(song, phrases, ms)[axis];
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    return max - min;
  };
  const [intro, verse, hook] = [[500, 4000], [6000, 16000], [18000, 26000]] as const;
  for (const axis of ["bodyPitch", "bodyYaw", "headRoll"] as const) {
    const quiet = range(verse[0], verse[1], axis), loud = range(hook[0], hook[1], axis);
    assert.ok(loud > quiet * 1.4, axis + " 副歌 " + loud + " 主歌 " + quiet);
    assert.ok(quiet > 0.05, axis + " 主歌仍應有律動");
  }
  assert.ok(range(intro[0], intro[1], "headPitch") > 0.05);
  assert.ok(range(intro[0], intro[1], "gazeX") > 0.5, "前奏左右張望");
  assert.ok(range(intro[0], intro[1], "bodyPitch") < range(verse[0], verse[1], "bodyPitch"));
});

test("長音閉眼但尊重眨眼，高音抬頭挑眉，句前吸氣，句尾眨眼", () => {
  const hook = phrases[10]!, hookEnd = phrases[11]!;
  const start = perform(song, phrases, hook + 650), long = perform(song, phrases, hook + 1850);
  assert.ok(start.eyeOpenLeft > 0.7 && long.eyeOpenLeft > 0.12 && long.eyeOpenLeft < 0.32, "長音 " + long.eyeOpenLeft);
  assert.equal(long.eyeOpenLeft, long.eyeOpenRight);
  assert.equal(perform(song, phrases, hook + 1850, { blink: 0 }).eyeOpenLeft, 0);
  assert.ok(perform(song, phrases, hook + 1850, { blink: 0.05 }).eyeOpenLeft < 0.05);

  // 同一時刻只換音高，排除律動的影響
  const flat = (midi: number): CueSource => ({
    ...song, performance: { ...song.performance, pitch: song.performance.pitch.map(v => v ? midi : 0) },
  });
  const at = phrases[0]! + 200;
  const high = perform(flat(72), phrases, at), low = perform(flat(55), phrases, at);
  assert.ok(high.headPitch > low.headPitch + 0.15 && high.browLeft > low.browLeft + 0.2);
  assert.ok(high.smile > low.smile + 0.1 && high.eyeOpenLeft < low.eyeOpenLeft);

  const plain: CueSource = { frameMs: song.frameMs, values: song.values, vocal: true };
  const calm = perform(plain, phrases, phrases[0]! - 1500, { time: 50 });
  const inhale = perform(plain, phrases, phrases[0]! - 20, { time: 50 });
  assert.ok(inhale.breath > calm.breath && inhale.bodyPitch > calm.bodyPitch + 0.05 && inhale.headPitch > calm.headPitch + 0.05);
  const lean = perform(plain, phrases, phrases[0]! + 400, { time: 50 });
  assert.ok(lean.bodyRoll < calm.bodyRoll - 0.05 && Math.abs(lean.gazeX) < Math.abs(calm.gazeX) * 0.5);
  assert.ok(perform(plain, phrases, hookEnd + 110).eyeOpenLeft < 0.15);
  assert.equal(perform(plain, phrases, hookEnd + 230).eyeOpenLeft, 1);
});

test("唱歌時不走說話的大幅搖頭，動作與手勢照常疊加", () => {
  const at = phrases[2]! + 300;
  const speaking = perform(song, phrases, at, { state: "speaking" });
  assert.deepStrictEqual(speaking, perform(song, phrases, at));
  const base = perform(song, phrases, at);
  const acted = perform(song, phrases, at, { action: { duration: 2, pose: { headYaw: 0.3 } }, elapsed: 1 });
  assert.ok(Math.abs(acted.headYaw - base.headYaw - 0.3) < 1e-9);
  const nudged = perform(song, phrases, at, { offset: { angleX: 0, angleY: 6, angleZ: 0, posX: 0, posY: 0, posZ: 0, eyeX: 0, eyeY: 0, brows: 0, eyeOpenBoost: 0 } });
  assert.ok(Math.abs(nudged.headPitch - base.headPitch - 0.2) < 1e-9);
});

test("嵌入舞台頁的表演函式可解析並在沒有模組環境下執行", () => {
  const script = avatarScript();
  assert.doesNotThrow(() => new Function(script));
  const api = runInNewContext(script + ";\nconst demoSong = " + demoSong.toString() + "; ({ buildPhrases, sampleCue, mixPose, syncTimeline, demoSong })");
  const remote = api.demoSong();
  assert.deepEqual(JSON.parse(JSON.stringify(remote)), JSON.parse(JSON.stringify(song)));
  const list = api.buildPhrases(remote.values, remote.frameMs);
  assert.deepEqual(Array.from(list), phrases);
  for (const ms of [-200, 1000, 5200, 18650, 27000, 39000, 45000]) {
    const cue = api.sampleCue(remote, list, ms);
    assert.deepEqual(JSON.parse(JSON.stringify(cue)), JSON.parse(JSON.stringify(sampleCue(song, phrases, ms))));
    const input = { time: 3 + ms / 1000, state: "idle", blink: 1, side: 1, singing: true, mouth: 0.4 } as const;
    assert.deepEqual({ ...api.mixPose({ ...input, cue }) }, mixPose({ ...input, cue }));
  }
});

test("試唱只出現在本機預覽頁，正式舞台以人聲標記決定是否演出", () => {
  assert.doesNotThrow(() => new Function(previewScript));
  const options = {
    clientId: "1", basePath: "", hasLive2dVendor: true, fadeMs: 4000,
  } as unknown as Parameters<typeof renderActivityHtml>[0];
  const stage = renderActivityHtml({ ...options, allowDevPreview: false });
  const preview = renderActivityHtml({ ...options, allowDevPreview: true });
  assert.ok(!stage.includes("demoSong") && !stage.includes("試唱"));
  assert.ok(preview.includes("const demoSong = ") && preview.includes("只用舊動畫"));
  assert.ok(stage.includes("const sampleCue = ") && stage.includes("ls.vocal === true"));
  for (const html of [stage, preview]) {
    for (const [, body] of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => new Function(body!), "頁面腳本應為合法語法");
    }
  }
});

function fastSong(periods: number[]): CueSource {
  const beats = [0];
  for (const period of periods) beats.push(beats[beats.length - 1]! + period);
  const frames = Math.ceil(beats[beats.length - 1]! / 50);
  return {
    frameMs: 50, vocal: true, values: new Array(frames).fill(0.5),
    performance: { frameMs: 50, pitch: [], pitchLow: 58, pitchHigh: 69, energyMs: 500, energy: [0.9], beats },
  };
}

test("快歌以兩拍當一拍律動，拍長在門檻邊浮動時不跳動", () => {
  // 每分鐘 170 拍：身體起伏的自相關在兩拍處高、一拍處低
  const period = 60000 / 170;
  const fast = fastSong(new Array(120).fill(period));
  const list = buildPhrases(fast.values, fast.frameMs);
  assert.equal(sampleCue(fast, list, 5000).beat!.half, 1);
  assert.equal(sampleCue(song, phrases, 5000).beat!.half, 0);
  const step = period / 24;
  const series: number[] = [];
  for (let i = 0; i < 24 * 80; i++) series.push(perform(fast, list, 2000 + i * step, { time: 7 }).bodyPitch);
  const mean = series.reduce((a, b) => a + b, 0) / series.length;
  const relate = (lag: number) => {
    let top = 0, bottom = 0;
    for (let i = 0; i < series.length; i++) {
      bottom += (series[i]! - mean) ** 2;
      if (i + lag < series.length) top += (series[i]! - mean) * (series[i + lag]! - mean);
    }
    return top / bottom;
  };
  assert.ok(relate(48) > 0.8, "兩拍處自相關 " + relate(48));
  assert.ok(relate(24) < 0.3, "一拍處自相關 " + relate(24));

  // 拍長在門檻上下各種位置、逐拍 ±15 ms 浮動，半拍化程度整段不變，相鄰幀變化仍在上限內
  for (const center of [405, 420, 430, 440, 455]) {
    let seed = center;
    const jitter = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return center + (seed / 2147483648 * 2 - 1) * 15; };
    const shaky = fastSong(Array.from({ length: 80 }, jitter));
    const marks = buildPhrases(shaky.values, shaky.frameMs);
    const halves = new Set<number>();
    let last: Pose | undefined;
    for (let ms = 1000; ms < 30000; ms += 1000 / 60) {
      halves.add(sampleCue(shaky, marks, ms).beat!.half);
      const pose = perform(shaky, marks, ms);
      if (last) {
        for (const axis of AXES) {
          assert.ok(Math.abs(pose[axis] - last[axis]) < 0.08, center + " ms：" + axis + " 在 " + ms + " ms 跳動 " + (pose[axis] - last[axis]));
        }
      }
      last = pose;
    }
    assert.equal(halves.size, 1, "同一段播放中半拍化程度不變");
  }
});

test("試唱歌曲可指定速度，各速度長度相近且快歌走兩拍律動", () => {
  assert.deepEqual(demoSong(100), song);
  assert.equal(song.durationMs, 45600);
  for (const bpm of [80, 100, 128, 170]) {
    const fast = demoSong(bpm), p = fast.performance;
    assert.ok(Math.abs(fast.durationMs - 45000) < 4500, bpm + " BPM 長度 " + fast.durationMs);
    assert.equal(fast.values.length, p.pitch.length);
    assert.ok(Math.abs(p.beats[1]! - 60000 / bpm) < 0.1 && p.beats[p.beats.length - 1]! <= fast.durationMs + 0.1);
    assert.deepEqual(fast.sections.map(s => s[1]), ["前奏", "主歌", "副歌", "間奏", "副歌"]);
    const list = buildPhrases(fast.values, fast.frameMs);
    assert.ok(list.length >= 12, bpm + " BPM 樂句數 " + list.length / 2);
    assert.ok(fast.values.every((v, i) => (v > 0) === (p.pitch[i]! > 0)), "有聲的格都有音高");
    assert.equal(sampleCue(fast, list, 20000).beat!.half, bpm > 140 ? 1 : 0);
    let last: Pose | undefined;
    for (let ms = 0; ms < fast.durationMs; ms += 1000 / 60) {
      const pose = perform(fast, list, ms);
      if (last) for (const axis of AXES) assert.ok(Math.abs(pose[axis] - last[axis]) < 0.08, bpm + " BPM " + axis + " 在 " + ms + " ms 跳動");
      last = pose;
    }
  }
});
