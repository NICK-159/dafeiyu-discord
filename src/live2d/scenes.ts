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

/** 一段副歌：能量明顯上升後維持在這首歌偏高處的區間。score 越大，轉折越明顯。 */
export interface ChorusSection { start: number; end: number; score: number; }

/** 找出副歌段落，鏡頭與高昂姿態共用。實際歌曲的能量多半偏高且各首不同，固定門檻會把大半首都算進去，
 * 所以高低跟著這首歌自己的分佈走，並且只從能量上升的轉折處起算。 */
export function chorusSections(lipSync: CueSource, phrases: number[]): ChorusSection[] {
  const energy = lipSync.performance?.energy, step = lipSync.performance?.energyMs ?? 0;
  if (!phrases.length || !energy?.length || !(step > 0)) return [];
  const duration = lipSync.values.length * lipSync.frameMs;
  const total = [0];
  for (const level of energy) total.push(total[total.length - 1]! + level);
  const mean = (from: number, to: number) => {
    const a = Math.max(0, from), b = Math.min(energy.length, to);
    return b > a ? (total[b]! - total[a]!) / (b - a) : 0;
  };
  const span = (ms: number) => Math.max(1, Math.round(ms / step));

  const sung: number[] = [];
  for (let i = 0, k = 0; i < energy.length; i++) {
    while (k < phrases.length && phrases[k + 1]! <= i * step) k += 2;
    if (k < phrases.length && phrases[k]! - 500 <= i * step) sung.push(i);
  }
  if (!sung.length) return [];
  const sorted = sung.map(i => energy[i]!).sort((a, b) => a - b);
  const high = sorted[Math.floor(sorted.length * 0.6)]!;

  const rises: { i: number; floor: number; score: number }[] = [];
  const voice = [0];
  for (const i of sung) voice.push(voice[voice.length - 1]! + energy[i]!);
  // 開唱的頭幾秒從靜音爬起來，不算副歌進來
  for (let n = span(3000); n < sung.length; n++) {
    const i = sung[n]!;
    // 能量可能在間奏裡就爬上去了，所以也和前面幾秒的歌聲比，取較低者
    const count = Math.min(n, span(6000));
    const earlier = (voice[n]! - voice[n - count]!) / count;
    const before = Math.min(mean(i - span(6000), i), earlier), after = mean(i, i + span(8000));
    if (after - before < 0.06 || after < high - 0.04) continue;
    const floor = Math.min((before + after) / 2, after - 0.1);
    // 要從這裡就高起來，不是幾秒後才有一下
    if (mean(i, i + span(2000)) < (before + after) / 2) continue;
    rises.push({ i, floor, score: after - before + after - high });
  }
  rises.sort((a, b) => b.score - a.score || a.i - b.i);

  const sections: ChorusSection[] = [];
  for (const rise of rises) {
    const start = rise.i * step;
    if (sections.some(s => Math.abs(s.start - start) < 16000)) continue;
    // 遇到間奏就結束
    let end = 0;
    for (let k = 0; k < phrases.length; k += 2) {
      if (phrases[k + 1]! + 300 <= start) continue;
      if (end && phrases[k]! + 300 - end >= 5000) break;
      end = phrases[k + 1]! + 300;
    }
    end = Math.min(end, duration - 1500);
    const limit = end;
    // 爬升中的前幾秒還沒到位，不當成掉下來
    for (let j = rise.i + span(3000); j * step < end; j++) {
      if (mean(j, j + span(2000)) < rise.floor) { end = j * step; break; }
    }
    // 能量很快就掉的副歌仍維持約 9 秒，但不超出這一段歌聲；姿態要抬得完，鏡頭和燈光也跟著留住
    if (end - start >= 7000) sections.push({ start, end: Math.max(end, Math.min(start + 9000, limit)), score: rise.score });
  }
  sections.sort((a, b) => a.start - b.start);
  for (let i = 1; i < sections.length; i++) sections[i - 1]!.end = Math.min(sections[i - 1]!.end, sections[i]!.start);
  return sections;
}

/** 此刻進入副歌多久；不在副歌時為 null。 */
export function chorusAge(sections: ChorusSection[], elapsedMs: number): number | null {
  for (const section of sections) {
    if (elapsedMs >= section.start && elapsedMs < section.end) return elapsedMs - section.start;
  }
  return null;
}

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

  const beats = lipSync.performance?.beats;
  if (!beats || beats.length < 2) return scenes;
  // 姿態看久了像卡住：每次最多 16 秒、全曲合計兩成（短歌至少容得下一次），優先給轉折最明顯的副歌
  const chorus: Scene[] = [];
  let budget = Math.max(9000, duration * 0.2);
  for (const section of chorusSections(lipSync, phrases).sort((a, b) => b.score - a.score)) {
    if (chorus.length >= 4) break;
    const start = beats.find(beat => beat >= section.start);
    if (start === undefined || chorus.some(s => start >= s.start && start < s.end + 8000)) continue;
    let limit = Math.min(section.end, start + 16000, start + budget);
    for (const other of chorus) if (other.start > start) limit = Math.min(limit, other.start - 8000);
    let end = start;
    for (let i = beats.length - 1; i >= 0; i--) {
      if (beats[i]! <= limit) { end = beats[i]!; break; }
    }
    // 對齊拍點會少掉零頭
    if (end - start < 7000) continue;
    chorus.push({ slot: "chorus", start, end });
    budget -= end - start;
  }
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
