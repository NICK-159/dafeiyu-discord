import { existsSync, realpathSync, renameSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stateSchema } from "./state.ts";

const schema = `CREATE TABLE IF NOT EXISTS main.mastra_resources (
  id TEXT NOT NULL PRIMARY KEY,
  workingMemory TEXT,
  metadata TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
)`;

// 舊庫只當一次性來源。僅寫主庫，直接以 SQL 複製，保留 JSONB metadata 與原始時間戳。
export function prepareDiscordProfiles(db: DatabaseSync, root: string) {
  const source = resolve(root, "data/studio/discord-profiles.db");
  const location = db.location();
  if (!location || !existsSync(source) || realpathSync(location) === realpathSync(source)) {
    db.exec(schema);
    return 0;
  }
  const backup = source + ".migrated.bak";
  if (existsSync(backup)) throw new Error("已有舊記憶備份，請先確認來源");
  db.prepare("ATTACH DATABASE ? AS old_profiles").run(source);
  let count = 0;
  try {
    // 確保備份本體包含 WAL 內最新資料。尚有其他程序持有舊庫時不切換。
    const checkpoint = db.prepare("PRAGMA old_profiles.wal_checkpoint(TRUNCATE)").get();
    if (checkpoint?.busy !== 0) throw new Error("舊記憶庫仍在使用");
    db.exec("BEGIN IMMEDIATE");
    db.exec(schema);
    const rows = db.prepare("SELECT id,workingMemory FROM old_profiles.mastra_resources").all();
    for (const row of rows) {
      if (typeof row.id !== "string" || !/^discord:[a-f0-9]{64}$/.test(row.id) || typeof row.workingMemory !== "string")
        throw new Error("舊記憶包含非 Discord 檔案或無效資料");
      stateSchema.parse(JSON.parse(row.workingMemory));
    }
    db.exec(`INSERT INTO main.mastra_resources (id,workingMemory,metadata,createdAt,updatedAt)
      SELECT id,workingMemory,metadata,createdAt,updatedAt FROM old_profiles.mastra_resources WHERE true
      ON CONFLICT(id) DO NOTHING`);
    const mismatch = db.prepare(`SELECT 1 FROM old_profiles.mastra_resources s
      LEFT JOIN main.mastra_resources d ON d.id=s.id WHERE d.id IS NULL OR
      d.workingMemory IS NOT s.workingMemory OR d.metadata IS NOT s.metadata OR
      d.createdAt IS NOT s.createdAt OR d.updatedAt IS NOT s.updatedAt LIMIT 1`).get();
    if (mismatch) throw new Error("舊記憶與主庫資料衝突，已取消移轉");
    count = rows.length;
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.exec("DETACH DATABASE old_profiles");
  }

  // 提交後若程式中斷，下次仍會逐筆核對，資料一致才能封存舊檔。
  if (existsSync(backup) || (existsSync(source + "-wal") && statSync(source + "-wal").size))
    throw new Error("舊記憶庫無法封存，請先確認使用狀態");
  renameSync(source, backup);
  return count;
}
