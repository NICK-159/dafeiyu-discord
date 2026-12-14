import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { SongError } from "./song-error.js";
import type { SongProgress } from "./song-eta.js";
import { SongQueue } from "./song-jobs.js";

const hour = 3600000;
const day = 24 * hour;
const gap = 10000;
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
    private readonly wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal })) {}

  private open() {
    if (this.db) return this.db;
    // CLI 與純本機曲庫無須載入 SQLite。
    const sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new sqlite.DatabaseSync(this.file);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS videos(id TEXT PRIMARY KEY, title TEXT NOT NULL, checked INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS searches(hash TEXT PRIMARY KEY, id TEXT NOT NULL, checked INTEGER NOT NULL);" +
        "CREATE TABLE IF NOT EXISTS limits(singleton INTEGER PRIMARY KEY, resume INTEGER, hours INTEGER, nextDownload INTEGER);" +
        "INSERT OR IGNORE INTO limits VALUES(1,0,0,0)");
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

  request<T>(kind: "lookup" | "download", signal: AbortSignal, execute: () => Promise<T>, progress?: SongProgress) {
    const download = kind === "download";
    return this.queue.run(signal, async () => {
      const db = this.open();
      const limits = db.prepare("SELECT * FROM limits WHERE singleton=1").get()!;
      const resume = Number(limits.resume);
      if (resume > this.now()) throw new SongError("cooldown", resume);
      let next = download ? Number(limits.nextDownload) : 0;
      for (let attempt = 0; ; attempt++) {
        const delay = next - this.now();
        if (delay > 0) {
          progress?.(attempt ? "① 等待重試下載" : "① 等待下載間隔");
          await this.wait(delay, signal);
        }
        signal.throwIfAborted();
        if (download) progress?.("① 下載 YouTube 原曲");
        try {
          return await execute();
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof SongError)) throw error;
          if (error.kind === "verification" || error.kind === "limited") {
            const hours = resume && this.now() - resume < day ? Math.min(8, Number(limits.hours) * 2) : 1;
            const until = this.now() + hours * hour;
            db.prepare("UPDATE limits SET resume=?, hours=? WHERE singleton=1").run(until, hours);
            throw new SongError(error.kind, until);
          }
          if (attempt || (error.kind !== "network" && error.kind !== "timeout")) throw error;
        } finally {
          next = this.now() + gap;
          if (download && db.isOpen) db.prepare("UPDATE limits SET nextDownload=? WHERE singleton=1").run(next);
        }
      }
    });
  }
}
