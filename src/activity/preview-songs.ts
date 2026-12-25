import { execFile } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { mouthFromLevel } from "../live2d/vts.js";
import { attachPerformance, performanceAt, type SongPerformance } from "../voice/song-performance.js";
import { attachVocalEnvelope, vocalAt, VOCAL_FRAME_MS } from "../voice/vocal-envelope.js";

const HASH = /^[a-f0-9]{64}$/;
const BYTES_PER_SECOND = 48000 * 4;
// 與 ActivityStageHub 的預設嘴型增益相同，預覽看到的嘴型才和正式舞台一致。
const LIPSYNC_GAIN = 7.5;
const ANALYZE_TIMEOUT_MS = 180000;

export interface PreviewSong {
  hash: string;
  seconds: number;
  modifiedAt: number;
}

/** 與正式舞台 lipSync 相同形狀，另附分析失敗時的原因。 */
export interface PreviewTimeline {
  frameMs: number;
  values: number[];
  vocal: true;
  performance?: SongPerformance;
  note?: string;
}

export interface PreviewSongsOptions {
  /** 轉唱設定檔。歌曲快取為同目錄的 cache/，只讀。 */
  config: string;
  /** performance.py 的路徑。 */
  script: string;
  /** 補做分析的結果放這裡，不寫進歌曲快取。 */
  perfDir: string;
  /** 測試可注入：對成品做分析並把表演譜寫到 out。 */
  analyze?: (mix: string, rms: string, out: string) => Promise<void>;
}

/** 找出 WAV 的 PCM 區段。只接受 48 kHz 雙聲道 16-bit，與 .rms 的格數才對得上。 */
function wavData(file: string, size: number) {
  const head = Buffer.alloc(Math.min(size, 4096));
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") return;
  let format = false;
  for (let at = 12; at + 8 <= head.length;) {
    const id = head.toString("latin1", at, at + 4), length = head.readUInt32LE(at + 4);
    if (id === "fmt " && at + 24 <= head.length) {
      format = head.readUInt16LE(at + 8) === 1 && head.readUInt16LE(at + 10) === 2 &&
        head.readUInt32LE(at + 12) === 48000 && head.readUInt16LE(at + 22) === 16;
    }
    if (id === "data") return format ? { offset: at + 8, bytes: Math.min(length, size - at - 8) } : undefined;
    at += 8 + length + (length & 1);
  }
}

/** 本機預覽用：列出已轉唱的歌並提供嘴型時間軸與表演譜。 */
export class PreviewSongs {
  /** 無法列出歌曲時給面板顯示的原因。 */
  readonly hint?: string;
  private readonly cache: string;
  private readonly python?: string;
  private readonly pending = new Map<string, Promise<string | undefined>>();

  constructor(private readonly options: PreviewSongsOptions) {
    this.cache = path.join(path.dirname(options.config), "cache");
    try {
      const settings = JSON.parse(readFileSync(options.config, "utf8").replace(/^\u{FEFF}/u, ""));
      if (typeof settings?.rvcPython === "string" && settings.rvcPython) this.python = settings.rvcPython;
      if (!existsSync(this.cache)) this.hint = "轉唱設定檔旁沒有 cache 資料夾";
    } catch {
      this.hint = "找不到轉唱設定檔，請用 --songs 指定 config.json";
    }
  }

  list(): PreviewSong[] {
    if (this.hint) return [];
    const songs: PreviewSong[] = [];
    for (const name of readdirSync(this.cache)) {
      const hash = name.slice(0, -4);
      if (!name.endsWith(".wav") || !HASH.test(hash)) continue;
      const file = this.locate(hash);
      if (file) songs.push({ hash, seconds: Math.round(file.bytes / BYTES_PER_SECOND * 10) / 10, modifiedAt: file.modifiedAt });
    }
    return songs.sort((a, b) => b.modifiedAt - a.modifiedAt);
  }

  /** 只有格式正確且旁邊有 .rms 的成品可以試唱。 */
  locate(hash: string) {
    if (this.hint || !HASH.test(hash)) return;
    const file = path.join(this.cache, hash + ".wav");
    try {
      const stats = statSync(file);
      if (!stats.isFile() || !statSync(file + ".rms").isFile()) return;
      const data = wavData(file, stats.size);
      if (!data || data.bytes <= 0) return;
      return { file, size: stats.size, modifiedAt: stats.mtimeMs, ...data };
    } catch {
      return;
    }
  }

  async timeline(hash: string): Promise<PreviewTimeline | undefined> {
    const song = this.locate(hash);
    if (!song) return;
    // 驗證函式只看緩衝區長度，並以物件本身為鍵，不必為了驗證把整首歌讀進記憶體。
    const key = { length: song.bytes } as unknown as Buffer;
    let levels: Float32Array | undefined;
    try {
      if (attachVocalEnvelope(key, readFileSync(song.file + ".rms"))) levels = vocalAt(key, 0);
    } catch {}
    if (!levels) return;
    const timeline: PreviewTimeline = {
      frameMs: VOCAL_FRAME_MS, vocal: true, values: Array.from(levels, rms => mouthFromLevel(rms, LIPSYNC_GAIN)),
    };
    const read = (file: string) => {
      try {
        return attachPerformance(key, readFileSync(file)) ? performanceAt(key, 0) : undefined;
      } catch {
        return;
      }
    };
    const local = path.join(this.options.perfDir, hash + ".perf");
    const fresh = () => {
      try {
        return statSync(local).mtimeMs >= song.modifiedAt ? read(local) : undefined;
      } catch {
        return;
      }
    };
    timeline.performance = read(song.file + ".perf") ?? fresh();
    if (!timeline.performance) {
      const failure = await this.analyze(hash, song.file, local);
      timeline.performance = failure ? undefined : read(local);
      if (!timeline.performance) timeline.note = failure ?? "分析結果格式不符";
    }
    return timeline;
  }

  /** 同一首歌同時只分析一次。回傳失敗原因，成功時為 undefined。 */
  private analyze(hash: string, mix: string, out: string) {
    let job = this.pending.get(hash);
    if (!job) {
      const run = this.options.analyze ?? ((wav, rms, target) => this.runScript(wav, rms, target));
      job = Promise.resolve()
        .then(() => {
          mkdirSync(path.dirname(out), { recursive: true });
          rmSync(out, { force: true });
          return run(mix, mix + ".rms", out);
        })
        .then(() => undefined, (error: unknown) => {
          const text = error instanceof Error ? error.message : String(error);
          return "分析失敗：" + text.replace(/\s+/g, " ").slice(0, 200);
        })
        .finally(() => this.pending.delete(hash));
      this.pending.set(hash, job);
    }
    return job;
  }

  private runScript(mix: string, rms: string, out: string) {
    return new Promise<void>((resolve, reject) => {
      if (!this.python) return reject(new Error("設定檔沒有 rvcPython"));
      execFile(this.python, [this.options.script, "--mix", mix, "--rms", rms, "--out", out],
        { timeout: ANALYZE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1 << 20 },
        (error, _stdout, stderr) => {
          if (!error) return resolve();
          const lines = String(stderr).trim().split(/\r?\n/);
          reject(new Error(lines[lines.length - 1] || error.message));
        });
    });
  }
}
