import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { avatarScript, sampleCurve } from "../src/activity/avatar-runtime.js";
import { loadActivityModelCatalog } from "../src/activity/model-catalog.js";
import { previewScript } from "../src/activity/model-preview.js";
import { renderActivityHtml } from "../src/activity/activity-page.js";
import { buildPhrases, demoSong, type CueSource } from "../src/live2d/performance.js";
import {
  chorusAge, chorusSections, heldSample, joyCheer, planScenes, sceneAt, stepHeld, type HeldPose, type SceneClips, type SceneSlot,
} from "../src/live2d/scenes.js";

const plan = (song: CueSource) => planScenes(song, buildPhrases(song.values, song.frameMs));

/** 依段落 [秒, 能量, 有沒有唱] 合成一首歌，每分鐘 120 拍。 */
function track(parts: [number, number, boolean][], beats = true): CueSource {
  const values: number[] = [], energy: number[] = [];
  for (const [seconds, level, sung] of parts) {
    // 每 4 秒一句，句尾換氣 0.5 秒
    for (let i = 0; i < seconds * 20; i++) values.push(sung && i % 80 < 70 ? 0.6 : 0);
    for (let i = 0; i < seconds * 2; i++) energy.push(level);
  }
  const marks = beats ? Array.from({ length: values.length / 10 }, (_, i) => i * 500) : [];
  return { frameMs: 50, values, vocal: true,
    performance: { frameMs: 50, pitch: [], pitchLow: 0, pitchHigh: 0, energyMs: 500, energy, beats: marks } };
}

const choruses = (song: CueSource) => plan(song).filter(s => s.slot === "chorus");
const seconds = (list: { start: number; end: number }[]) => list.reduce((sum, s) => sum + s.end - s.start, 0);

test("副歌剛進來時在拍點抬起、十幾秒內放下；長間奏拿道具並在下一句前放下", () => {
  const song = track([[60, 0.6, true], [30, 0.95, true], [20, 0.3, false], [30, 0.95, true], [60, 0.6, true]]);
  const scenes = plan(song);
  assert.deepEqual(scenes.map(s => s.slot), ["chorus", "interlude", "chorus"]);
  const [first, gap, last] = scenes as [typeof scenes[0], typeof scenes[0], typeof scenes[0]];
  for (const [scene, entry] of [[first, 60000], [last, 110000]] as const) {
    assert.ok(scene.start >= entry - 1000 && scene.start <= entry + 1500 && scene.start % 500 === 0, "轉折處進入 " + scene.start);
    assert.ok(scene.end - scene.start >= 8000 && scene.end - scene.start <= 16000 && scene.end % 500 === 0);
  }
  assert.ok(gap.start >= first.end + 1000, "出場做完才拿道具");
  assert.ok(gap.end <= 110000 - 1600 && gap.end > 105000, "下一句前收回 " + gap.end);
  assert.equal(sceneAt(scenes, first.start), "chorus");
  assert.equal(sceneAt(scenes, first.end), null);
  assert.equal(sceneAt(scenes, 10000), null);
});

test("能量整首偏高的歌只取相對高點：有次數、長度、間隔與總佔比上限", () => {
  // 主歌 0.9、副歌 0.98，固定門檻會把整首都當副歌
  const loud = track(Array.from({ length: 16 }, (_, i): [number, number, boolean] => [20, i % 2 ? 0.98 : 0.9, true]));
  const picked = choruses(loud);
  assert.ok(picked.length >= 2 && picked.length <= 4, "次數 " + picked.length);
  assert.ok(seconds(picked) <= 320000 * 0.2, "佔比 " + seconds(picked));
  picked.forEach((s, i) => {
    assert.ok(s.end - s.start >= 7000 && s.end - s.start <= 16000);
    assert.equal(Math.floor(s.start / 20000) % 2, 1, "只在較高的段落 " + s.start);
    if (i) assert.ok(s.start - picked[i - 1]!.end >= 8000);
  });
  // 名額有限時給轉折最大的那幾段
  const ranked = track([[60, 0.5, true], [20, 0.8, true], [60, 0.5, true], [20, 0.99, true], [40, 0.5, true]]);
  assert.ok(choruses(ranked).some(s => s.start >= 139000 && s.start <= 142000));
  assert.deepEqual(plan(track([[400, 0.95, true]])), [], "沒有起伏就不硬挑");
  const blips = track([[30, 0.3, true], [2, 0.95, true], [30, 0.3, true], [3, 0.95, true], [30, 0.3, true]]);
  assert.deepEqual(plan(blips), [], "太短的高能量不抬手");
});

test("副歌段落：能量下降或遇到間奏就結束，間奏裡爬升的能量在開唱時仍算進副歌", () => {
  const sections = (song: CueSource) => chorusSections(song, buildPhrases(song.values, song.frameMs));
  const [one, ...rest] = sections(track([[30, 0.4, true], [40, 0.95, true], [20, 0.4, true]]));
  assert.equal(rest.length, 0);
  assert.ok(Math.abs(one!.start - 30000) <= 1500 && Math.abs(one!.end - 70000) <= 1500, JSON.stringify(one));
  assert.equal(chorusAge([one!], one!.start + 500), 500);
  assert.equal(chorusAge([one!], one!.end), null);
  for (const pose of choruses(track([[60, 0.6, true], [30, 0.95, true], [60, 0.6, true]]))) {
    const around = sections(track([[60, 0.6, true], [30, 0.95, true], [60, 0.6, true]]));
    assert.ok(around.some(s => pose.start >= s.start && pose.end <= s.end), "姿態落在副歌段落內");
  }
  const climbed = sections(track([[30, 0.4, true], [15, 0.95, false], [30, 0.95, true]]));
  assert.equal(climbed.length, 1);
  assert.ok(climbed[0]!.start >= 44000 && climbed[0]!.start <= 46000, String(climbed[0]!.start));
  assert.deepEqual(sections({ ...track([[30, 0.9, true]]), performance: undefined }), []);
});

test("沒有拍點或表演譜時只做間奏道具；沒有人聲什麼都不做", () => {
  const parts: [number, number, boolean][] = [[20, 0.3, true], [20, 0.95, true], [12, 0.3, false], [20, 0.95, true]];
  assert.deepEqual(plan(track(parts, false)).map(s => s.slot), ["interlude"]);
  const bare = track(parts);
  assert.deepEqual(plan({ ...bare, performance: undefined }).map(s => s.slot), ["interlude"]);
  assert.deepEqual(planScenes(bare, []), []);
});

test("合成示範在各種速度都看得到一次舉手、一次道具和兩次副歌", () => {
  for (const bpm of [80, 100, 128, 170]) {
    const song = demoSong(bpm), slots = plan(song).map(s => s.slot);
    assert.deepEqual(slots.sort(), ["chorus", "interlude"], bpm + " BPM");
    assert.equal(chorusSections(song, buildPhrases(song.values, song.frameMs)).length, 2, bpm + " BPM");
  }
});

const clips: SceneClips = { chorus: [1100, 1000], interlude: [1200, 1100] };

/** 以 60 FPS 推進，want 依時間決定。 */
function drive(until: number, want: (ms: number) => SceneSlot | null, interrupt = (_: number) => false, available = clips) {
  let held: HeldPose | null = null;
  const frames: { ms: number; held: HeldPose | null; sample: ReturnType<typeof heldSample> | null }[] = [];
  for (let ms = 0; ms < until; ms += 1000 / 60) {
    held = stepHeld(held, want(ms), ms, available, interrupt(ms));
    frames.push({ ms, held, sample: held && heldSample(held, ms, available) });
  }
  return (ms: number) => frames.find(f => f.ms >= ms)!;
}

test("進場播完停在最後一格，出場播完才釋放", () => {
  const at = drive(10000, ms => ms < 6000 ? "chorus" : null);
  assert.equal(at(500).sample!.leaving, false);
  for (const ms of [1500, 3000, 5900]) {
    assert.deepEqual(at(ms).sample, { leaving: false, time: 1.1, weight: 1 }, ms + " ms 保持最後一格");
  }
  assert.ok(at(6200).sample!.leaving && at(6200).sample!.time < 0.25 && at(6200).sample!.weight === 1, "出場由抬好的姿勢開始");
  assert.ok(at(6950).sample!.weight < 1);
  assert.equal(at(7100).held, null);
  // 保持的數值就是曲線終點
  assert.equal(sampleCurve([0, 0, 0, 1.1, 1], at(3000).sample!.time), 1);
});

test("打斷：進場中先抬完再出場、換姿態先出場、手勢動畫淡出、沒有槽位不做", () => {
  const early = drive(5000, ms => ms < 200 ? "chorus" : null);
  assert.ok(!early(900).sample!.leaving && early(1200).sample!.leaving);
  assert.equal(early(2300).held, null);

  const swap = drive(8000, ms => ms < 3000 ? "chorus" : "interlude");
  assert.ok(swap(3100).held!.slot === "chorus" && swap(3100).held!.leaving);
  assert.ok(swap(4200).held!.slot === "interlude" && !swap(4200).held!.leaving);

  const cut = drive(5000, () => "chorus", ms => ms >= 2000 && ms < 3000);
  assert.ok(cut(2150).sample!.weight > 0 && cut(2150).sample!.weight < 1);
  assert.equal(cut(2400).held, null, "淡出後不卡在舉手");
  assert.equal(cut(2900).held, null, "手勢期間不重新抬起");
  assert.ok(cut(3100).held);

  assert.equal(drive(3000, () => "interlude", () => false, { chorus: [1100, 1000] })(2000).held, null);
  const lost = stepHeld({ slot: "chorus", leaving: false, at: 0, fadeAt: null }, null, 100, {}, false);
  assert.equal(lost, null, "動畫不在時直接放掉");
});

test("數秒內多次應援才開心，幾秒後結束且不能靠狂點延長", () => {
  let joy = { recent: [] as number[], until: -1e9 };
  joy = joyCheer(joy, 100);
  joy = joyCheer(joy, 5000);
  joy = joyCheer(joy, 10000);
  assert.ok(joy.until < 0, "零星應援不觸發");
  for (const t of [11000, 12000]) joy = joyCheer(joy, t);
  assert.equal(joy.until, 17000);
  for (let t = 12100; t < 23000; t += 300) joy = joyCheer(joy, t);
  assert.equal(joy.until, 17000);
  for (const t of [23100, 23400, 23700]) joy = joyCheer(joy, t);
  assert.equal(joy.until, 28700);
});

test("編排函式嵌入頁面後可獨立執行，正式頁與預覽頁腳本都能解析", () => {
  const api = runInNewContext(avatarScript() + "; ({buildPhrases, chorusSections, chorusAge, planScenes, sceneAt, stepHeld, heldSample, joyCheer})");
  const song = demoSong();
  const remote = api.planScenes(song, api.buildPhrases(song.values, song.frameMs));
  assert.deepEqual(JSON.parse(JSON.stringify(remote)), plan(song));
  assert.ok(api.chorusAge(api.chorusSections(song, api.buildPhrases(song.values, song.frameMs)), 30000) !== undefined);
  assert.equal(api.stepHeld(null, "chorus", 0, clips, false).slot, "chorus");
  assert.doesNotThrow(() => new Function(previewScript));
  const options = { clientId: "1", fadeMs: 4000, hasLive2dVendor: true } as unknown as Parameters<typeof renderActivityHtml>[0];
  for (const allowDevPreview of [false, true]) {
    const html = renderActivityHtml({ ...options, allowDevPreview });
    for (const [, body] of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      assert.doesNotThrow(() => new Function(body!));
    }
    assert.equal(html.includes('class="scenes"'), allowDevPreview);
  }
});

test("校正檔的編排槽位嚴格驗證，只有完整有效的槽位生效", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "live2d-scenes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (name: string, data: unknown) => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data));
  };
  save("actor.model3.json", { FileReferences: {} });
  for (const name of ["a/up", "a/down", "b/up"]) save(name + ".motion3.json", {});
  save("face/love.exp3.json", {});
  const load = (singing: unknown, excluded: string[] = []) => {
    save("dafeiyu.model.json", { version: 1, singing });
    return loadActivityModelCatalog(root, excluded)!.profile;
  };
  const ok = load({ chorus: { enter: "a/up.motion3.json", exit: "down.motion3.json" }, cheer: "love.exp3.json" });
  assert.deepEqual(ok.singing, {
    chorus: { enter: "a/up.motion3.json", exit: "a/down.motion3.json" }, cheer: ["face/love.exp3.json"],
  });
  for (const bad of [
    { chorus: { enter: "a/up.motion3.json" } },
    { chorus: { enter: "up.motion3.json", exit: "a/down.motion3.json" } },
    { chorus: { enter: "a/up.motion3.json", exit: "../down.motion3.json" } },
    { chorus: { enter: "a/up.motion3.json", exit: "a/down.motion3.json", loop: true } },
    { interlude: ["a/up.motion3.json", "a/down.motion3.json"] },
    { cheer: ["face/love.exp3.json", "missing.exp3.json"] },
    { cheer: [] },
    { cheer: "a/up.motion3.json" },
    { dance: {} },
    "chorus",
  ]) {
    const profile = load(bad);
    assert.equal(profile.singing, undefined, JSON.stringify(bad));
    assert.ok(profile.warnings.some(w => w.startsWith("singing")), JSON.stringify(bad));
  }
  assert.equal(load({ cheer: "face/love.exp3.json" }, ["love"]).singing, undefined, "排除名單不可繞過");
  assert.equal(load(undefined).singing, undefined);
});
