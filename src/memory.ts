import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryError } from "./memory-errors.js";

export interface MemoryFact { key: string; value: string; }
export { MemoryError } from "./memory-errors.js";

/** 只保存使用者明確要求的資料；不保存逐字稿、模型輸出或憑證。 */
export class MemoryStore {
  private readonly db: DatabaseSync;
  constructor(
    filename: string,
    private readonly ttlDays = 0,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 3650) {
      throw new MemoryError("記憶保存天數必須介於 0 與 3650；0 代表永久保存。");
    }
    if (filename !== ":memory:") mkdirSync(path.dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    try {
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      if (version !== 0 && version !== 1) throw new MemoryError("記憶資料庫版本不支援，請先備份再升級。");
      this.db.exec(`
        PRAGMA secure_delete = ON;
        PRAGMA journal_mode = DELETE;
        CREATE TABLE IF NOT EXISTS facts (
          scope TEXT NOT NULL, owner TEXT NOT NULL, key TEXT NOT NULL,
          value TEXT NOT NULL, expires_at INTEGER NOT NULL,
          PRIMARY KEY (scope, owner, key)
        );
        PRAGMA user_version = 1;
      `);
      this.purge();
    } catch (error) { this.db.close(); throw error; }
  }

  private purge(): void {
    this.db.prepare("DELETE FROM facts WHERE expires_at > 0 AND expires_at <= ?").run(this.now());
  }

  list(scope: string, owner: string): MemoryFact[] {
    this.purge();
    return this.db.prepare("SELECT key, value FROM facts WHERE scope = ? AND owner = ? ORDER BY key")
      .all(scope, owner).map((row) => ({ key: String(row.key), value: String(row.value) }));
  }

  set(scope: string, owner: string, key: string, value: string): void {
    if (!/^[\p{L}\p{N}_-]+$/u.test(key)) {
      throw new MemoryError("名稱只能包含文字、數字、底線或連字號，且不可留空。");
    }
    if (Buffer.byteLength(key) > 40) {
      throw new MemoryError("名稱太長（約限 13 個中文字或 40 個英數字），請縮短一點。");
    }
    if (!value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
      throw new MemoryError("內容不可空白，也不可包含換行或控制字元。");
    }
    if (Buffer.byteLength(value) > 240) {
      throw new MemoryError("內容太長（約限 80 個中文字或 240 個英數字），請精簡一點。");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.list(scope, owner);
      if (!existing.some((fact) => fact.key === key) && existing.length >= 12) {
        throw new MemoryError("最多保存 12 項記憶，請先刪除舊項目。");
      }
      this.db.prepare(`INSERT INTO facts (scope, owner, key, value, expires_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (scope, owner, key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
        .run(scope, owner, key, value, this.ttlDays === 0 ? 0 : this.now() + this.ttlDays * 86400000);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  forget(scope: string, owner: string, key: string): boolean {
    return Number(this.db.prepare("DELETE FROM facts WHERE scope = ? AND owner = ? AND key = ?")
      .run(scope, owner, key).changes) > 0;
  }

  clear(scope: string, owner: string): void {
    this.db.prepare("DELETE FROM facts WHERE scope = ? AND owner = ?").run(scope, owner);
  }

  close(): void { this.db.close(); }
}
