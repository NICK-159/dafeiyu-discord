import type { SongPerformance } from "../voice/song-performance.js";

// 本檔函式會以 toString() 嵌入舞台頁，不可引用模組層級的常數或其他函式。

/** 取樣表演提示所需的嘴型時間軸，欄位與舞台的 lipSync 相同。 */
export interface CueSource {
  frameMs: number;
  values: number[];
  vocal?: boolean;
  performance?: SongPerformance;
}

/** 唱歌時每一幀的表演提示。時間單位皆為毫秒。 */
export interface SingingCue {
  /** 距上一拍的進度、第幾拍及拍長；拍點不可靠時為 null。strength 在外推的頭尾幾拍由 1 漸減到 0。
   * half 為律動改以兩拍當一拍的程度（0 到 1），依整段的平均拍長決定，同一段播放中不變。 */
  beat: { phase: number; index: number; period: number; strength: number; half: number } | null;
  /** 段落能量，0 到 1。沒有表演譜時為 0.5。 */
  energy: number;
  /** 相對整首音域的音高，約 -1.2 到 1.2；此刻沒有音高時為 null。 */
  pitch: number | null;
  /** 前後約 200 ms 的平均音高，沒有音高的格以 0 計，連續不跳動。 */
  tone: number;
  /** 目前這個音已持續多久。 */
  held: number;
  /** 長音程度，0 到 1。音結束後約半秒內平順退回。 */
  sustain: number;
  /** 距下一句開始多久；句中為 0，之後沒有句子為 Infinity。 */
  phraseIn: number;
  /** 上一句結束後過了多久；句中為 0，之前沒有句子為 Infinity。 */
  phraseOut: number;
  inPhrase: boolean;
  /** 本句已唱多久。 */
  phraseAge: number;
  /** 是否處於前奏或間奏等長空檔。 */
  rest: boolean;
}

/** 從嘴型時間軸找出樂句，回傳 [開始, 結束, ...]。保證句長至少 300 ms、句距至少 350 ms。 */
export function buildPhrases(values: number[], frameMs: number): number[] {
  const out: number[] = [];
  if (!Array.isArray(values) || !(frameMs > 0)) return out;
  let start = -1, last = -1;
  const close = () => {
    if (start >= 0 && (last + 1 - start) * frameMs >= 300) out.push(start * frameMs, (last + 1) * frameMs);
  };
  for (let i = 0; i < values.length; i++) {
    if (!(values[i]! > 0.05)) continue;
    if (start < 0) start = i;
    else if ((i - last - 1) * frameMs >= 350) { close(); start = i; }
    last = i;
  }
  close();
  return out;
}

/** 取得指定時間的表演提示。沒有表演譜時只有樂句資訊。 */
export function sampleCue(lipSync: CueSource, phrases: number[], elapsedMs: number): SingingCue {
  const t = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  const perf = lipSync.performance;

  const count = phrases.length >> 1;
  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (phrases[mid * 2]! <= t) lo = mid + 1; else hi = mid;
  }
  let inPhrase = false, phraseAge = 0, phraseIn = Infinity, phraseOut = Infinity;
  if (lo > 0 && t < phrases[lo * 2 - 1]!) {
    inPhrase = true;
    phraseAge = t - phrases[lo * 2 - 2]!;
    phraseIn = phraseOut = 0;
  } else {
    if (lo > 0) phraseOut = t - phrases[lo * 2 - 1]!;
    if (lo < count) phraseIn = phrases[lo * 2]! - t;
  }

  let beat: SingingCue["beat"] = null;
  const beats = perf?.beats;
  if (Array.isArray(beats) && beats.length >= 2) {
    const n = beats.length;
    let a = 0, b = n;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (beats[mid]! <= t) a = mid + 1; else b = mid;
    }
    const i = a - 1;
    if (i >= 0 && i < n - 1) {
      const period = beats[i + 1]! - beats[i]!;
      if (period > 0) beat = { phase: (t - beats[i]!) / period, index: i, period, strength: 1, half: 0 };
    } else {
      // 頭尾各以相鄰拍長外推四拍，之後視為沒有拍點
      const period = i < 0 ? beats[1]! - beats[0]! : beats[n - 1]! - beats[n - 2]!;
      const pos = i < 0 ? (t - beats[0]!) / period : n - 1 + (t - beats[n - 1]!) / period;
      if (period > 0 && pos >= -4 && pos < n + 3) {
        const index = Math.floor(pos);
        beat = { phase: pos - index, index, period, strength: i < 0 ? 1 + pos / 4 : 1 - (pos - n + 1) / 4, half: 0 };
      }
    }
    if (beat) {
      // 快歌（常是速度被估成兩倍）每拍都起伏會像在抖。逐拍的拍長會浮動，用整段平均才不會在門檻邊來回切換。
      const v = Math.min(1, Math.max(0, (440 - (beats[n - 1]! - beats[0]!) / (n - 1)) / 40));
      beat.half = v * v * (3 - 2 * v);
    }
  }

  let energy = 0.5;
  const levels = perf?.energy;
  if (perf && Array.isArray(levels) && levels.length && perf.energyMs > 0) {
    const x = Math.min(levels.length - 1, Math.max(0, t / perf.energyMs));
    const i = Math.floor(x);
    const e0 = levels[i]!, e1 = levels[Math.min(levels.length - 1, i + 1)]!;
    energy = Math.min(1, Math.max(0, e0 + (e1 - e0) * (x - i)));
  }

  let pitch: number | null = null, tone = 0, held = 0, sustain = 0;
  const notes = perf?.pitch;
  if (perf && Array.isArray(notes) && notes.length && perf.frameMs > 0) {
    const frame = perf.frameMs;
    const mid = (perf.pitchLow + perf.pitchHigh) / 2;
    const half = Math.max(2, (perf.pitchHigh - perf.pitchLow) / 2);
    const voiced = (i: number) => notes[i]! > 0;
    const norm = (midi: number) => Math.min(1.2, Math.max(-1.2, (midi - mid) / half));
    const x = t / frame;
    const i0 = Math.floor(x);
    if (voiced(i0)) {
      const next = voiced(i0 + 1) ? notes[i0 + 1]! : notes[i0]!;
      pitch = norm(notes[i0]! + (next - notes[i0]!) * (x - i0));
    }
    for (let j = i0 - 3; j <= i0 + 4; j++) {
      if (voiced(j)) tone += Math.max(0, 1 - Math.abs(j - x) / 4) * norm(notes[j]!);
    }
    tone /= 4;

    // 同一個音：相鄰格連續，且離該音起點不超過一個半音。結果只取決於格位，逐幀查詢不會跳動。
    const noteStart = (k: number) => {
      let run = k;
      while (run > 0 && k - run < 400 && voiced(run - 1) && Math.abs(notes[run]! - notes[run - 1]!) <= 1) run--;
      let start = run, anchor = notes[run]!;
      for (let j = run + 1; j <= k; j++) {
        if (Math.abs(notes[j]! - anchor) > 1) { start = j; anchor = notes[j]!; }
      }
      return start;
    };
    const ramp = (ms: number) => {
      const v = Math.min(1, Math.max(0, (ms - 600) / 900));
      return v * v * (3 - 2 * v);
    };
    let k = i0;
    if (voiced(i0)) {
      const start = noteStart(i0);
      held = (x - start) * frame;
      sustain = ramp(held);
      k = start - 1;
    }
    // 剛結束的長音在半秒內淡出，避免換音瞬間睜眼
    for (let n = 0; n < 3; n++) {
      while (k >= 0 && !voiced(k) && (x - k - 1) * frame < 500) k--;
      const ago = (x - k - 1) * frame;
      if (k < 0 || !voiced(k) || ago >= 500) break;
      const start = noteStart(k);
      const fade = 1 - ago / 500;
      sustain = Math.max(sustain, ramp((k + 1 - start) * frame) * fade * fade * (3 - 2 * fade));
      k = start - 1;
    }
  }

  return {
    beat, energy, pitch, tone, held, sustain, phraseIn, phraseOut, inPhrase, phraseAge,
    rest: phraseIn > 2500 && phraseOut > 2500,
  };
}

/** 本機預覽與測試用的合成歌曲：前奏、主歌、副歌、間奏、副歌，預設每分鐘 100 拍。各種速度都約 40 秒。 */
export function demoSong(bpm = 100): CueSource & { performance: SongPerformance; durationMs: number; sections: [number, string][] } {
  const frameMs = 50, beatMs = 60000 / bpm, energyMs = 500;
  // 快歌的旋律以兩拍當一拍唱，句尾的換氣才夠長
  const unit = beatMs < 440 ? 2 : 1;
  const plan = ([["前奏", 8, 0.2], ["主歌", 20, 0.35], ["副歌", 16, 0.9], ["間奏", 8, 0.3], ["副歌", 16, 0.95]] as [string, number, number][])
    .map(([label, beats, level]): [string, number, number] => [label, Math.max(1, Math.round(beats * bpm / 400 / unit)) * 4 * unit, level]);
  // 每句四個單位：[音長（單位數）, MIDI] 依序排列，句尾留白換氣
  const verse = [[0.5, 57], [0.5, 59], [0.5, 60], [0.5, 62], [0.5, 60], [0.75, 59]];
  const hookA = [[0.5, 64], [0.5, 67], [2.25, 71]];
  const hookB = [[0.5, 69], [0.5, 67], [0.5, 65], [0.5, 64], [1.25, 62]];
  const totalBeats = plan.reduce((sum, part) => sum + part[1], 0);
  const durationMs = totalBeats * beatMs;
  const frames = Math.round(durationMs / frameMs);
  const values: number[] = new Array(frames).fill(0);
  const pitch: number[] = new Array(frames).fill(0);
  const energy: number[] = [];
  const sections: [number, string][] = [];
  let at = 0;
  for (const [label, beats, level] of plan) {
    sections.push([at, label]);
    for (let bar = 0; bar * 4 * unit < beats && label !== "前奏" && label !== "間奏"; bar++) {
      const line = label === "主歌" ? verse : bar % 2 ? hookB : hookA;
      let cursor = at + bar * 4 * unit * beatMs;
      for (const [units, midi] of line) {
        const length = units! * unit * beatMs;
        const first = Math.round(cursor / frameMs), size = Math.round(length / frameMs);
        for (let i = 0; i < size; i++) {
          const p = (i + 0.5) / size;
          values[first + i] = Math.round((label === "主歌" ? 0.55 : 0.9) * (0.45 + 0.55 * Math.sin(p * Math.PI) ** 0.6) * 1000) / 1000;
          const vibrato = i * frameMs > 400 ? Math.sin(i * frameMs * 0.0345) * 0.3 : 0;
          pitch[first + i] = Math.round((midi! + vibrato) * 10) / 10;
        }
        cursor += length;
      }
    }
    at += beats * beatMs;
    while (energy.length * energyMs < at) energy.push(level);
  }
  const beats: number[] = [];
  for (let i = 0; i <= totalBeats; i++) beats.push(Math.round(i * beatMs * 10) / 10);
  return {
    frameMs, values, vocal: true, durationMs, sections,
    performance: { frameMs, pitch, pitchLow: 58, pitchHigh: 69, energyMs, energy, beats },
  };
}
