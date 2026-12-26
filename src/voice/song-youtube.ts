import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { SongError } from "./song-error.js";
import type { SongProgress } from "./song-eta.js";
import { SongQueue } from "./song-jobs.js";
import type { SongMeta } from "./song-lyrics.js";

const minute = 60000;
const hour = 60 * minute;
const cooldownMinutes = [1, 3, 5, 10, 30] as const;
const day = 24 * hour;
const gap = 10000;
const downloadRetrySeconds = [10, 30, 60] as const;
type Track = { title: string; videoId: string };

export function queryKey(title: string) {
  const text = title.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
  return createHash("sha256").update(text).digest("hex");
}

/** 查詢和下載共用冷卻狀態，資料庫不記錄原始搜尋字串、網址或子程序輸出。 */
export class SongYouTube {
  private readonly queue = new SongQueue();
  private db?: DatabaseSync;

  constructor(private readonly file: string, private readonly now = () => Date.now(),
    private readonly wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
    private readonly random = Math.random) {}

  private open() {
    if (this.db) return this.db;
    // CLI 與純本機曲庫無須載入 SQLite。
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(this.file);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, title TEXT NOT NULL, checked INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS details(id TEXT PRIMARY KEY, meta TEXT NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS searches(hash TEXT PRIMARY KEY, id TEXT NOT NULL, checked INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS limits(singleton INTEGER PRIMARY KEY, resume INTEGER, minutes INTEGER, nextDownload INTEGER);" +
        "CREATE TABLE IF NOT EXISTS failures(at INTEGER, phase TEXT, kind TEXT, attempt INTEGER);" +
        "INSERT OR IGNORE INTO limits VALUES(1,0,0,0)");
      // 舊版以小時計算。保留觸發時間，將舊的四個級距依序換成分鐘。
      if (db.prepare("PRAGMA table_info(limits)").all().some(column => column.name === "hours")) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const row = db.prepare("SELECT resume,hours FROM limits WHERE singleton=1").get()!;
          const hours = Number(row.hours);
          const oldLevel = [1, 2, 4, 8].indexOf(hours);
          // 線上舊程序可能仍以小時的小數表示已縮短的等待時間。
          const minutes = cooldownMinutes[oldLevel] ?? Math.min(30, Math.round(hours * 60));
          db.exec("ALTER TABLE limits RENAME COLUMN hours TO minutes");
          db.prepare("UPDATE limits SET resume=?, minutes=? WHERE singleton=1")
            .run(Number(row.resume) - Math.round(hours * hour) + minutes * minute, minutes);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      }
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() {
    this.db?.close();
    this.db = undefined;
  }

  // 過期的對照只用來尋找本機音檔，不能單靠過期資料啟動下載。
  recall(id: string | undefined, title: string) {
    if (!this.db && !existsSync(this.file)) return;
    const db = this.open();
    const row = id ? db.prepare("SELECT id,title,checked FROM videos WHERE id=?").get(id)
      : db.prepare("SELECT v.id, v.title, min(v.checked,s.checked) AS checked FROM videos v JOIN searches s ON v.id=s.id WHERE s.hash=?")
        .get(queryKey(title));
    if (!row || typeof row.id !== "string" || !/^[a-zA-Z0-9_-]{11}$/.test(row.id) || typeof row.title !== "string") return;
    return { song: { videoId: row.id, title: row.title }, fresh: Number(row.checked) > this.now() - day };
  }

  remember(song: Track, query?: string) {
    const db = this.open();
    const now = this.now();
    db.prepare("INSERT OR REPLACE INTO videos VALUES(?,?,?)").run(song.videoId, song.title, now);
    const alias = db.prepare("INSERT OR REPLACE INTO searches VALUES(?,?,?)");
    alias.run(queryKey(song.title), song.videoId, now);
    if (query) alias.run(queryKey(query), song.videoId, now);
  }

  /** 影片的歌曲欄位，查歌詞用。來自原本就要發的請求，不為此另外解析影片。 */
  describe(id: string, meta: SongMeta) {
    this.open().prepare("INSERT OR REPLACE INTO details VALUES(?,?)").run(id, JSON.stringify(meta));
  }

  details(id: string): SongMeta | undefined {
    if (!this.db && !existsSync(this.file)) return;
    const row = this.open().prepare("SELECT meta FROM details WHERE id=?").get(id);
    return row && JSON.parse(String(row.meta));
  }

  /** 冷卻中。不重要的請求先看這個，就不必進佇列。 */
  cooling(): boolean {
    if (!this.db && !existsSync(this.file)) return false;
    return Number(this.open().prepare("SELECT resume FROM limits WHERE singleton=1").get()!.resume) > this.now();
  }

  request<T>(kind: "lookup" | "download" | "subtitle", signal: AbortSignal, execute: () => Promise<T>, progress?: SongProgress) {
    const download = kind === "download";
    // 字幕也是向 YouTube 取檔案，和下載共用間隔；但它可有可無，失敗一律不重試。
    const spaced = download || kind === "subtitle";
    return this.queue.run(signal, async () => {
      const db = this.open();
      const limits = db.prepare("SELECT * FROM limits WHERE singleton=1").get()!;
      const resume = Number(limits.resume);
      if (resume > this.now()) throw new SongError("cooldown", resume);
      let next = spaced ? Number(limits.nextDownload) : 0;
      for (let attempt = 0; ; attempt++) {
        const stage = "① 下載 YouTube 原曲" + (attempt ? "（重試 " + attempt + "/" + downloadRetrySeconds.length + "）" : "");
        const delay = next - this.now();
        if (delay > 0) {
          if (download && attempt) progress?.(stage, undefined, next);
          else if (download) progress?.("① 等待下載間隔");
          await this.wait(delay, signal);
        }
        signal.throwIfAborted();
        if (download) progress?.(stage);
        signal.throwIfAborted();
        let retryDelay = gap;
        try {
          return await execute();
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof SongError)) throw error;
          // 只留最近 20 筆分類，不保存網址、歌名、命令列、使用者或子程序的原始輸出。
          try {
            db.prepare("INSERT INTO failures(at,phase,kind,attempt) VALUES(?,?,?,?)")
              .run(this.now(), kind, error.kind, attempt + 1);
            db.exec("DELETE FROM failures WHERE rowid NOT IN (SELECT rowid FROM failures ORDER BY rowid DESC LIMIT 20)");
          } catch { /* 診斷記錄失敗不影響原本的錯誤與冷卻處理 */ }
          if (error.kind === "verification" || error.kind === "limited") {
            const now = this.now();
            const previous = resume && now - resume < day ? Number(limits.minutes) : 0;
            const minutes = cooldownMinutes.find(value => value > previous) ?? cooldownMinutes.at(-1)!;
            const until = now + minutes * minute;
            db.prepare("UPDATE limits SET resume=?, minutes=? WHERE singleton=1").run(until, minutes);
            throw new SongError(error.kind, until);
          }
          const transient = error.kind === "network" || error.kind === "timeout" || (download && error.kind === "interrupted");
          if (!transient || kind === "subtitle") throw error;
          if (download) {
            const base = downloadRetrySeconds[attempt];
            if (base === undefined) throw error;
            // 每輪只抽一次整秒延遲，增加 0～20%，保留最短等待時間。
            const jitter = Math.floor(this.random() * (Math.floor(base * 0.2) + 1));
            retryDelay = (base + jitter) * 1000;
          } else if (attempt > 0) {
            throw error; // 查歌仍只重試一次。
          }
        } finally {
          const finished = this.now();
          next = finished + retryDelay;
          // 取消只結束該首的退避，後續歌曲仍須遵守共用下載間隔。
          if (spaced && db.isOpen) db.prepare("UPDATE limits SET nextDownload=? WHERE singleton=1").run(finished + gap);
        }
      }
    });
  }
}
