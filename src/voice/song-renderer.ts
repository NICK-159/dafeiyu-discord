import { execFile } from "node:child_process";
import { SongWorker } from "./song-worker.js";
import { SongEstimate, SongTimings, type SongProgress } from "./song-eta.js";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

type LocalSong = { title: string; aliases?: string[]; file: string; language?: "ja" | "en" | "zh" };
export type Song = LocalSong | { title: string; videoId: string };
export interface SongRenderer {
  close?(): void;
  local(title: string): Song | undefined;
  find(title: string, signal: AbortSignal): Promise<Song | undefined>;
  render(song: Song, signal: AbortSignal, progress?: SongProgress): Promise<Buffer>;
}

interface Settings {
  giantPython: string;
  giantImports: string[];
  giantYaml: string;
  giantWeights: string;
  rvcPython: string;
  rvcRoot: string;
  rvcIndex: string;
  songs: LocalSong[];
  youtube?: boolean;
  residentBatch?: boolean;
  raiseLowPhrases?: boolean;
}

const worker = fileURLToPath(new URL("../../scripts/singing/giant_rvc.py", import.meta.url));
const youtubeArgs = ["--ignore-config", "--no-playlist", "--no-progress", "--socket-timeout", "15", "--retries", "1"];
const videoId = /^[a-zA-Z0-9_-]{11}$/;
const videoUrl = (id: string) => "https://www.youtube.com/watch?v=" + id;

/** 只抽出指定影片，絕不把使用者貼的網址、清單或追蹤參數交給下載器。 */
export function youtubeVideoId(input: string): string | undefined {
  const text = input.trim().replace(/^<([^<>]+)>$/, "$1");
  if (text.length > 2048 || /[\s\\\p{C}]/u.test(text)) return;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : "https://" + text);
  } catch {
    return;
  }
  if (url.username || url.password || url.port) return;
  let id: string | undefined;
  if (url.hostname === "youtu.be") {
    id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  } else if (["youtube.com", "www.youtube.com", "music.youtube.com", "m.youtube.com"].includes(url.hostname)) {
    if (url.pathname === "/watch" && url.searchParams.getAll("v").length === 1) {
      id = url.searchParams.get("v") ?? undefined;
    } else {
      id = /^\/(?:shorts|embed|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    }
  }
  return id && videoId.test(id) ? id : undefined;
}
const key = (name: string) => name.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");

// 子程序的其他輸出可能含路徑或第三方訊息，僅接受這幾個固定的進度事件。
export function workerProgress(line: string): string | undefined {
  if (line === "DFY:octave") return "④ 低音樂句升八度，RVC C 換聲中";
  if (line === "DFY:single") return "② 顯存不足，本首改用單段分軌";
  if (line === "DFY:activity") return "③ 偵測人聲活動";
  if (line === "DFY:convert") return "④ RVC C 合併主唱與和聲換聲";
  if (line === "DFY:mix") return "⑤ 混合伴奏與歌聲";
  const match = /^DFY:split:(\d{1,4}):(\d{1,4})$/.exec(line);
  if (!match) return;
  const done = Number(match[1]), total = Number(match[2]);
  if (done < 1 || done > total) return;
  return "② Giant 三軌分離 " + Math.floor(100 * done / total) + "%（" + done + "/" + total + " 段）";
}

function workerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME,
    TEMP: process.env.TEMP, TMP: process.env.TMP, CUDA_VISIBLE_DEVICES: process.env.CUDA_VISIBLE_DEVICES,
    PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1",
  };
}

function run(program: string, args: string[], signal: AbortSignal, timeout: number, progress?: (line: string) => void): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { signal, windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: "utf8",
      env: workerEnv(),
    }, (error, stdout) => {
      if (error) reject(new Error("唱歌子程序失敗或已中止"));
      else resolve(stdout);
    });
    if (progress && child.stdout) {
      createInterface({ input: child.stdout }).on("line", line => {
        if (!signal.aborted) progress(line);
      });
    }
  });
}

export function parseSearchResult(line: string): Song | undefined {
  if (!line.trim()) return;
  const hit = JSON.parse(line);
  if (typeof hit?.id !== "string" || !videoId.test(hit.id) || typeof hit.title !== "string" ||
      hit.live_status === "is_live" || hit.live_status === "is_upcoming" || hit.duration > 360) return;
  const title = hit.title.replace(/[\p{C}<>[\]]/gu, "").trim().slice(0, 100);
  if (title) return { title, videoId: hit.id };
}

function decodeMix(wav: Buffer): Buffer {
  // soundfile 產生的標準 PCM16 WAV，送進 Discord 前移除 44 bytes 標頭。
  if (wav.length < 44 + 192000 || wav.length > 44 + 360 * 192000 ||
      wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 16) !== "WAVEfmt " ||
      wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 2 || wav.readUInt32LE(24) !== 48000 ||
      wav.readUInt16LE(34) !== 16 || wav.toString("ascii", 36, 40) !== "data" ||
      wav.readUInt32LE(40) !== wav.length - 44 || wav.length % 4) throw new Error("混音格式不符");
  return wav.subarray(44);
}

export class GiantRvcRenderer implements SongRenderer {
  private busy = false;
  private pair?: { giant: SongWorker; rvc: SongWorker };
  private readonly shutdown = new AbortController();
  private readonly cache: string;
  private readonly settings: Settings;

  constructor(private readonly config: string) {
    this.cache = path.join(path.dirname(config), "cache");
    const cfg: Settings = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
    if ((cfg.residentBatch !== undefined && typeof cfg.residentBatch !== "boolean") ||
        (cfg.raiseLowPhrases !== undefined && typeof cfg.raiseLowPhrases !== "boolean") ||
        !Array.isArray(cfg.songs) || !Array.isArray(cfg.giantImports) ||
        cfg.songs.some(s => typeof s.title !== "string" || !s.title.trim() ||
          (s.aliases !== undefined && (!Array.isArray(s.aliases) || s.aliases.some(a => typeof a !== "string")))) ||
        ![cfg.giantPython, cfg.giantYaml, cfg.giantWeights, cfg.rvcPython, cfg.rvcRoot, cfg.rvcIndex,
          ...cfg.giantImports, ...cfg.songs.map(s => s.file)].every(p => typeof p === "string" && path.isAbsolute(p))) {
      throw new Error("唱歌設定需要完整路徑");
    }
    this.settings = cfg;
  }

  private release(): void {
    const pair = this.pair;
    this.pair = undefined;
    pair?.giant.close();
    pair?.rvc.close();
  }

  close(): void {
    this.shutdown.abort();
    this.release();
  }

  private async startPair(signal: AbortSignal) {
    signal.throwIfAborted();
    const env = workerEnv();
    const config = path.resolve(this.config);
    const release = () => this.release();
    const giant = new SongWorker(this.settings.giantPython, [worker, "giant", config], env, release);
    try {
      const rvc = new SongWorker(this.settings.rvcPython, [worker, "rvc", config], env, release);
      const pair = { giant, rvc };
      this.pair = pair;
      await Promise.all([giant.ready(signal), rvc.ready(signal)]);
      return pair;
    } catch (error) {
      giant.close();
      this.release();
      throw error;
    }
  }

  local(title: string): Song | undefined {
    const name = key(title);
    if (name) return this.settings.songs.find(s => [s.title, ...(s.aliases ?? [])].some(a => key(a) === name));
  }

  async find(title: string, signal: AbortSignal): Promise<Song | undefined> {
    const id = youtubeVideoId(title);
    if (id) {
      // 本機曲庫沿用 <影片 ID>/source.wav，連結和歌名共用同一份原曲與快取。
      const local = this.settings.songs.find(s => path.basename(path.dirname(s.file)) === id);
      if (local || this.settings.youtube !== true) return local;
      const info = await run("yt-dlp", [...youtubeArgs, "--skip-download",
        "--print", "%(.{id,title,duration,live_status})j", "--", videoUrl(id)], signal, 30000);
      const hit = parseSearchResult(info);
      return hit && "videoId" in hit && hit.videoId === id ? hit : undefined;
    }
    const song = this.local(title);
    if (song || this.settings.youtube !== true) return song;
    if (!title || title.length > 100 || /[:/\\\p{C}]/u.test(title)) return;
    const line = await run("yt-dlp", [...youtubeArgs, "--flat-playlist", "--dump-json",
      "--playlist-end", "1", "--", "ytsearch1:" + title], signal, 30000);
    return parseSearchResult(line);
  }

  private async cachePath(song: Song): Promise<string> {
    const cfg = this.settings;
    const files = [worker, cfg.giantYaml, cfg.giantWeights, cfg.rvcIndex,
      ...["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"].map(f => path.join(cfg.rvcRoot, "assets", f))];
    if ("file" in song) files.push(song.file);
    const hash = createHash("sha256").update("giant-rvc-c-v1").update("videoId" in song ? song.videoId : "local");
    hash.update(cfg.residentBatch === false ? "single" : "batch2");
    hash.update(cfg.raiseLowPhrases === false ? "original" : "low-octave-v1");
    for (const file of files) {
      const info = await stat(file);
      hash.update(JSON.stringify([file, info.size, info.mtimeMs]));
    }
    return path.join(this.cache, hash.digest("hex") + ".wav");
  }

  private readonly timings = new SongTimings();

  async render(song: Song, signal: AbortSignal, progress?: SongProgress): Promise<Buffer> {
    if (this.busy) throw new Error("正在處理其他歌曲");
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    this.busy = true;
    try {
      signal.throwIfAborted();
      const output = await this.cachePath(song);
      if (existsSync(output)) {
        progress?.("讀取已轉唱的快取");
        return decodeMix(await readFile(output, { signal }));
      }
      await mkdir(this.cache, { recursive: true });
      const job = await mkdtemp(path.join(this.cache, "render-"));
      try {
        let source: string;
        if ("file" in song) {
          source = song.file;
        } else {
          if (!this.settings.youtube || !videoId.test(song.videoId)) throw new Error("無效歌曲");
          source = path.join(job, "source");
          progress?.("① 下載 YouTube 原曲");
          await run("yt-dlp", [...youtubeArgs, "--max-filesize", "80M", "--match-filter",
            "duration <= 360 & !is_live", "-f", "bestaudio/best", "-o", source,
            "--", videoUrl(song.videoId)], signal, 120000);
        }
        progress?.("① 轉換原曲音訊格式");
        await run("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
          "-i", source, "-t", "361", "-vn", "-ar", "48000", "-ac", "2", "-c:a", "pcm_f32le",
          path.join(job, "input.wav")], signal, 60000);
        // 上一步固定輸出 48 kHz 雙聲道 float32，WAV 標頭不足一毫秒。
        const seconds = (await stat(path.join(job, "input.wav"))).size / (48000 * 2 * 4);
        const resident = this.settings.residentBatch !== false;
        const estimate = new SongEstimate(this.timings, seconds);
        if (resident && !this.pair) progress?.("② 載入 Giant 和 RVC C 常駐模型", estimate.initial());
        const pair = resident ? this.pair ?? await this.startPair(signal) : undefined;
        for (const [python, stage] of [[this.settings.giantPython, "giant"], [this.settings.rvcPython, "rvc"]] as const) {
          let readyAt = stage === "giant" ? estimate.initial() : estimate.beginRvc();
          const label = stage === "giant"
            ? (pair ? "② Giant 雙段批次分軌" : "② 載入 Giant 分軌模型")
            : (pair ? "③ RVC C 準備偵測人聲" : "③ 載入 RVC C 和音高模型");
          progress?.(label, readyAt);
          const report = (line: string) => {
            const label = workerProgress(line);
            if (!label) return;
            if (line.startsWith("DFY:split:")) {
              const [, , done, total] = line.split(":");
              readyAt = estimate.block(Number(done), Number(total));
            }
            if (line === "DFY:mix") readyAt = Date.now() + 3000;
            progress?.(label, readyAt);
          };
          if (pair) await pair[stage].run(path.resolve(job), signal, report);
          else await run(python, [worker, stage, this.config, job], signal, 600000, report);
        }
        const mix = path.join(job, "mix.wav");
        const pcm = decodeMix(await readFile(mix, { signal }));
        signal.throwIfAborted();
        await rename(mix, output);
        estimate.finish();
        return pcm;
      } finally {
        await rm(job, { recursive: true, force: true, maxRetries: 4 });
      }
    } finally {
      this.busy = false;
    }
  }
}

export function loadSongRenderer(config?: string): SongRenderer | undefined {
  if (!config || !existsSync(config)) return;
  try {
    return new GiantRvcRenderer(config);
  } catch {
    console.warn("[voice] 無法讀取唱歌設定，已停用點歌。");
    return;
  }
}
