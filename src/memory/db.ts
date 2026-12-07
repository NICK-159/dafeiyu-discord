import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 開啟單一 SQLite 資料庫檔案，啟用 WAL 與安全刪除，供所有資料表共用。 */
export function openDatabase(filename: string): DatabaseSync {
  if (filename !== ":memory:") {
    mkdirSync(path.dirname(filename), { recursive: true });
  }
  const db = new DatabaseSync(filename);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      PRAGMA journal_mode = WAL;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
