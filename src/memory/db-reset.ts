import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { loadAppConfig, loadEnv } from "../config.js";
import { openDatabase } from "./db.js";

export type ResetMode = "extract" | "db";

export interface ExtractResetResult {
  clearedFacts: number;
  clearedStates: number;
  existed: boolean;
}

/**
 * 清除自動從頻道歷史整理的個人記憶（source = 'channel'）與抽取進度，
 * 保留已同步的頻道歷史與手動 /remember 存的記憶。
 */
export function resetExtractedMemory(dbPath: string): ExtractResetResult {
  if (dbPath === ":memory:" || !existsSync(dbPath)) {
    return { clearedFacts: 0, clearedStates: 0, existed: false };
  }
  const db = openDatabase(dbPath);
  try {
    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name?: unknown }>
      ).map((row) => String(row.name)),
    );
    let clearedFacts = 0;
    let clearedStates = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (tables.has("facts")) {
        clearedFacts = Number(
          db.prepare("DELETE FROM facts WHERE source = 'channel'").run().changes,
        );
      }
      if (tables.has("memory_extract_state")) {
        clearedStates = Number(db.prepare("DELETE FROM memory_extract_state").run().changes);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { clearedFacts, clearedStates, existed: true };
  } finally {
    db.close();
  }
}

/** 刪除整個 SQLite 資料庫檔及其 WAL/SHM 輔助檔（執行前需先關閉大肥魚）。 */
export function deleteDatabaseFiles(dbPath: string): string[] {
  if (dbPath === ":memory:") return [];
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
  const removed: string[] = [];
  for (const file of targets) {
    if (!existsSync(file)) continue;
    unlinkSync(file);
    removed.push(file);
  }
  return removed;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const base = path.basename(entry);
  return base === "db-reset.js" || base === "db-reset.ts";
}

if (isDirectRun()) {
  loadEnv();
  const mode = process.argv[2] as ResetMode | undefined;
  const config = loadAppConfig();
  if (mode === "extract") {
    const res = resetExtractedMemory(config.dbPath);
    if (!res.existed) {
      console.log(`找不到資料庫檔案 ${config.dbPath}，無需清除。`);
    } else {
      console.log(
        `已清除自動整理的記憶 ${res.clearedFacts} 筆與抽取進度 ${res.clearedStates} 筆（保留頻道歷史與手動 /remember 記憶）。重啟後會重新整理。`,
      );
    }
  } else if (mode === "db") {
    try {
      const removed = deleteDatabaseFiles(config.dbPath);
      if (removed.length === 0) {
        console.log(`找不到資料庫檔案 ${config.dbPath}，無需刪除。`);
      } else {
        console.log(`已刪除資料庫檔案：${removed.map((f) => path.basename(f)).join("、")}。重啟後會重新建立並同步。`);
      }
    } catch (error) {
      console.error(
        "無法刪除資料庫（請先關閉正在執行的終端機聊天、Discord 機器人與 DBeaver 連線）：",
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }
  } else {
    console.error("用法：npm run reset:extract（重設自動整理記憶）或 npm run reset:db（清空整個資料庫）");
    process.exitCode = 1;
  }
}
