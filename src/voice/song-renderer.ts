import { attachVocalEnvelope } from "./vocal-envelope.js";
import { attachPerformance } from "./song-performance.js";
import { createSongThumbnailLoader } from "./song-thumbnail.js";
import { SongJobs, SongQueue } from "./song-jobs.js";
import { SongYouTube, queryKey } from "./song-youtube.js";
import { SongError, processFailure, skippedDownload } from "./song-error.js";
import { SongSources, inputSeconds } from "./song-sources.js";
import { execFile } from "node:child_process";
import { SongWorker } from "./song-worker.js";
import { SongEstimate, SongTimings, type SongProgress } from "./song-eta.js";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

type LocalSong = { title: string; aliases?: string[]; file: string; language?: "ja" | "en" | "zh" };
export type Song = LocalSong | { title: string; videoId: string };
export interface SongRenderer {
  thumbnail?: (id: string) => Promise<string | undefined>;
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
  keepSources?: boolean;
  residentBatch?: boolean;
  raiseLowPhrases?: boolean;
  guideLeadPitch?: boolean;
  secondLeadDir?: string | false;
}

function resolveSecondLead(cfg: Settings): string | undefined {
  const dir = cfg.secondLeadDir;
  if (dir === false) return;
  if (dir !== undefined && (typeof dir !== "string" || !path.isAbsolute(dir))) {
    throw new Error("唱歌設定的 secondLeadDir 須為絕對路徑或 false");
  }
  if (cfg.guideLeadPitch === false) return;
  const folder = dir ?? path.resolve(path.dirname(cfg.giantWeights), "..", "lead15");
  if (["A.yaml", "A.ckpt"].every(name => statSync(path.join(folder, name), { throwIfNoEntry: false })?.isFile())) {
    return folder;
  }
  if (dir !== undefined) throw new Error("唱歌設定的 secondLeadDir 缺少 A.yaml 或 A.ckpt");
}

// 常駐與單次推論共用入口。二次分離腳本也會載入原始 Giant 模組。
export function songWorkerScripts(guideLeadPitch = true) {
  const giant = fileURLToPath(new URL("../../scripts/singing/giant_rvc.py", import.meta.url));
  return { giant, rvc: guideLeadPitch ? path.join(path.dirname(giant), "guided_rvc.py") : giant };
}

export function unifiedWorkerScript() {
  return fileURLToPath(new URL("../../scripts/singing/unified_worker.py", import.meta.url));
}

// 只分析成品旁的分軌，不影響歌聲；刻意不列入快取雜湊，改它不會讓已轉唱的歌失效。
export function performanceScript() {
  return fileURLToPath(new URL("../../scripts/singing/performance.py", import.meta.url));
}

// 由 SongYouTube 統一管理重試，避免下載器在遇到驗證時自行重送。
const youtubeArgs = ["--ignore-config", "--no-playlist", "--no-progress", "--socket-timeout", "15",
  "--retries", "0", "--extractor-retries", "0", "--fragment-retries", "0", "--file-access-retries", "0"];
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
  if (line === "DFY:refine") return "③ 載入主唱二次分離模型";
  if (line === "DFY:lead") return "③ 比對主唱與合軌音高";
  if (line === "DFY:convert") return "④ RVC C 合併主唱與和聲換聲";
  if (line === "DFY:mix") return "⑤ 混合伴奏與歌聲";
  const match = /^DFY:(split|refine):(\d{1,4}):(\d{1,4})$/.exec(line);
  if (!match) return;
  const done = Number(match[2]), total = Number(match[3]);
  if (done < 1 || done > total) return;
  const stage = match[1] === "refine" ? "③ 主唱二次分離 " : "② Giant 三軌分離 ";
  return stage + Math.floor(100 * done / total) + "%（" + done + "/" + total + " 段）";
}

function workerEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME,
    TEMP: process.env.TEMP, TMP: process.env.TMP, CUDA_VISIBLE_DEVICES: process.env.CUDA_VISIBLE_DEVICES,
    PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1", HF_HUB_OFFLINE: "1",
    PYTORCH_CUDA_ALLOC_CONF: process.env.PYTORCH_CUDA_ALLOC_CONF ?? "backend:cudaMallocAsync",
  };
}

function run(program: string, args: string[], signal: AbortSignal, timeout: number, progress?: (line: string) => void): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, { signal, windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: "utf8",
      env: workerEnv(),
    }, (error, stdout, stderr) => {
      if (signal.aborted) reject(signal.reason);
      else if (error) reject(processFailure(program, error, stderr));
      else resolve(stdout);
    });
    if (progress && child.stdout) {
      createInterface({ input: child.stdout }).on("line", line => {
        if (!signal.aborted) progress(line);
      });
    }
  });
}

export function parseSearchResult(line: string, explain = false): Song | undefined {
  if (!line.trim()) return;
  const hit = JSON.parse(line);
  if (typeof hit?.id !== "string" || !videoId.test(hit.id) || typeof hit.title !== "string") return;
  if (hit.live_status === "is_live" || hit.live_status === "is_upcoming") {
    if (explain) throw new SongError("live");
    return;
  }
  const title = hit.title.replace(/[\p{C}<>[\]]/gu, "").trim().slice(0, 100);
  if (title) return { title, videoId: hit.id };
}

function validMix(wav: Buffer, size: number) {
  // soundfile 產生的標準 PCM16 WAV，送進 Discord 前移除 44 bytes 標頭。
  return wav.length >= 44 && size > 44 && size % 4 === 0 &&
    wav.toString("ascii", 0, 4) === "RIFF" && wav.toString("ascii", 8, 16) === "WAVEfmt " &&
    wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 2 && wav.readUInt32LE(24) === 48000 &&
    wav.readUInt16LE(34) === 16 && wav.toString("ascii", 36, 40) === "data" && wav.readUInt32LE(40) === size - 44;
}

function decodeMix(wav: Buffer): Buffer {
  if (!validMix(wav, wav.length)) throw new Error("混音格式不符");
  return wav.subarray(44);
}

// 確認按鈕按下前只讀標頭，不把整首歌載入記憶體。
async function cachedMix(file: string) {
  try {
    const handle = await open(file, "r");
    try {
      const header = Buffer.alloc(44);
      const { bytesRead } = await handle.read(header);
      return bytesRead === 44 && validMix(header, (await handle.stat()).size);
    } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export class GiantRvcRenderer implements SongRenderer {
  readonly thumbnail: ReturnType<typeof createSongThumbnailLoader>;
  private readonly youtube: SongYouTube;
  private readonly lookups = new SongJobs<Song | undefined>();
  private readonly renders = new SongJobs<Buffer>();
  private readonly renderQueue = new SongQueue();
  private unified?: SongWorker;
  private readonly shutdown = new AbortController();
  private readonly sources?: SongSources;
  private readonly cache: string;
  private readonly settings: Settings;
  private readonly secondLeadDir?: string;
  private readonly scripts: ReturnType<typeof songWorkerScripts>;

  constructor(private readonly config: string,
    private readonly ytDlp = (args: string[], signal: AbortSignal, timeout: number) =>
      run("yt-dlp", [...youtubeArgs, ...args], signal, timeout)) {
    this.cache = path.join(path.dirname(config), "cache");
    const cfg: Settings = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
    if ((cfg.keepSources !== undefined && typeof cfg.keepSources !== "boolean") ||
        (cfg.residentBatch !== undefined && typeof cfg.residentBatch !== "boolean") ||
        (cfg.raiseLowPhrases !== undefined && typeof cfg.raiseLowPhrases !== "boolean") ||
        (cfg.guideLeadPitch !== undefined && typeof cfg.guideLeadPitch !== "boolean") ||
        !Array.isArray(cfg.songs) || !Array.isArray(cfg.giantImports) ||
        cfg.songs.some(s => typeof s.title !== "string" || !s.title.trim() ||
          (s.aliases !== undefined && (!Array.isArray(s.aliases) || s.aliases.some(a => typeof a !== "string")))) ||
        ![cfg.giantPython, cfg.giantYaml, cfg.giantWeights, cfg.rvcPython, cfg.rvcRoot, cfg.rvcIndex,
          ...cfg.giantImports, ...cfg.songs.map(s => s.file)].every(p => typeof p === "string" && path.isAbsolute(p))) {
      throw new Error("唱歌設定需要完整路徑");
    }
    this.secondLeadDir = resolveSecondLead(cfg);
    this.youtube = new SongYouTube(path.join(path.dirname(config), "youtube.sqlite"));
    this.settings = cfg;
    this.scripts = songWorkerScripts(cfg.guideLeadPitch);
    if (this.secondLeadDir) {
      this.scripts.giant = path.join(path.dirname(this.scripts.giant), "duet_giant.py");
    }
    this.thumbnail = createSongThumbnailLoader(path.join(this.cache, "covers"), cfg.youtube === true);
    if (cfg.keepSources) this.sources = new SongSources(path.join(path.dirname(config), "sources"));
  }

  private release(): void {
    const unified = this.unified;
    this.unified = undefined;
    unified?.close();
  }

  close(): void {
    this.shutdown.abort();
    this.youtube.close();
    this.release();
  }

  private workerArgs(stage: "giant" | "rvc") {
    const args = [this.scripts[stage], stage, path.resolve(this.config)];
    if (this.secondLeadDir) args.push("--second-lead", this.secondLeadDir);
    return args;
  }

  private unifiedArgs() {
    const args = [unifiedWorkerScript(), "unified", path.resolve(this.config)];
    if (this.settings.guideLeadPitch === false) args.push("--no-guide");
    if (this.secondLeadDir) args.push("--second-lead", this.secondLeadDir);
    return args;
  }

  private async startUnified(signal: AbortSignal) {
    signal.throwIfAborted();
    const worker = new SongWorker(this.settings.rvcPython, this.unifiedArgs(), workerEnv(), () => this.release());
    this.unified = worker;
    try {
      await worker.ready(signal);
      return worker;
    } catch (error) {
      this.release();
      throw error;
    }
  }

  local(title: string): Song | undefined {
    const name = key(title);
    if (name) return this.settings.songs.find(s => [s.title, ...(s.aliases ?? [])].some(a => key(a) === name));
  }

  async find(title: string, signal: AbortSignal): Promise<Song | undefined> {
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    signal.throwIfAborted();
    const id = youtubeVideoId(title);
    const local = id ? this.settings.songs.find(s => path.basename(path.dirname(s.file)) === id) : this.local(title);
    if (local) return local;
    if (!id && (!title || title.length > 100 || /[/\\\p{C}]/u.test(title))) return;
    return this.lookups.join(id ? "id:" + id : "query:" + queryKey(title), signal,
      shared => this.lookup(id, title, shared));
  }

  private async lookup(id: string | undefined, title: string, signal: AbortSignal): Promise<Song | undefined> {
    const record = this.youtube.recall(id, title);
    const known = id ?? record?.song.videoId;
    if (known) {
      // 只命中目前設定的轉唱檔。缺少標題時仍可用影片 ID 確認。
      const candidate = record?.song ?? { videoId: known, title: "已轉唱歌曲 " + known };
      if (existsSync(this.cache) && await cachedMix(await this.cachePath(candidate))) return candidate;
      const saved = await this.sources?.lookup(known);
      if (saved) return saved;
    } else if (this.sources) {
      const saved = await this.sources.byTitle(title);
      if (saved) return saved;
    }
    if (this.settings.youtube !== true) return;
    if (record?.fresh) return record.song;
    if (!id && title.includes(":")) return;
    return this.youtube.request("lookup", signal, async () => {
      // 排隊期間另一個查詢可能已補上這支影片的資料。
      const recent = this.youtube.recall(id, title);
      if (recent?.fresh) return recent.song;
      const args = id ? ["--skip-download", "--print", "%(.{id,title,live_status})j", "--", videoUrl(id)]
        : ["--flat-playlist", "--dump-json", "--playlist-end", "1", "--", "ytsearch1:" + title];
      const line = await this.ytDlp(args, signal, 30000);
      const hit = parseSearchResult(line, true);
      if (!hit || !("videoId" in hit) || (id && hit.videoId !== id)) return;
      signal.throwIfAborted();
      this.youtube.remember(hit, id ? undefined : title);
      return hit;
    });
  }

  private async cachePath(song: Song): Promise<string> {
    const cfg = this.settings;
    const files = [this.scripts.giant, cfg.giantYaml, cfg.giantWeights, cfg.rvcIndex,
      ...["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"].map(f => path.join(cfg.rvcRoot, "assets", f))];
    // 主唱校音與原合軌模式各自快取轉唱結果，共用原曲及影片資料。
    if (this.scripts.rvc !== this.scripts.giant) {
      const dir = path.dirname(this.scripts.rvc);
      files.push(this.scripts.rvc, path.join(dir, "lead_pitch.py"), path.join(dir, "phrase_register.py"));
    }
    if (this.secondLeadDir) {
      const dir = path.dirname(this.scripts.giant);
      files.push(path.join(dir, "giant_rvc.py"), path.join(dir, "duet_response.py"),
        path.join(this.secondLeadDir, "A.yaml"), path.join(this.secondLeadDir, "A.ckpt"));
    }
    if ("file" in song) files.push(song.file);
    // 舊常駐程序仍可能在腳本更新後寫入舊音色，將轉唱快取按版本隔開。
    const hash = createHash("sha256").update("giant-rvc-c-v2").update("videoId" in song ? song.videoId : "local");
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
    signal = AbortSignal.any([signal, this.shutdown.signal]);
    signal.throwIfAborted();
    const output = await this.cachePath(song);
    return this.renders.join(output, signal, async (shared, report) => {
      if (await cachedMix(output)) {
        report("讀取已轉唱的快取");
        const pcm = decodeMix(await readFile(output, { signal: shared }));
        const levels = await readFile(output + ".rms", { signal: shared }).catch(() => undefined);
        // 舊快取沒有表演譜，舞台會退回只看音量的動作。
        const perf = await readFile(output + ".perf", { signal: shared }).catch(() => undefined);
        shared.throwIfAborted();
        if (levels) attachVocalEnvelope(pcm, levels);
        if (perf) attachPerformance(pcm, perf);
        return pcm;
      }
      return this.renderQueue.run(shared, () => this.prepare(song, output, shared, report),
        () => report("等待前一首歌曲處理完成"));
    }, progress);
  }

  private async infer(job: string, estimate: SongEstimate, signal: AbortSignal, progress: SongProgress) {
    const resident = this.settings.residentBatch !== false;
    if (resident && !this.unified) progress("② 載入 Giant 和 RVC C 常駐模型", estimate.initial());
    const unified = resident ? this.unified ?? await this.startUnified(signal) : undefined;
    const step = async (stage: "giant" | "rvc", label: string, readyAt?: number) => {
      signal.throwIfAborted();
      progress(label, readyAt);
      const report = (line: string) => {
        const title = workerProgress(line);
        if (!title) return;
        if (line.startsWith("DFY:split:") || line.startsWith("DFY:refine:")) {
          const [, kind, done, total] = line.split(":");
          readyAt = kind === "split" ? estimate.block(Number(done), Number(total))
            : estimate.refineBlock(Number(done), Number(total));
        }
        if (line === "DFY:refine") readyAt = undefined;
        if (line === "DFY:mix") readyAt = Date.now() + 3000;
        progress(title, readyAt);
      };
      if (unified) await unified.run({ stage, job }, signal, report);
      else {
        const python = stage === "giant" ? this.settings.giantPython : this.settings.rvcPython;
        await run(python, [...this.workerArgs(stage), job], signal, 600000, report);
      }
    };
    await step("giant", unified ? "② Giant 雙段批次分軌" : "② 載入 Giant 分軌模型", estimate.initial());
    await step("rvc", unified ? "③ RVC C 準備偵測人聲" : "③ 載入 RVC C 和音高模型", estimate.beginRvc());
    // 只有第一輪找出持續聲部衝突，才將同一個工作目錄送回兩個程序各一次。
    if (this.secondLeadDir && existsSync(path.join(job, "duet-plan.npz"))) {
      estimate.beginRefine();
      await step("giant", "③ 主唱二次分離");
      await step("rvc", "③ 核對二次分離主唱", estimate.resumeRvc());
    }
  }

  /** 表演譜是選用的：分析失敗或逾時只會少了舞台動作的依據，不能讓整首轉唱作廢。 */
  private async analyze(job: string, signal: AbortSignal, progress: SongProgress): Promise<Buffer | undefined> {
    signal.throwIfAborted();
    progress("⑥ 分析音高與節拍", Date.now() + 3000);
    try {
      await run(this.settings.rvcPython, [performanceScript(), job], signal, 60000);
      return await readFile(path.join(job, "vocal.perf"), { signal });
    } catch {
      signal.throwIfAborted();
    }
  }

  private async prepare(song: Song, output: string, signal: AbortSignal, progress: SongProgress): Promise<Buffer> {
    await mkdir(this.cache, { recursive: true });
    const job = await mkdtemp(path.join(this.cache, "render-"));
    try {
      let source: string;
      let downloaded = false;
      if ("file" in song) {
        source = song.file;
      } else {
        if (!videoId.test(song.videoId)) throw new Error("無效歌曲");
        source = path.join(job, "source");
        if (await this.sources?.restore(song.videoId, source, signal)) {
          progress("① 讀取已保存的原曲");
        } else {
          if (!this.settings.youtube) throw new SongError("unavailable");
          await this.youtube.request("download", signal, async () => {
            const output = await this.ytDlp(["--max-filesize", "80M", "--match-filter",
              "!is_live", "-f", "bestaudio/best", "-o", source,
              "--", videoUrl(song.videoId)], signal, 120000);
            signal.throwIfAborted();
            const file = await stat(source).catch(error => {
              if (error.code !== "ENOENT") throw new SongError("storage");
            });
            if (!file?.isFile() || file.size === 0) throw skippedDownload(output);
          }, progress);
          downloaded = true;
        }
      }
      progress("① 轉換原曲音訊格式");
      await run("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-i", source, "-vn", "-ar", "48000", "-ac", "2", "-c:a", "pcm_f32le",
        path.join(job, "input.wav")], signal, 60000);
      const seconds = await inputSeconds(path.join(job, "input.wav"));
      if (downloaded && "videoId" in song) await this.sources?.save(song, source, seconds, signal);
      signal.throwIfAborted();
      const estimate = new SongEstimate(this.timings, seconds);
      await this.infer(path.resolve(job), estimate, signal, progress);
      const perf = await this.analyze(path.resolve(job), signal, progress);
      const mix = path.join(job, "mix.wav");
      const pcm = decodeMix(await readFile(mix, { signal }));
      signal.throwIfAborted();
      const envelope = path.join(job, "vocal.rms");
      const levels = await readFile(envelope, { signal }).catch(() => undefined);
      signal.throwIfAborted();
      if (levels && attachVocalEnvelope(pcm, levels)) {
        await rename(envelope, output + ".rms").catch(() => undefined);
      } else {
        await rm(output + ".rms", { force: true }).catch(() => undefined);
      }
      if (perf && attachPerformance(pcm, perf)) {
        await rename(path.join(job, "vocal.perf"), output + ".perf").catch(() => undefined);
      } else {
        await rm(output + ".perf", { force: true }).catch(() => undefined);
      }
      await rename(mix, output);
      estimate.finish();
      return pcm;
    } finally {
      await rm(job, { recursive: true, force: true, maxRetries: 4 });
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
