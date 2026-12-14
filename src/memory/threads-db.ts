import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** 以排程單例作為遷移完成標記。Bot 和 Studio 同時啟動時，只有先取得寫鎖的一方匯入。 */
export function initializeTrendTables(db: DatabaseSync, root: string): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS threads_trends (
        id INTEGER PRIMARY KEY, topics TEXT NOT NULL, fetched INTEGER NOT NULL,
        due INTEGER NOT NULL, lease INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads_guild_trends (
        guild TEXT PRIMARY KEY, topics TEXT NOT NULL, fetched INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS threads_trend_seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
    let imported = false;
    if (!db.prepare("SELECT 1 FROM threads_trends WHERE id=1").get()) {
      const path = join(root, "data", "threads-trends.sqlite");
      if (existsSync(path)) {
        const old = new DatabaseSync(path, { readOnly: true });
        try {
          old.exec("BEGIN");
          const tables = new Set(old.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
          if (tables.has("trends")) {
            const row = old.prepare("SELECT topics, fetched, due FROM trends WHERE id=1").get();
            if (row) {
              db.prepare("INSERT INTO threads_trends (id, topics, fetched, due, lease) VALUES (1, ?, ?, ?, 0)")
                .run(row.topics!, row.fetched!, row.due!);
              imported = true;
            }
          }
          if (tables.has("guild_trends")) {
            const save = db.prepare("INSERT OR IGNORE INTO threads_guild_trends (guild, topics, fetched) VALUES (?, ?, ?)");
            for (const r of old.prepare("SELECT guild, topics, fetched FROM guild_trends").iterate()) {
              save.run(r.guild!, r.topics!, r.fetched!);
              imported = true;
            }
          }
          if (tables.has("trend_seen")) {
            const save = db.prepare("INSERT OR IGNORE INTO threads_trend_seen (key, at) VALUES (?, ?)");
            for (const r of old.prepare("SELECT key, at FROM trend_seen").iterate()) {
              save.run(r.key!, r.at!);
              imported = true;
            }
          }
        } finally { old.close(); }
      }
      db.exec("INSERT OR IGNORE INTO threads_trends (id, topics, fetched, due, lease) VALUES (1, '[]', 0, 0, 0)");
    }
    db.exec("COMMIT");
    return imported;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
