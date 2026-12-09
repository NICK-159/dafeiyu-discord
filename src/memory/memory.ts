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
 * 純查詢（不寫入、不清理）：列出某人的個人記憶，查詢時自行過濾已過期項目。
 * MemoryStore.list() 與本機唯讀 Debug 工具共用同一份 SQL 與排序。
 */
export function queryFacts(
  db: DatabaseSync,
  scope: string,
  owner: string,
  now: number = Date.now(),
): MemoryFact[] {
  return db
    .prepare(
      `SELECT key, value FROM facts
       WHERE scope = ? AND owner = ? AND (expires_at = 0 OR expires_at > ?)
       ORDER BY CASE WHEN source = 'manual' THEN 0 ELSE 1 END, updated_at DESC, key ASC`,
    )
    .all(scope, owner, now)
    .map((row) => ({ key: String(row.key), value: String(row.value) }));
}

/**
 * 純查詢（不寫入、不清理）：依成員名稱或稱呼查詢同伺服器內「由公開頻道整理」的記憶（source = 'channel'），
 * 絕不回傳其他使用者手動 /remember 的私密記憶；查詢時自行過濾已過期項目。
 */
export function queryPublicFactsByMemberNames(
  db: DatabaseSync,
  scope: string,
  excludeOwner: string,
  names: readonly string[],
  maxMembers: number = 2,
  now: number = Date.now(),
): MemberPublicFacts[] {
  const cleanedNames = names
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 1);
  if (cleanedNames.length === 0) return [];

  const rows = db
    .prepare(`
      SELECT owner, owner_name, key, value
      FROM facts
      WHERE scope = ? AND owner != ? AND source = 'channel'
        AND (expires_at = 0 OR expires_at > ?)
      ORDER BY owner, updated_at DESC, key ASC
    `)
    .all(scope, excludeOwner, now) as Array<{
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

/**
 * 個人記憶資料表（facts），與頻道歷史共用同一個 SQLite 資料庫。
 * source='manual' 為手動私密記憶（僅本人可見）；source='channel' 為公開頻道自動整理（可被同伺服器點名引用）。
 */
export const DEFAULT_MAX_FACTS_PER_OWNER = 50;
export const DEFAULT_MAX_FACT_KEY_CHARS = 20;
export const DEFAULT_MAX_FACT_VALUE_CHARS = 160;

export interface MemoryStoreLimits {
  maxFactsPerOwner?: number;
  maxKeyChars?: number;
  maxValueChars?: number;
}

export interface ResolvedMemoryStoreLimits {
  maxFactsPerOwner: number;
  maxKeyChars: number;
  maxValueChars: number;
}

export class MemoryStore {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly limits: ResolvedMemoryStoreLimits;

  constructor(
    target: string | DatabaseSync,
    private readonly ttlDays = 0,
    private readonly now: () => number = Date.now,
    limitsOrMaxFacts: number | MemoryStoreLimits = DEFAULT_MAX_FACTS_PER_OWNER,
  ) {
    if (!Number.isInteger(ttlDays) || ttlDays < 0 || ttlDays > 3650) {
      throw new MemoryError("記憶保存天數必須介於 0 與 3650；0 代表永久保存。");
    }
    const rawLimits: MemoryStoreLimits =
      typeof limitsOrMaxFacts === "number"
        ? { maxFactsPerOwner: limitsOrMaxFacts }
        : limitsOrMaxFacts;
    const maxFactsPerOwner = rawLimits.maxFactsPerOwner ?? DEFAULT_MAX_FACTS_PER_OWNER;
    const maxKeyChars = rawLimits.maxKeyChars ?? DEFAULT_MAX_FACT_KEY_CHARS;
    const maxValueChars = rawLimits.maxValueChars ?? DEFAULT_MAX_FACT_VALUE_CHARS;
    if (!Number.isInteger(maxFactsPerOwner) || maxFactsPerOwner < 1 || maxFactsPerOwner > 500) {
      throw new MemoryError("每人記憶上限必須介於 1 與 500 之間。");
    }
    if (!Number.isInteger(maxKeyChars) || maxKeyChars < 5 || maxKeyChars > 60) {
      throw new MemoryError("記憶名稱字數上限必須介於 5 與 60 之間。");
    }
    if (!Number.isInteger(maxValueChars) || maxValueChars < 20 || maxValueChars > 1000) {
      throw new MemoryError("單筆記憶內容字數上限必須介於 20 與 1000 之間。");
    }
    this.limits = { maxFactsPerOwner, maxKeyChars, maxValueChars };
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
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (scope, owner, key)
        );
      `);
      if (!hasColumn(this.db, "facts", "source")) {
        this.db.exec("ALTER TABLE facts ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';");
      }
      if (!hasColumn(this.db, "facts", "owner_name")) {
        this.db.exec("ALTER TABLE facts ADD COLUMN owner_name TEXT NOT NULL DEFAULT '';");
      }
      if (!hasColumn(this.db, "facts", "updated_at")) {
        this.db.exec("ALTER TABLE facts ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;");
      }
      this.purge();
    } catch (error) {
      if (this.ownsDb) this.db.close();
      throw error;
    }
  }

  getLimits(): ResolvedMemoryStoreLimits {
    return { ...this.limits };
  }

  private purge(now: number = this.now()): void {
    this.db.prepare("DELETE FROM facts WHERE expires_at > 0 AND expires_at <= ?").run(now);
  }

  list(scope: string, owner: string): MemoryFact[] {
    const now = this.now();
    this.purge(now);
    return queryFacts(this.db, scope, owner, now);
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
    if (Array.from(key).length > this.limits.maxKeyChars) {
      throw new MemoryError(`名稱太長（上限 ${this.limits.maxKeyChars} 字），請縮短一點。`);
    }
    if (!value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
      throw new MemoryError("內容不可空白，也不可包含換行或控制字元。");
    }
    if (Array.from(value).length > this.limits.maxValueChars) {
      throw new MemoryError(`內容太長（上限 ${this.limits.maxValueChars} 字），請精簡一點。`);
    }
    const source: MemorySource = options.source ?? "manual";
    const ownerName = (options.ownerName ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.list(scope, owner);
      if (!existing.some((fact) => fact.key === key) && existing.length >= this.limits.maxFactsPerOwner) {
        throw new MemoryError(`最多保存 ${this.limits.maxFactsPerOwner} 項記憶，請先刪除舊項目。`);
      }
      const nowMs = this.now();
      const expiresAt = this.ttlDays === 0 ? 0 : nowMs + this.ttlDays * 86_400_000;
      this.db
        .prepare(`
          INSERT INTO facts (scope, owner, key, value, expires_at, source, owner_name, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (scope, owner, key) DO UPDATE SET
            value = excluded.value,
            expires_at = excluded.expires_at,
            source = CASE WHEN excluded.source = 'manual' THEN 'manual' ELSE facts.source END,
            owner_name = CASE WHEN excluded.owner_name != '' THEN excluded.owner_name ELSE facts.owner_name END,
            updated_at = excluded.updated_at
        `)
        .run(scope, owner, key, value, expiresAt, source, ownerName, nowMs);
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
    const now = this.now();
    this.purge(now);
    return queryPublicFactsByMemberNames(this.db, scope, excludeOwner, names, maxMembers, now);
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
