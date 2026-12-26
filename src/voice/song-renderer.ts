import { attachVocalEnvelope, vocalAt } from "./vocal-envelope.js";
import { attachPerformance, parsePerformance } from "./song-performance.js";
import { findLyrics, attachLyrics, readLyricsRecord, lyricsRecord, songMeta, LyricsBusy, SUBTITLE_RULES, type LyricsRecord } from "./song-lyrics.js";
import { pickSubtitle, subtitleLyrics, type SubtitleLyrics, type SubtitlePicks } from "./song-subtitles.js";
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
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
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
  lyrics?: boolean;
  keepSources?: boolean;
  residentBatch?: boolean;
  raiseLowPhrases?: boolean;
  guideLeadPitch?: boolean;
  secondLeadDir?: string | false;
  targetLufs?: number;
}

// 轉唱流程的版本。同時寫進快取鍵與診斷檔，升版後舊快取不再命中。
const renderVersion = "giant-rvc-c-v3";
const singingDir = fileURLToPath(new URL("../../scripts/singing", import.meta.url));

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
export function songWorkerScripts(guideLeadPitch = true, dir = singingDir) {
  const giant = path.join(dir, "giant_rvc.py");
  return { giant, rvc: guideLeadPitch ? path.join(dir, "guided_rvc.py") : giant };
}

export function unifiedWorkerScript(dir = singingDir) {
  return path.join(dir, "unified_worker.py");
}

const scriptDigests = new Map<string, { size: number; mtimeMs: number; digest: string }>();

/**
 * 轉唱腳本的內容指紋。腳本互相匯入，逐一列舉會漏掉新模組，因此整個目錄一起算，只排除測試與表演譜分析。
 * 比對內容而非路徑與修改時間，換 worktree 或重新 checkout 不會讓快取整批失效。
 * git 在 Windows 上 checkout 時會把換行換成 CRLF，同一份 commit 的位元組因此不同，先統一成 LF 再算。
 * 大小與修改時間都沒變的檔案沿用上次的摘要，查快取時不必重讀。
 */
export async function singingScriptFingerprint(dir = singingDir): Promise<string> {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith(".py") && !entry.name.startsWith("test_")
      // 表演譜分析不影響歌聲，改它不該讓已轉唱的歌失效。
      && entry.name !== "performance.py")
    .map(entry => entry.name).sort();
  const hash = createHash("sha256");
  for (const name of names) {
    const file = path.join(dir, name);
    const info = await stat(file);
    let known = scriptDigests.get(file);
    if (known?.size !== info.size || known.mtimeMs !== info.mtimeMs) {
      const digest = createHash("sha256").update((await readFile(file, "utf8")).replaceAll("\r\n", "\n")).digest("hex");
      known = { size: info.size, mtimeMs: info.mtimeMs, digest };
      scriptDigests.set(file, known);
    }
    hash.update(JSON.stringify([name, known.digest]));
  }
  return hash.digest("hex");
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
  // 圈號是步驟編號；總步數在 song-eta.ts 的 songStepTotal。
  if (line === "DFY:octave") return "④ 依聲線音域調整八度，RVC C 換聲中";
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

/** 只憑快取成品補算表演譜。rms 缺少時腳本不給音高。 */
export type MixAnalyzer = (mix: string, rms: string | undefined, out: string, signal: AbortSignal) => Promise<unknown>;

/** 可抓的人工字幕；null 代表影片沒有。info 是 yt-dlp 的影片資訊 JSON。 */
type Subtitle = SubtitlePicks & { info: string } | null;

function subtitleFrom(json: string, title: string): Subtitle {
  const info = JSON.parse(json);
  const picks = pickSubtitle(info, title);
  if (!picks.original && !picks.other) return null;
  // 留著網址時，yt-dlp 抓字幕失敗會自行重新解析影片，等於繞過冷卻重試。
  delete info.webpage_url;
  delete info.original_url;
  return { ...picks, info: JSON.stringify(info) };
}

export class GiantRvcRenderer implements SongRenderer {
  readonly thumbnail: ReturnType<typeof createSongThumbnailLoader>;
  private readonly youtube: SongYouTube;
  private readonly lookups = new SongJobs<Song | undefined>();
  private readonly renders = new SongJobs<Buffer>();
  private readonly renderQueue = new SongQueue();
  private unified?: SongWorker;
  private unifiedScripts?: string;
  private readonly shutdown = new AbortController();
  private readonly sources?: SongSources;
  private readonly cache: string;
  private readonly settings: Settings;
  private readonly secondLeadDir?: string;
  private readonly scripts: ReturnType<typeof songWorkerScripts>;
  /** 排隊中或已失敗的補算。失敗的留著，本次程序內不再重試。 */
  private readonly backfills = new Set<string>();
  /** 串接補算，同時最多一個分析程序。 */
  private backfillTail = Promise.resolve();
  /** 查詢中或本次程序內已失敗的歌詞查詢。 */
  private readonly lyricsJobs = new Map<string, Promise<void>>();
  /** 串接查詢，對歌詞庫同時最多一個請求。 */
  private lyricsTail = Promise.resolve();
  private lyricsPausedUntil = 0;
  /** 本次程序內字幕已有定論的成品。 */
  private readonly noSubtitles = new Set<string>();
  /** 原文字幕用不上、其他語言的字幕還在等歌詞庫結果；留著就不必再解析影片。 */
  private readonly otherSubtitles = new Map<string, NonNullable<Subtitle>>();

  constructor(private readonly config: string,
    private readonly ytDlp = (args: string[], signal: AbortSignal, timeout: number) =>
      run("yt-dlp", [...youtubeArgs, ...args], signal, timeout),
    private readonly scriptDir = singingDir,
    private readonly analyzeMix: MixAnalyzer = (mix, rms, out, signal) =>
      run(this.settings.rvcPython,
        [performanceScript(), "--mix", mix, ...(rms ? ["--rms", rms] : []), "--out", out], signal, 180000),
    private readonly lyricsFetch: typeof fetch = (input, init) => fetch(input, init)) {
    this.cache = path.join(path.dirname(config), "cache");
    const cfg: Settings = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
    if ((cfg.lyrics !== undefined && typeof cfg.lyrics !== "boolean") ||
        (cfg.keepSources !== undefined && typeof cfg.keepSources !== "boolean") ||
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
    // 母帶目標響度由 Python 讀取。超出範圍多半是填錯單位，直接拒絕比默默套用安全。
    // 上限取 -14：用快取成品實測，再高就要靠 limiter 長時間壓住峰值，成品達不到目標，各首歌的響度也重新散開。
    if (cfg.targetLufs !== undefined &&
        !(typeof cfg.targetLufs === "number" && cfg.targetLufs >= -30 && cfg.targetLufs <= -14)) {
      throw new Error("唱歌設定的 targetLufs 須為 -30 到 -14 之間的數字");
    }
    this.secondLeadDir = resolveSecondLead(cfg);
    this.youtube = new SongYouTube(path.join(path.dirname(config), "youtube.sqlite"));
    this.settings = cfg;
    this.scripts = songWorkerScripts(cfg.guideLeadPitch, scriptDir);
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
    const args = [unifiedWorkerScript(this.scriptDir), "unified", path.resolve(this.config)];
    if (this.settings.guideLeadPitch === false) args.push("--no-guide");
    if (this.secondLeadDir) args.push("--second-lead", this.secondLeadDir);
    return args;
  }

  private async startUnified(signal: AbortSignal) {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      // 常駐程序在啟動到就緒之間讀入全部轉唱模組。啟動前與就緒後的指紋相同，
      // 才能確定它載入的就是這個指紋的內容；之後磁碟上的改動都與它無關。
      const scripts = await singingScriptFingerprint(this.scriptDir);
      signal.throwIfAborted();
      const worker = new SongWorker(this.settings.rvcPython, this.unifiedArgs(), workerEnv(), () => this.release());
      this.unified = worker;
      this.unifiedScripts = scripts;
      try {
        await worker.ready(signal);
      } catch (error) {
        this.release();
        throw error;
      }
      if (scripts === await singingScriptFingerprint(this.scriptDir)) return worker;
      // 啟動途中腳本被改過，載入的可能是新舊混合的版本。重來一次，腳本仍在變動就放棄這首。
      this.release();
      if (attempt) throw new SongError("inference");
    }
  }

  /**
   * 目前會執行的轉唱腳本指紋。常駐程序只在啟動時讀腳本，它還在時以啟動當下的指紋為準：
   * 快取鍵對應實際執行的程式，機器人執行中改動磁碟上的腳本不會讓成品存錯鍵，也不會打斷它。
   */
  private async activeScripts(): Promise<string> {
    return (this.unified && this.unifiedScripts) || singingScriptFingerprint(this.scriptDir);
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
      const args = id ? ["--skip-download", "--print", "%(.{id,title,live_status,track,artist,artists,creator,creators,channel,uploader})j", "--", videoUrl(id)]
        : ["--flat-playlist", "--dump-json", "--playlist-end", "1", "--", "ytsearch1:" + title];
      const line = await this.ytDlp(args, signal, 30000);
      const hit = parseSearchResult(line, true);
      if (!hit || !("videoId" in hit) || (id && hit.videoId !== id)) return;
      signal.throwIfAborted();
      this.youtube.remember(hit, id ? undefined : title);
      this.keepDetails(hit.videoId, line);
      return hit;
    });
  }

  /** 保存影片資訊裡的歌曲欄位供查歌詞。只是加分項，任何失敗都不影響點歌。 */
  private keepDetails(id: string, json: string): void {
    try {
      const meta = songMeta(JSON.parse(json));
      if (meta) this.youtube.describe(id, meta);
    } catch { /* 沒有欄位時照舊用標題查 */ }
  }

  private details(song: Song) {
    if (!("videoId" in song)) return;
    try {
      return this.youtube.details(song.videoId);
    } catch {
      return;
    }
  }

  private async cachePath(song: Song, scripts?: string): Promise<string> {
    const cfg = this.settings;
    // 權重檔太大無法每次讀內容，維持比對路徑、大小與修改時間。腳本改用內容指紋。
    const files = [cfg.giantYaml, cfg.giantWeights, cfg.rvcIndex,
      ...["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"].map(f => path.join(cfg.rvcRoot, "assets", f))];
    if (this.secondLeadDir) {
      files.push(path.join(this.secondLeadDir, "A.yaml"), path.join(this.secondLeadDir, "A.ckpt"));
    }
    if ("file" in song) files.push(song.file);
    const hash = createHash("sha256").update(renderVersion).update("videoId" in song ? song.videoId : "local");
    hash.update(scripts ?? await this.activeScripts());
    hash.update(cfg.residentBatch === false ? "single" : "batch2");
    hash.update(cfg.raiseLowPhrases === false ? "original" : "register-plan-v1");
    // 主唱校音與原合軌模式各自快取轉唱結果。指紋涵蓋整個目錄，模式不再能靠腳本清單區分。
    hash.update(this.scripts.rvc === this.scripts.giant ? "merged" : "guided");
    // 未填時的目標值由腳本決定，已含在指紋內，這裡不重複一份預設值。
    hash.update("lufs:" + (cfg.targetLufs ?? "default"));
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
        // 缺表演譜時這次照常播放（舞台退回只看音量的動作），背景補算供下次使用。
        const perf = await readFile(output + ".perf", { signal: shared }).catch(() => undefined);
        shared.throwIfAborted();
        if (levels) attachVocalEnvelope(pcm, levels);
        if (!perf || !attachPerformance(pcm, perf)) this.backfill(output, pcm.length);
        // 不等查詢結果：開唱不能被網路拖慢，查到的下次播放才用。
        await this.loadLyrics(output, song, pcm, shared);
        return pcm;
      }
      return this.renderQueue.run(shared, () => this.prepare(song, shared, report),
        () => report("等待前一首歌曲處理完成"));
    }, progress);
  }

  private backfill(output: string, pcmBytes: number): void {
    if (this.backfills.has(output)) return;
    this.backfills.add(output);
    this.backfillTail = this.backfillTail.then(async () => {
      const signal = this.shutdown.signal;
      if (signal.aborted) return;
      // 先寫暫存檔，驗證通過才改名，播放端不會讀到半成品。
      const temp = output + ".perf.tmp";
      try {
        const rms = output + ".rms";
        await this.analyzeMix(output, existsSync(rms) ? rms : undefined, temp, signal);
        signal.throwIfAborted();
        if (!parsePerformance(await readFile(temp), pcmBytes)) return;
        await rename(temp, output + ".perf");
        this.backfills.delete(output);
      } finally {
        await rm(temp, { force: true, maxRetries: 4 });
      }
    }).catch(() => undefined);
  }

  /**
   * 掛上快取的歌詞；沒有紀錄時排入背景查詢。
   * 查詢本身包在物件裡回傳，await 本函式時才不會連查詢一起等。
   */
  private async loadLyrics(output: string, song: Song, pcm: Buffer, signal: AbortSignal,
    subtitle?: Subtitle): Promise<{ lookup?: Promise<void> }> {
    if (!(this.settings.lyrics ?? this.settings.youtube === true)) return {};
    const saved = await readFile(output + ".lyrics.json", "utf8").catch(() => undefined);
    signal.throwIfAborted();
    const record = saved === undefined ? undefined : readLyricsRecord(saved);
    if (record?.lines) attachLyrics(pcm, record.lines);
    if (record && (record.subtitlesChecked || this.noSubtitles.has(output) || !this.subtitlesAllowed(song))) return {};
    // 只有影片 ID、沒有歌名時查不到東西，也不該把 ID 送出去。
    if (song.title.startsWith("已轉唱歌曲 ")) return {};
    // 音量軌是獨立的小陣列，排隊期間不必為此留住整首歌。
    return { lookup: this.lookupLyrics(output, song, pcm.length / (48000 * 4), vocalAt(pcm, 0), record, subtitle) };
  }

  private subtitlesAllowed(song: Song): song is Extract<Song, { videoId: string }> {
    return "videoId" in song && this.settings.youtube === true && (this.settings.lyrics ?? true);
  }

  private async saveLyrics(output: string, record: string): Promise<void> {
    const temp = output + ".lyrics.tmp";
    try {
      await writeFile(temp, record);
      await rename(temp, output + ".lyrics.json");
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * 來源順序：原文語言的人工字幕、歌詞庫、其他語言的人工字幕。
   * record 是已有的紀錄：先前查無，或還沒看過字幕的歌詞庫結果。
   */
  private lookupLyrics(output: string, song: Song, seconds: number, levels?: Float32Array,
    record?: LyricsRecord, subtitle?: Subtitle): Promise<void> {
    const known = this.lyricsJobs.get(output);
    if (known) return known;
    // 失敗的留在表中，本次程序內不再重試。
    const job = this.resolveLyrics(output, song, seconds, levels, record, subtitle)
      .then(done => { if (done) this.lyricsJobs.delete(output); })
      .catch(error => {
        // 限流則等期限過後再查。
        if (!(error instanceof LyricsBusy)) return;
        this.lyricsPausedUntil = Date.now() + error.retryMs;
        this.lyricsJobs.delete(output);
      });
    this.lyricsJobs.set(output, job);
    return job;
  }

  /** 回傳 false 代表有步驟失敗，本次程序內不要再試。 */
  private async resolveLyrics(output: string, song: Song, seconds: number, levels?: Float32Array,
    record?: LyricsRecord, subtitle?: Subtitle): Promise<boolean> {
    const signal = this.shutdown.signal;
    let checked = record?.subtitlesChecked === true || this.noSubtitles.has(output);
    let other = this.otherSubtitles.get(output);
    let done = true;
    if (!checked && !other && this.subtitlesAllowed(song)) {
      try {
        const result = await this.findSubtitles(song, seconds, "original", subtitle);
        if (result?.found) {
          await this.saveSubtitles(output, result.found);
          return true;
        }
        if (result?.plan?.other) {
          other = { info: result.plan.info, other: result.plan.other };
          this.otherSubtitles.set(output, other);
        } else checked = result !== undefined;
      } catch (error) {
        ({ checked, done } = this.subtitleFailure(error));
      }
      // 歌詞庫查詢之後若失敗就不會寫檔，另外記在記憶體，免得下次又問一次影片。
      if (checked) this.noSubtitles.add(output);
    }
    signal.throwIfAborted();
    if (record?.lines) {
      // 已有歌詞庫的結果，其他語言的字幕用不上。
      this.otherSubtitles.delete(output);
      if ((checked || other) && !record.subtitlesChecked) await this.markSubtitlesChecked(output);
      return done;
    }
    if (!record) {
      // 只有歌詞庫查詢串接：字幕要排 YouTube 佇列，可能等很久，不能卡住其他歌。
      const library = this.lyricsTail.then(async () => {
        if (signal.aborted) return "skipped";
        // 限流暫停中沒有查，期限過後再來。
        if (Date.now() < this.lyricsPausedUntil) return "paused";
        const found = await findLyrics(song.title, seconds, levels, signal, this.lyricsFetch, this.details(song));
        signal.throwIfAborted();
        const settled = checked || (found !== undefined && other !== undefined);
        await this.saveLyrics(output, lyricsRecord(found, Date.now(), { subtitlesChecked: settled || undefined }));
        if (found) this.otherSubtitles.delete(output);
        return found ? "found" : "none";
      });
      this.lyricsTail = library.then(() => undefined, () => undefined);
      const result = await library;
      if (result === "paused") return true;
      if (result !== "none") return done;
    } else if (checked && !record.subtitlesChecked) await this.markSubtitlesChecked(output);
    if (!other || !this.subtitlesAllowed(song)) return done;
    // 到這裡歌詞庫確定沒有結果。
    try {
      const result = await this.findSubtitles(song, seconds, "other", other);
      if (!result) return done;
      if (result.found) await this.saveSubtitles(output, result.found);
      else await this.markSubtitlesChecked(output);
      checked = true;
    } catch (error) {
      ({ checked, done } = this.subtitleFailure(error));
      if (checked) await this.markSubtitlesChecked(output);
    }
    if (checked) {
      this.otherSubtitles.delete(output);
      this.noSubtitles.add(output);
    }
    return done;
  }

  /** 影片本身拿不到，再問也一樣；冷卻與限流等期限過後再問；其他失敗下次啟動再試。 */
  private subtitleFailure(error: unknown) {
    this.shutdown.signal.throwIfAborted();
    const kind = error instanceof SongError ? error.kind : undefined;
    const checked = kind === "private" || kind === "unavailable" || kind === "restricted";
    return { checked, done: checked || kind === "cooldown" || kind === "verification" || kind === "limited" };
  }

  private async saveSubtitles(output: string, found: SubtitleLyrics): Promise<void> {
    await this.saveLyrics(output, lyricsRecord(found, Date.now(), { source: "youtube", subtitlesChecked: true }));
  }

  /**
   * 抓指定順位的字幕。回傳 undefined 代表冷卻中沒有問；found 空缺代表這個順位沒有可用的字幕。
   * plan 是影片的字幕清單，下載原曲時或前一個順位已取得就不再解析影片。
   */
  private async findSubtitles(song: Extract<Song, { videoId: string }>, seconds: number,
    tier: "original" | "other", plan?: Subtitle) {
    if (plan === null || plan && !plan[tier]) return { plan, found: undefined };
    // 冷卻中不排隊，下次播放再試。
    if (this.youtube.cooling()) return;
    const signal = this.shutdown.signal;
    const dir = await mkdtemp(path.join(this.cache, "lyrics-"));
    try {
      const source = path.join(dir, "source");
      const found = await this.youtube.request("subtitle", signal, async () => {
        if (plan === undefined) {
          await this.ytDlp(["--skip-download", "--write-info-json", "-o", source, "--", videoUrl(song.videoId)], signal, 30000);
          const json = await readFile(source + ".info.json", "utf8");
          this.keepDetails(song.videoId, json);
          plan = subtitleFrom(json, song.title);
        }
        const lang = plan?.[tier];
        if (!lang) return;
        await writeFile(source + ".sub.json", plan!.info);
        await this.ytDlp(["--load-info-json", source + ".sub.json", "--skip-download", "--write-subs",
          "--sub-langs", lang.replace(/[^\w-]/g, "\\$&"), "--sub-format", "vtt", "-o", source], signal, 30000);
        return subtitleLyrics(await readFile(source + "." + lang + ".vtt", "utf8"), seconds);
      });
      return { plan, found };
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 4 });
    }
  }

  private async markSubtitlesChecked(output: string): Promise<void> {
    const data = JSON.parse(await readFile(output + ".lyrics.json", "utf8"));
    await this.saveLyrics(output, JSON.stringify({ ...data, subtitlesChecked: true, subtitleRules: SUBTITLE_RULES }));
  }

  /**
   * 剛轉唱完還沒開唱，等歌詞查完再開唱：歌詞隨開唱的音訊送出，晚到就補不上。
   * waitMs 只防異常卡住（例如 YouTube 佇列被其他下載重試占住），超過才讓查詢在背景完成。
   * 正常最慢約是兩段下載間隔各 10 秒加三次 yt-dlp 各 30 秒，再加歌詞庫查詢。
   */
  private async firstLyrics(output: string, song: Song, pcm: Buffer, signal: AbortSignal, waitMs = 120000,
    subtitle?: Subtitle, progress?: SongProgress): Promise<void> {
    const { lookup } = await this.loadLyrics(output, song, pcm, signal, subtitle);
    if (!lookup) return;
    progress?.("⑦ 查詢歌詞");
    const done = new AbortController();
    await Promise.race([lookup, sleep(waitMs, undefined, { signal: AbortSignal.any([signal, done.signal]) })
      .catch(() => undefined)]);
    done.abort();
    signal.throwIfAborted();
    const saved = await readFile(output + ".lyrics.json", "utf8").catch(() => undefined);
    const lines = saved === undefined ? undefined : readLyricsRecord(saved)?.lines;
    if (lines) attachLyrics(pcm, lines);
  }

  /** 回傳產生這次成品的腳本指紋。無法確定是哪一版時回傳 undefined。 */
  private async infer(job: string, estimate: SongEstimate, signal: AbortSignal, progress: SongProgress): Promise<string | undefined> {
    const resident = this.settings.residentBatch !== false;
    if (resident && !this.unified) progress("② 載入 Giant 和 RVC C 常駐模型", estimate.initial());
    const unified = resident ? this.unified ?? await this.startUnified(signal) : undefined;
    // 磁碟上的腳本更新後不重啟常駐程序：merge 或逐檔編輯途中的半成品會讓原本正常的程序起不來。
    // 新腳本在重新啟動機器人後生效，在那之前成品都記在舊指紋的鍵下。
    const scripts = unified ? this.unifiedScripts : await singingScriptFingerprint(this.scriptDir);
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
    // 單次模式每個階段各開新行程、各讀一次腳本，途中被改過就可能是新舊混合。
    return unified || scripts === await singingScriptFingerprint(this.scriptDir) ? scripts : undefined;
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

  /** 把 Python 寫下的轉唱診斷補上歌曲資訊，留在快取檔旁供日後掃全庫找問題歌。任何失敗都不影響播放。 */
  private async saveDiagnostics(job: string, output: string, song: Song): Promise<void> {
    const target = output.replace(/\.wav$/, ".json");
    try {
      const report: unknown = JSON.parse((await readFile(path.join(job, "render.json"), "utf8")).replace(/^\uFEFF/, ""));
      if (typeof report !== "object" || report === null || Array.isArray(report)) throw new Error("診斷檔格式不符");
      await writeFile(target, JSON.stringify({
        ...report, videoId: "videoId" in song ? song.videoId : undefined, title: song.title,
        createdAt: new Date().toISOString(), version: renderVersion,
      }));
    } catch {
      // 留著上一次的診斷會對不上剛換新的音檔。
      await rm(target, { force: true }).catch(() => undefined);
    }
  }

  private async prepare(song: Song, signal: AbortSignal, progress: SongProgress): Promise<Buffer> {
    await mkdir(this.cache, { recursive: true });
    const job = await mkdtemp(path.join(this.cache, "render-"));
    try {
      let source: string;
      let downloaded = false;
      let subtitle: Subtitle | undefined;
      if ("file" in song) {
        source = song.file;
      } else {
        if (!videoId.test(song.videoId)) throw new Error("無效歌曲");
        source = path.join(job, "source");
        if (await this.sources?.restore(song.videoId, source, signal)) {
          progress("① 讀取已保存的原曲");
        } else {
          if (!this.settings.youtube) throw new SongError("unavailable");
          // 順便存下影片資訊（不多發請求），需要字幕時不必再解析一次影片。
          const wantInfo = this.subtitlesAllowed(song);
          await this.youtube.request("download", signal, async () => {
            const output = await this.ytDlp(["--max-filesize", "80M", "--match-filter",
              "!is_live", "-f", "bestaudio/best", ...(wantInfo ? ["--write-info-json"] : []), "-o", source,
              "--", videoUrl(song.videoId)], signal, 120000);
            signal.throwIfAborted();
            const file = await stat(source).catch(error => {
              if (error.code !== "ENOENT") throw new SongError("storage");
            });
            if (!file?.isFile() || file.size === 0) throw skippedDownload(output);
          }, progress);
          downloaded = true;
          // 讀不到或壞掉就當作不知道，之後需要字幕時再解析；不能影響轉唱。
          if (wantInfo) {
            subtitle = await readFile(source + ".info.json", "utf8").then(json => {
              this.keepDetails(song.videoId, json);
              return subtitleFrom(json, song.title);
            }).catch(() => undefined);
          }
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
      const scripts = await this.infer(path.resolve(job), estimate, signal, progress);
      const perf = await this.analyze(path.resolve(job), signal, progress);
      const mix = path.join(job, "mix.wav");
      const pcm = decodeMix(await readFile(mix, { signal }));
      signal.throwIfAborted();
      const envelope = path.join(job, "vocal.rms");
      const levels = await readFile(envelope, { signal }).catch(() => undefined);
      signal.throwIfAborted();
      const mouth = levels !== undefined && attachVocalEnvelope(pcm, levels);
      const stage = perf !== undefined && attachPerformance(pcm, perf);
      // 點歌時的快取鍵在排隊、下載之前算好，輪到這首時執行的腳本可能已是另一版。
      // 成品只存進實際版本的鍵；版本無法確定時這次照常播放，但不進快取。
      const output = scripts && await this.cachePath(song, scripts);
      if (output) {
        if (mouth) await rename(envelope, output + ".rms").catch(() => undefined);
        else await rm(output + ".rms", { force: true }).catch(() => undefined);
        if (stage) await rename(path.join(job, "vocal.perf"), output + ".perf").catch(() => undefined);
        else await rm(output + ".perf", { force: true }).catch(() => undefined);
        await rename(mix, output);
        await this.saveDiagnostics(job, output, song);
        await this.firstLyrics(output, song, pcm, signal, undefined, subtitle, progress);
      }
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
