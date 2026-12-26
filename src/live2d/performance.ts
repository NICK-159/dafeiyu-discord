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
  /** 此刻的母音嘴型：spread 為 -1（收圓）到 1（橫展），open 為 0（小開）到 1（大開）。表演譜沒有嘴型時為 null。 */
  shape: { spread: number; open: number } | null;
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

  let shape: SingingCue["shape"] = null;
  const spread = perf?.spread, open = perf?.open;
  if (perf && Array.isArray(spread) && Array.isArray(open) && spread.length && spread.length === open.length
      && perf.frameMs > 0) {
    // 前後約 80 ms 的三角加權：換母音時嘴形漸變，又不像事後緩動那樣落後於字
    const x = t / perf.frameMs, last = spread.length - 1;
    let s = 0, o = 0, total = 0;
    for (let j = Math.floor(x) - 1; j <= Math.floor(x) + 2; j++) {
      const w = Math.max(0, 1 - Math.abs(j - x) / 1.6);
      const k = Math.min(last, Math.max(0, j));
      s += w * spread[k]!;
      o += w * open[k]!;
      total += w;
    }
    shape = { spread: s / total, open: o / total };
  }

  return {
    beat, energy, pitch, tone, held, sustain, phraseIn, phraseOut, inPhrase, phraseAge, shape,
    rest: phraseIn > 2500 && phraseOut > 2500,
  };
}

/** 舞台效果的強度。zoom 為鏡頭倍率，rate 為每秒粒子數，其餘介於 0 到 1。 */
export interface StageLook { zoom: number; wash: number; pulse: number; spot: number; rate: number; }

/** 此刻舞台該有的樣子。沒有唱歌或沒有表演提示時，只留不需要拍點的部分。 */
export function stageTarget(cue: SingingCue | null, singing: boolean, reduced: boolean,
  chorusAge: number | null = null): StageLook {
  const look = { zoom: 1, wash: 0, pulse: 0, spot: 0, rate: 0 };
  if (!singing) return look;
  look.wash = 0.4;
  // 聚光唱歌時一直淡淡亮著，封面色才不會只有副歌看得到
  const BASE_SPOT = 0.54;
  look.spot = reduced ? 0 : BASE_SPOT;
  if (!cue) return look;
  const ease = (v: number) => { const x = Math.min(1, Math.max(0, v)); return x * x * (3 - 2 * x); };
  const energy = Math.min(1, Math.max(0, cue.energy));
  const gap = ease((Math.min(cue.phraseIn, cue.phraseOut) - 1800) / 1200);
  look.wash = 0.3 + 0.6 * energy * (1 - 0.4 * gap);
  if (reduced) return look;
  // 鏡頭、聚光、光點都只認副歌段落，才會同進同出；跟著能量高低走的話，偏滿的歌會整首都在高潮
  const chorus = chorusAge === null ? 0 : 1 - gap;
  // 進副歌推最近，之後緩緩回穩
  const push = chorusAge === null ? 0 : 0.095 + 0.03 * (1 - ease(chorusAge / 10000));
  const near = Math.min(1.14, 1 + push + 0.02 * Math.min(1, Math.max(0, cue.sustain)));
  // 間奏退得比原位遠一點，下一段推近才有落差
  look.zoom = near + (0.97 - near) * gap;
  look.spot = BASE_SPOT + (1 - BASE_SPOT) * chorus;
  const singingNow = cue.inPhrase || cue.phraseIn < 500;
  look.rate = cue.rest ? 0 : (singingNow ? 0.5 : 0) + 9 * chorus;
  const beat = cue.beat;
  if (beat) {
    // 拍點後快速亮起再衰減，頭尾都是 0 才不會閃一下
    const hit = (x: number) => {
      const u = x - Math.floor(x);
      return u < 0.18 ? ease(u / 0.18) : (1 - (u - 0.18) / 0.82) ** 3;
    };
    const bp = beat.index + beat.phase;
    const half = Math.min(1, Math.max(0, beat.half));
    look.pulse = (hit(bp) * (1 - half) + hit(bp / 2) * half) *
      Math.min(1, Math.max(0, beat.strength)) * (0.35 + 0.65 * energy) * (1 - gap);
  }
  return look;
}

/** 往目標緩動。唱歌中鏡頭與光要花數秒，停下來則在 1 秒內收乾淨。 */
export function easeStage(now: StageLook, goal: StageLook, dt: number, singing: boolean): StageLook {
  const step = Math.min(0.1, Math.max(0, dt || 0));
  const move = (from: number, to: number, tau: number) => {
    const next = from + (to - from) * (1 - Math.exp(-step / tau));
    return Math.abs(next - to) < 0.0005 ? to : next;
  };
  // 鏡頭、聚光、光點用同一組時間，看起來才是同一件事。進得快才有衝勁，退得慢一點才不暈
  const paced = (from: number, to: number) => move(from, to, !singing ? 0.17 : to > from ? 0.8 : 1.5);
  return {
    zoom: paced(now.zoom, goal.zoom),
    wash: move(now.wash, goal.wash, singing ? 1.2 : 0.17),
    pulse: move(now.pulse, goal.pulse, 0.04),
    spot: paced(now.spot, goal.spot),
    rate: singing ? paced(now.rate, goal.rate) : move(now.rate, goal.rate, 0.1),
  };
}

/** 依生成率決定這一幀要冒出幾顆。滿額時不累積，空出位置才不會一次噴出來。 */
export function particleBudget(carry: number, rate: number, dt: number, alive: number, cap: number) {
  const total = carry + Math.max(0, rate || 0) * Math.min(0.1, Math.max(0, dt || 0));
  const spawn = Math.min(Math.floor(total), Math.max(0, cap - alive));
  return { spawn, carry: total - Math.floor(total) };
}

/** 從縮圖的 RGBA 像素取主色相，調成固定鮮豔度的燈光色。完全沒有色彩傾向時回傳 null。 */
export function coverTone(data: ArrayLike<number>): [number, number, number] | null {
  // 依色相分 12 桶，以飽和度加權，避免大片黑底或膚色平均成灰色
  const pick = (minChroma: number, minValue: number) => {
    const weight = new Array(12).fill(0), x = new Array(12).fill(0), y = new Array(12).fill(0);
    for (let i = 0; i + 3 < data.length; i += 4) {
      const r = data[i]! / 255, g = data[i + 1]! / 255, b = data[i + 2]! / 255;
      const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
      if (d < minChroma || max < minValue) continue;
      const hue = ((max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4) + 6) % 6;
      const bin = Math.floor(hue * 2) % 12, w = d * d;
      weight[bin] += w;
      x[bin] += w * Math.cos(hue * Math.PI / 3);
      y[bin] += w * Math.sin(hue * Math.PI / 3);
    }
    const best = weight.indexOf(Math.max(...weight));
    return weight[best] > data.length / 4 * minChroma * minChroma * 0.2
      ? (Math.atan2(y[best], x[best]) / (Math.PI * 2) + 1) % 1 : null;
  };
  // 暗色或粉淡的封面沒有鮮色可取時，再放寬找一次色相
  const h = pick(0.15, 0.2) ?? pick(0.06, 0.08);
  if (h === null) return null;
  // 固定彩度與明度：任何封面都不會變成刺眼或髒掉的燈
  const channel = (n: number) => {
    const k = (n + h * 12) % 12;
    return Math.round(255 * (0.58 - 0.34 * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}

/** 本地應援限流：一秒內最多三次。允許時把時間記進 recent。 */
export function allowCheer(recent: number[], now: number): boolean {
  while (recent.length && now - recent[0]! >= 1000) recent.shift();
  if (recent.length >= 3) return false;
  recent.push(now);
  return true;
}

/** 依嘴型時間軸判斷歌曲是否自然唱完。停止或切歌會讓時間軸提早消失，回傳 drop。 */
export function curtainDue(endAt: number, present: boolean, singing: boolean, now: number): "wait" | "bow" | "drop" {
  // 伺服器的停止訊息可能比本機時間軸略早到，容許一點誤差
  if (now >= endAt - 1200 && (!present || now >= endAt)) return "bow";
  return present && singing ? "wait" : "drop";
}

/** 本機預覽與測試用的合成歌曲：前奏、主歌、副歌、間奏、副歌，預設每分鐘 100 拍。各種速度都約 45 秒。間奏要夠長，才看得到道具編排。 */
export function demoSong(bpm = 100): CueSource & { performance: SongPerformance; durationMs: number; sections: [number, string][];
  lyrics: { t: number; text: string }[] } {
  const frameMs = 50, beatMs = 60000 / bpm, energyMs = 500;
  // 快歌的旋律以兩拍當一拍唱，句尾的換氣才夠長
  const unit = beatMs < 440 ? 2 : 1;
  const plan = ([["前奏", 8, 0.2], ["主歌", 20, 0.35], ["副歌", 16, 0.9], ["間奏", 16, 0.3], ["副歌", 16, 0.95]] as [string, number, number][])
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
  const spread: number[] = new Array(frames).fill(0);
  const open: number[] = new Array(frames).fill(0.5);
  // 逐音輪替的 [spread, open]：あ、い、う、え、お
  const vowels = [[0, 1], [1, 0.2], [-1, 0.15], [0.7, 0.55], [-0.8, 0.65]];
  let sung = 0;
  // 示範歌詞：中日文與一句長句，檢查字型和換行
  const words = ["晨光輕輕灑在海面上", "小魚排隊游過窗前", "きょうも いい風が吹いている", "把昨天的煩惱摺成紙船，讓它順著水流慢慢漂到很遠很遠的地方去",
    "ゆっくり歩いて帰ろう", "一起唱吧 不用害羞", "あしたもここで会えるかな"];
  const lyrics: { t: number; text: string }[] = [];
  const energy: number[] = [];
  const sections: [number, string][] = [];
  let at = 0;
  for (const [label, beats, level] of plan) {
    sections.push([at, label]);
    for (let bar = 0; bar * 4 * unit < beats && label !== "前奏" && label !== "間奏"; bar++) {
      const line = label === "主歌" ? verse : bar % 2 ? hookB : hookA;
      let cursor = at + bar * 4 * unit * beatMs;
      lyrics.push({ t: Math.round(cursor), text: words[lyrics.length % words.length]! });
      for (const [units, midi] of line) {
        const length = units! * unit * beatMs;
        const first = Math.round(cursor / frameMs), size = Math.round(length / frameMs);
        const vowel = vowels[sung++ % vowels.length]!;
        for (let i = 0; i < size; i++) {
          const p = (i + 0.5) / size;
          values[first + i] = Math.round((label === "主歌" ? 0.55 : 0.9) * (0.45 + 0.55 * Math.sin(p * Math.PI) ** 0.6) * 1000) / 1000;
          const vibrato = i * frameMs > 400 ? Math.sin(i * frameMs * 0.0345) * 0.3 : 0;
          pitch[first + i] = Math.round((midi! + vibrato) * 10) / 10;
          spread[first + i] = vowel[0]!;
          open[first + i] = vowel[1]!;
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
    frameMs, values, vocal: true, durationMs, sections, lyrics,
    performance: { frameMs, pitch, spread, open, pitchLow: 58, pitchHigh: 69, energyMs, energy, beats },
  };
}
