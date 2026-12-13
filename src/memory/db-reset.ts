import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { loadEnv, PROJECT_ROOT, resolveDatabasePath } from "../config.js";
import { openDatabase } from "./db.js";

export type ResetMode = "extract" | "db";

interface ProfileCounts { facts: number; pending: number; history: number; progress: number }
interface ProfileReset {
  file?: string;
  resetProfile(raw: string): { summary: ProfileCounts; json: string };
}
export interface ExtractResetResult {
  clearedFacts: number;
  clearedStates: number;
  existed: boolean;
  profiles: ProfileCounts;
}

/** 所有主庫記憶共用同一次交易。格式不符或任一步驟失敗時回滾，預覽只執行查詢。 */
export function resetExtractedMemory(dbPath: string, working?: ProfileReset, preview = false): ExtractResetResult {
  const hasMain = dbPath !== ":memory:" && existsSync(dbPath);
  const profiles = { facts: 0, pending: 0, history: 0, progress: 0 };
  const result = { clearedFacts: 0, clearedStates: 0, existed: hasMain || !!working?.file, profiles };
  if (!result.existed) return result;
  const file = hasMain ? dbPath : ":memory:";
  const db = preview ? new DatabaseSync(file, { readOnly: hasMain }) : openDatabase(file);
  try {
    if (preview) db.exec("PRAGMA query_only = ON");
    if (working?.file) {
      if (!existsSync(working.file)) throw new Error("找不到個人記憶庫");
      db.prepare("ATTACH DATABASE ? AS wm").run(working.file);
      if (!preview) db.exec("PRAGMA wm.secure_delete = ON");
    }
    db.exec(preview ? "BEGIN" : "BEGIN IMMEDIATE");
    const tables = new Set(db.prepare("SELECT name FROM main.sqlite_master WHERE type='table'").all().map(r => r.name));
    if (working?.file && tables.has("mastra_resources")) throw new Error("請先完成舊版記憶移轉");
    if (hasMain) {
      const clear = (table: string, filter = "") => {
        if (!tables.has(table)) return 0;
        const target = `main.${table} ${filter}`;
        return preview ? Number(db.prepare(`SELECT count(*) AS n FROM ${target}`).get()!.n)
          : Number(db.prepare(`DELETE FROM ${target}`).run().changes);
      };
      result.clearedFacts = clear("facts", "WHERE source='channel'");
      result.clearedStates = clear("memory_extract_state");
      profiles.progress += clear("working_memory_processed");
      // 關係陳述可重新擷取，保留成員主動忘記的時間界線。
      profiles.facts += clear("wm_relation_events");
    }
    if (working && (working.file || tables.has("mastra_resources"))) {
      // 舊版未升級的專案仍能預覽及重設。升級後只讀寫主庫，備份永不加入。
      const table = working.file ? "wm.mastra_resources" : "main.mastra_resources";
      const rows = db.prepare(`SELECT id, workingMemory FROM ${table} WHERE id GLOB 'discord:*'`).all();
      const update = db.prepare(`UPDATE ${table} SET workingMemory=?, updatedAt=? WHERE id=?`);
      for (const { id, workingMemory } of rows) {
        if (workingMemory == null || workingMemory === "") continue;
        if (typeof id !== "string" || !/^discord:[a-f0-9]{64}$/.test(id) || typeof workingMemory !== "string")
          throw new Error("個人記憶格式不符");
        const { summary, json } = working.resetProfile(workingMemory);
        if (json === workingMemory) continue;
        for (const key of Object.keys(profiles) as (keyof ProfileCounts)[]) profiles[key] += summary[key];
        if (!preview && update.run(json, new Date().toISOString(), id).changes !== 1)
          throw new Error("個人記憶未更新");
      }
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

export async function resetDiscordMemory(dbPath: string, root: string, preview = false) {
  const file = path.resolve(root, "data/studio/discord-profiles.db");
  const pending = dbPath !== ":memory:" && existsSync(file) && path.resolve(dbPath) !== file;
  let shared = false;
  if (!pending && dbPath !== ":memory:" && existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, {readOnly:true});
    try { shared = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mastra_resources'").get(); }
    finally { db.close(); }
  }
  const working = pending || shared ? {
    file: pending ? file : undefined,
    resetProfile: (await import(pathToFileURL(path.resolve(PROJECT_ROOT, "studio/src/profile/state.ts")).href)).resetProfile,
  } : undefined;
  return resetExtractedMemory(dbPath, working, preview);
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
  const dbPath = resolveDatabasePath();
  if (mode === "extract") {
    if (process.argv.slice(3).some(arg => arg !== "--dry-run")) {
      console.error("用法：npm run reset:extract [-- --dry-run]");
      process.exitCode = 1;
    } else {
      const preview = process.argv.includes("--dry-run");
      try {
        const res = await resetDiscordMemory(dbPath, PROJECT_ROOT, preview);
        const p = res.profiles;
        console.log(`${preview ? "預覽，未寫入" : "已清除"}｜舊自動記憶 ${res.clearedFacts} 筆、擷取進度 ${res.clearedStates} 筆｜` +
          `Working Memory 自動記憶 ${p.facts} 筆、待確認 ${p.pending} 筆、相關歷史 ${p.history} 筆、重播進度 ${p.progress} 筆`);
        console.log("保留手動記憶、忘記紀錄與頻道歷史。若已啟用歷史自動整理，下次啟動會重新整理。");
      } catch {
        console.error("重設未完成，請確認資料庫格式、Studio 套件與檔案鎖定狀態。");
        process.exitCode = 1;
      }
    }
  } else if (mode === "db") {
    try {
      const removed = deleteDatabaseFiles(dbPath);
      if (removed.length === 0) {
        console.log("找不到主資料庫檔案，無需刪除。");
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
