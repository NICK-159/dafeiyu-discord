import { VOCAL_FRAME_MS } from "./vocal-envelope.js";

/** 整首歌的表演譜，時間原點與嘴型時間軸相同。 */
export interface SongPerformance {
  /** 與 VOCAL_FRAME_MS 相同（50）。 */
  frameMs: number;
  /** 每格一個 MIDI 音高（保留一位小數），0 表示該格沒有主唱音高。 */
  pitch: number[];
  /** 整首有音高格的第 10 百分位 MIDI（切片後不變）。 */
  pitchLow: number;
  /** 整首有音高格的第 90 百分位 MIDI（切片後不變）。 */
  pitchHigh: number;
  /** energy 的格距（500）。 */
  energyMs: number;
  /** 0 到 1 的段落能量，主歌低、副歌高。 */
  energy: number[];
  /** 拍點，距時間原點的毫秒數，遞增；偵測不可靠時為空陣列。 */
  beats: number[];
  /** 母音嘴形，格距與 pitch 相同：-1（收圓：う、お）到 1（橫展：い、え），0 為中性或無法判斷。舊表演譜沒有。 */
  spread?: number[];
  /** 0（小開：い、う）到 1（大開：あ），無法判斷時 0.5；與 spread 同在或同缺。 */
  open?: number[];
}

const ENERGY_MS = 500;
// 人聲音高不會超出這個 MIDI 範圍，超出代表檔案損壞。
const MIDI_MIN = 12, MIDI_MAX = 120;
/** 與播放緩衝區同壽命，不另外保存音訊。 */
const tracks = new WeakMap<Buffer, SongPerformance>();

const numbers = (value: unknown, ok: (n: number) => boolean): value is number[] =>
  Array.isArray(value) && value.every(n => typeof n === "number" && Number.isFinite(n) && ok(n));
const midi = (n: number) => n >= MIDI_MIN && n <= MIDI_MAX;

/** 驗證 performance.py 寫出的 JSON 並掛到播放緩衝區；任何一項不符就整份不用。 */
export function attachPerformance(pcm: Buffer, json: Buffer): boolean {
  const track = parsePerformance(json, pcm.length);
  if (track) tracks.set(pcm, track);
  return track !== undefined;
}

/** 只需要成品長度即可驗證，背景補算不必為此把整首歌留在記憶體。 */
export function parsePerformance(json: Buffer, pcmBytes: number): SongPerformance | undefined {
  const frames = Math.ceil(pcmBytes / (48 * 4 * VOCAL_FRAME_MS));
  if (!frames) return;
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json.toString("utf8"));
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const { pitch, energy, beats, pitchLow, pitchHigh, spread, open } = data;
  if (data.version !== 1 || data.frameMs !== VOCAL_FRAME_MS || data.energyMs !== ENERGY_MS) return;
  if (!numbers(pitch, n => n === 0 || midi(n)) || pitch.length !== frames) return;
  if (!numbers(energy, n => n >= 0 && n <= 1) ||
      energy.length !== Math.ceil(frames * VOCAL_FRAME_MS / ENERGY_MS)) return;
  const length = frames * VOCAL_FRAME_MS;
  if (!numbers(beats, n => Number.isInteger(n) && n >= 0 && n < length) ||
      beats.some((n, i) => i > 0 && n <= beats[i - 1]!)) return;
  if (!numbers([pitchLow, pitchHigh], n => n === 0 || midi(n))) return;
  const [low, high] = [pitchLow as number, pitchHigh as number];
  // 整首沒有音高時兩者都是 0，否則必須是一段有效的音域。
  if (pitch.some(n => n > 0) ? !(low > 0 && low <= high) : low !== 0 || high !== 0) return;
  const result: SongPerformance =
    { frameMs: VOCAL_FRAME_MS, pitch, pitchLow: low, pitchHigh: high, energyMs: ENERGY_MS, energy, beats };
  if (spread === undefined && open === undefined) return result;
  if (!numbers(spread, n => n >= -1 && n <= 1) || spread.length !== frames ||
      !numbers(open, n => n >= 0 && n <= 1) || open.length !== frames) return;
  return { ...result, spread, open };
}

/** 從播放位置起算的表演譜；音高的切點與 vocalAt 相同，才能和嘴型對齊。 */
export function performanceAt(pcm: Buffer, seconds: number): SongPerformance | undefined {
  const track = tracks.get(pcm);
  if (!track) return;
  const ms = Math.max(0, seconds * 1000);
  const offset = Math.floor(ms / VOCAL_FRAME_MS) * VOCAL_FRAME_MS;
  const first = track.beats.findIndex(beat => beat >= offset);
  return {
    ...track,
    pitch: track.pitch.slice(offset / VOCAL_FRAME_MS),
    ...(track.spread && track.open
      ? { spread: track.spread.slice(offset / VOCAL_FRAME_MS), open: track.open.slice(offset / VOCAL_FRAME_MS) }
      : {}),
    energy: track.energy.slice(Math.floor(offset / ENERGY_MS)),
    beats: first < 0 ? [] : track.beats.slice(first).map(beat => beat - offset),
  };
}
