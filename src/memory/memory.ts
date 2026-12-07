import type { DatabaseSync } from "node:sqlite";
import { openDatabase } from "./db.js";
import { MemoryError } from "./memory-errors.js";
export { formatPersonalMemoryReference } from "../core/text.js";

export type MemorySource = "manual" | "channel";

export interface MemoryFact {
  key: string;
  value: string;
  source?: MemorySource;
}

export interface MemberPublicFacts {
  ownerId: string;
  speaker: string;
  facts: MemoryFact[];
}

export { MemoryError } from "./memory-errors.js";

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return rows.some((row) => String(row.name) === column);
}

/**
 * 個人記憶資料表（facts），與頻道歷史共用同一個 SQLite 資料庫。
 * source='manual' 為手動私密記憶（僅本人可見）；source='channel' 為公開頻道自動整理（可被同伺服器點名引用）。
 */
export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(
    target: string | DatabaseSync,
    private readonly ttlDays = 0,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 3650) {
      throw new MemoryError("記憶保存天數必須介於 0 與 3650；0 代表永久保存。");
    }
    this.ownsDb = typeof target === "string";
    this.db = typeof target === "string" ? openDatabase(target) : target;
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS facts (
          scope TEXT NOT NULL,
          owner TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT 'manual',
          owner_name TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (scope, owner, key)
        );
      `);
      if (!hasColumn(this.db, "facts", "source")) {
        this.db.exec("ALTER TABLE facts ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';");
      }
      if (!hasColumn(this.db, "facts", "owner_name")) {
        this.db.exec("ALTER TABLE facts ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';");
      }
      this.purge();
    } catch (error) {
      if (this.ownsDb) this.db.close();
      throw error;
    }
  }

  private purge(): void {
    this.db.prepare("DELETE FROM facts WHERE expires_at > 0 AND expires_at <= ?").run(this.now());
  }

  list(scope: string, owner: string): MemoryFact[] {
    this.purge();
    return this.db
      .prepare("SELECT key, value FROM facts WHERE scope = ? AND owner = ? ORDER BY key")
      .all(scope, owner)
      .map((row) => ({ key: String(row.key), value: String(row.value) }));
  }

  set(
    scope: string,
    owner: string,
    key: string,
    value: string,
    options: { source?: MemorySource; ownerName?: string } = {},
  ): void {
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
    const source: MemorySource = options.source ?? "manual";
    const ownerName = (options.ownerName ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.list(scope, owner);
      if (!existing.some((fact) => fact.key === key) && existing.length >= 12) {
        throw new MemoryError("最多保存 12 項記憶，請先刪除舊項目。");
      }
      this.db
        .prepare(`
          INSERT INTO facts (scope, owner, key, value, expires_at, source, owner_name)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (scope, owner, key) DO UPDATE SET
            value = excluded.value,
            expires_at = excluded.expires_at,
            source = CASE WHEN excluded.source = 'manual' THEN 'manual' ELSE facts.source END,
            owner_name = CASE WHEN excluded.owner_name != '' THEN excluded.owner_name ELSE facts.owner_name END
        `)
        .run(
          scope,
          owner,
          key,
          value,
          this.ttlDays === 0 ? 0 : this.now() + this.ttlDays * 86400000,
          source,
          ownerName,
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * 依成員名稱或稱呼查詢同伺服器內「由公開頻道整理」的記憶（source = 'channel'），
   * 絕不回傳其他使用者手動 /remember 的私密記憶。
   */
  findPublicByMemberNames(
    scope: string,
    excludeOwner: string,
    names: readonly string[],
    maxMembers: number = 2,
  ): MemberPublicFacts[] {
    this.purge();
    const cleanedNames = names
      .map((n) => n.trim().toLowerCase())
      .filter((n) => n.length >= 1);
    if (cleanedNames.length === 0) return [];

    const rows = this.db
      .prepare(`
        SELECT owner, owner_name, key, value
        FROM facts
        WHERE scope = ? AND owner != ? AND source = 'channel'
        ORDER BY owner, key
      `)
      .all(scope, excludeOwner) as Array<{
      owner: unknown;
      owner_name: unknown;
      key: unknown;
      value: unknown;
    }>;

    const byOwner = new Map<string, { speaker: string; facts: MemoryFact[] }>();
    for (const row of rows) {
      const ownerId = String(row.owner);
      const speaker = String(row.owner_name || "");
      let entry = byOwner.get(ownerId);
      if (!entry) {
        entry = { speaker, facts: [] };
        byOwner.set(ownerId, entry);
      } else if (!entry.speaker && speaker) {
        entry.speaker = speaker;
      }
      entry.facts.push({ key: String(row.key), value: String(row.value), source: "channel" });
    }

    const matched: MemberPublicFacts[] = [];
    for (const [ownerId, entry] of byOwner) {
      const speakerLower = entry.speaker.toLowerCase();
      const aliasHit = entry.facts.some(
        (f) =>
          (f.key.includes("稱呼") || f.key.includes("名字") || f.key.includes("外號") || f.key.includes("暱稱")) &&
          cleanedNames.some((n) => f.value.toLowerCase().includes(n)),
      );
      const nameHit = speakerLower !== "" && cleanedNames.some((n) => speakerLower.includes(n) || n.includes(speakerLower));
      if (nameHit || aliasHit) {
        matched.push({
          ownerId,
          speaker: entry.speaker || ownerId,
          facts: entry.facts,
        });
        if (matched.length >= maxMembers) break;
      }
    }
    return matched;
  }

  forget(scope: string, owner: string, key: string): boolean {
    return (
      Number(
        this.db
          .prepare("DELETE FROM facts WHERE scope = ? AND owner = ? AND key = ?")
          .run(scope, owner, key).changes,
      ) > 0
    );
  }

  clear(scope: string, owner: string): void {
    this.db.prepare("DELETE FROM facts WHERE scope = ? AND owner = ?").run(scope, owner);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}
