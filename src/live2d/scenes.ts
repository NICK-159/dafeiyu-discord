import type { CueSource } from "./performance.js";

// 唱歌編排：用模型自帶的動作與表情。槽位對應哪個檔案由校正檔決定，這裡只決定何時做。
// 本檔函式會以 toString() 嵌入舞台頁，不可引用模組層級的常數或其他函式。

export type SceneSlot = "chorus" | "interlude";
export interface Scene { slot: SceneSlot; start: number; end: number; }
/** 各槽位進、出場動畫的長度（毫秒）。沒有列出的槽位不做。 */
export type SceneClips = Partial<Record<SceneSlot, [enter: number, exit: number]>>;
/** 目前保持中的姿態。fadeAt 表示被打斷，改為原地淡出。 */
export interface HeldPose { slot: SceneSlot; leaving: boolean; at: number; fadeAt: number | null; }
export interface Joy { recent: number[]; until: number; }

/** 整首歌一次排好高昂姿態與間奏道具的時段。事先知道全曲，門檻邊就不會來回抖動，跳轉時也只需照時間查表。 */
export function planScenes(lipSync: CueSource, phrases: number[]): Scene[] {
  const scenes: Scene[] = [];
  if (!phrases.length) return scenes;
  const duration = lipSync.values.length * lipSync.frameMs;

  // 只算句子之間的空檔；前奏與尾奏不拿道具。提早 1.6 秒收，下一句開口前已放下
  for (let i = 2; i < phrases.length; i += 2) {
    const from = phrases[i - 1]!, to = phrases[i]!;
    if (to - from >= 8000) scenes.push({ slot: "interlude", start: from + 1500, end: to - 1600 });
  }
  const length = (s: Scene) => s.end - s.start;
  while (scenes.length > 3) scenes.splice(scenes.indexOf(scenes.reduce((a, b) => length(b) < length(a) ? b : a)), 1);

  const perf = lipSync.performance;
  const beats = perf?.beats, energy = perf?.energy, step = perf?.energyMs ?? 0;
  if (!beats || beats.length < 2 || !energy?.length || !(step > 0)) return scenes;
  const sung: number[] = [];
  for (let i = 0, k = 0; i < energy.length; i++) {
    while (k < phrases.length && phrases[k + 1]! <= i * step) k += 2;
    if (k < phrases.length && phrases[k]! < (i + 1) * step) sung.push(energy[i]!);
  }
  if (!sung.length) return scenes;
  sung.sort((a, b) => a - b);
  // 有些歌整首都很滿，門檻跟著這首歌的分布走；進入與離開分開設，才不會在門檻邊反覆
  const enter = Math.min(0.88, Math.max(0.8, sung[Math.floor(sung.length * 0.6)]!));
  const leave = enter - 0.12;
  const loud: [number, number][] = [];
  for (let i = 0, from = -1, run = 0, on = false; i <= energy.length; i++) {
    const end = i === energy.length;
    if (!on) {
      run = !end && energy[i]! >= enter ? run + 1 : 0;
      if (run * step >= 2000) { on = true; from = (i - run + 1) * step; run = 0; }
    } else {
      run = !end && energy[i]! < leave ? run + 1 : 0;
      if (end || run * step >= 1500) { loud.push([from, (i - run + (run ? 1 : 0)) * step]); on = false; run = 0; }
    }
  }

  const chorus: Scene[] = [];
  let free = 0;
  for (const [from, to] of loud) {
    // 遇到間奏就分段：收回姿態，下一句再重新進入
    const blocks: [number, number][] = [];
    for (let i = 0; i < phrases.length; i += 2) {
      const a = Math.max(from, phrases[i]!), b = Math.min(to, phrases[i + 1]! + 300);
      if (b <= a) continue;
      const last = blocks[blocks.length - 1];
      if (last && phrases[i]! - last[1] < 5000) last[1] = b;
      else blocks.push([a, b]);
    }
    for (const [a, b] of blocks) {
      const limit = Math.min(b, duration - 1500);
      // 一直很滿的長段落，做 30 秒就放下休息，之後再抬起
      for (let at = Math.max(a, free); at < limit;) {
        const start = beats.find(beat => beat >= at);
        if (start === undefined) break;
        let end = Math.min(limit, start + 30000);
        for (let i = beats.length - 1; i >= 0; i--) {
          if (beats[i]! <= end) { end = beats[i]!; break; }
        }
        if (end - start < 6000) break;
        chorus.push({ slot: "chorus", start, end });
        free = at = end + 8000;
      }
    }
  }
  while (chorus.length > 4) chorus.splice(chorus.indexOf(chorus.reduce((a, b) => length(b) < length(a) ? b : a)), 1);
  return scenes.concat(chorus).sort((a, b) => a.start - b.start);
}

/** 此刻該保持哪個姿態。 */
export function sceneAt(plan: Scene[], elapsedMs: number): SceneSlot | null {
  for (const scene of plan) {
    if (elapsedMs >= scene.start && elapsedMs < scene.end) return scene.slot;
  }
  return null;
}

/** 推進保持中的姿態。進場與出場都會播完，換姿態一定先出場；interrupt 時改為 300 毫秒淡出。 */
export function stepHeld(held: HeldPose | null, want: SceneSlot | null, now: number, clips: SceneClips,
  interrupt: boolean): HeldPose | null {
  const length = held ? clips[held.slot] : undefined;
  if (!held || !length) {
    return want && clips[want] && !interrupt ? { slot: want, leaving: false, at: now, fadeAt: null } : null;
  }
  if (held.fadeAt !== null) return now - held.fadeAt < 300 ? held : null;
  if (interrupt) return { ...held, fadeAt: now };
  if (held.leaving) return now - held.at < length[1] ? held : null;
  // 出場動畫從抬好的姿勢開始，進場沒播完就切過去手會瞬移
  return want !== held.slot && now - held.at >= length[0] ? { ...held, leaving: true, at: now } : held;
}

/** 這一幀要取哪支動畫的第幾秒。進場播完停在最後一格。 */
export function heldSample(held: HeldPose, now: number, clips: SceneClips) {
  const length = clips[held.slot]![held.leaving ? 1 : 0];
  const age = Math.max(0, now - held.at);
  let weight = Math.min(1, held.leaving ? Math.max(0, length - age) / 180 : age / 120);
  if (held.fadeAt !== null) weight *= Math.max(0, 1 - (now - held.fadeAt) / 300);
  return { leaving: held.leaving, time: Math.min(age, length) / 1000, weight };
}

/** 記一次應援。4 秒內三次就開心 5 秒，之後休息 6 秒，狂點不會讓表情一直掛著。 */
export function joyCheer(joy: Joy, now: number): Joy {
  if (now < joy.until + 6000) return joy;
  const recent = [...joy.recent.filter(t => now - t < 4000), now];
  return recent.length >= 3 ? { recent: [], until: now + 5000 } : { recent, until: joy.until };
}
