import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  type SequencedArchivedMessage,
  listRecentArchivedMessages,
  searchArchiveWithContext,
} from "../memory/archive.js";
import {
  type MemoryFact,
  queryFacts,
  queryPublicFactsByMemberNames,
} from "../memory/memory.js";
import { formatGuildPersonaSection, queryGuildPersona } from "../discord/guild-persona.js";
import { queryRecentDiaries } from "../discord/liveness.js";
import type { ReplyContextSources } from "../discord/reply-context.js";

/** 唯讀 Debug 工具無法開啟資料庫時的友善錯誤。 */
export class DebugDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DebugDbError";
  }
}

/**
 * 以唯讀模式開啟既有 SQLite 檔案，並加上 query_only 雙重保險。
 * 刻意不使用 openDatabase()（會建立目錄與檔案並切換 WAL），也不使用 immutable=1（正式 bot 可能同時在寫）。
 */
export function openReadOnlyDatabase(filename: string): DatabaseSync {
  if (filename === ":memory:") {
    throw new DebugDbError("DB_PATH 為 :memory:，沒有可供唯讀模擬的資料庫檔。");
  }
  if (!existsSync(filename)) {
    throw new DebugDbError(
      `找不到資料庫檔：${filename}\n` +
        "相對的 DB_PATH 會以專案根目錄解析；若在 git worktree 內執行，worktree 裡沒有 data/，" +
        "請把 DB_PATH 設為正式資料庫的絕對路徑。本工具只會唯讀開啟，不會建立或修改資料庫。",
    );
  }
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** 資料表或欄位不存在（功能從未啟用或舊版資料庫）時回傳 fallback，其餘錯誤照常拋出。 */
function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(message)) return fallback;
    throw error;
  }
}

export interface DebugGuildSummary {
  guildId: string;
  hasPersona: boolean;
  memberCount: number;
  factCount: number;
}

export interface DebugMemberSummary {
  id: string;
  /** 顯示名稱：facts.owner_name → 頻道歷史中該人最新的 speaker → ID。 */
  name: string;
  factCount: number;
}

export interface DebugAuthorSummary {
  id: string;
  name: string;
  messageCount: number;
}

export interface DebugChannelSummary {
  channelId: string;
  messageCount: number;
  lastMessageAt: number | null;
  hasDiary: boolean;
}

/** 唯讀資料來源：既可直接餵給 buildTextReplyContext，也提供 Debug 指令需要的清單查詢。 */
export interface ReadOnlyDebugSources {
  memoryStore: NonNullable<ReplyContextSources["memoryStore"]>;
  archiveStore: NonNullable<ReplyContextSources["archiveStore"]>;
  diaryStore: NonNullable<ReplyContextSources["diaryStore"]>;
  guildPersonaStore: NonNullable<ReplyContextSources["guildPersonaStore"]>;
  /** 某頻道歸檔中最後 limit 則訊息（由舊到新）。 */
  listRecentMessages(channelId: string, limit: number): SequencedArchivedMessage[];
  listGuilds(): DebugGuildSummary[];
  listGuildMembers(guildId: string): DebugMemberSummary[];
  /** 頻道歷史中的發話者；未指定頻道時為全部頻道。 */
  listAuthors(channelId?: string): DebugAuthorSummary[];
  listChannels(): DebugChannelSummary[];
}

const GUILD_SCOPE_PREFIX = "guild:";

/** 以純 SELECT 實作的資料來源；所有查詢都不寫入，過期記憶只在查詢時過濾、不會被刪除。 */
export function createReadOnlySources(
  db: DatabaseSync,
  now: () => number = Date.now,
): ReadOnlyDebugSources {
  const factColumns = (): Set<string> => {
    const rows = db.prepare("PRAGMA table_info(facts)").all() as Array<{ name?: unknown }>;
    return new Set(rows.map((row) => String(row.name)));
  };
  /** 舊版資料庫可能缺少 source／owner_name／updated_at 欄位（正式 bot 啟動時才會補上）。 */
  const isModernFacts = (columns: Set<string>): boolean =>
    columns.has("source") && columns.has("owner_name") && columns.has("updated_at");

  const latestSpeakers = (channelId?: string): DebugAuthorSummary[] =>
    safe(() => {
      // SQLite 保證與 MAX() 同列的裸欄位取自該最大值所在列，因此 speaker 即為該人最新的顯示名稱。
      const sql = `
        SELECT author_id, speaker, COUNT(*) AS cnt, MAX(created_at) AS last_at
        FROM channel_messages
        ${channelId === undefined ? "" : "WHERE channel_id = ?"}
        GROUP BY author_id
        ORDER BY cnt DESC, author_id ASC
      `;
      const stmt = db.prepare(sql);
      const rows = (channelId === undefined ? stmt.all() : stmt.all(channelId)) as Array<
        Record<string, unknown>
      >;
      return rows.map((row) => ({
        id: String(row.author_id),
        name: String(row.speaker || row.author_id),
        messageCount: Number(row.cnt),
      }));
    }, []);

  return {
    memoryStore: {
      list: (scope, owner) =>
        safe((): MemoryFact[] => {
          const columns = factColumns();
          if (columns.size === 0) return [];
          if (isModernFacts(columns)) return queryFacts(db, scope, owner, now());
          return db
            .prepare(
              `SELECT key, value FROM facts
               WHERE scope = ? AND owner = ? AND (expires_at = 0 OR expires_at > ?)
               ORDER BY key ASC`,
            )
            .all(scope, owner, now())
            .map((row) => ({ key: String(row.key), value: String(row.value) }));
        }, []),
      findPublicByMemberNames: (scope, excludeOwner, names, maxMembers) =>
        safe(() => {
          // 缺少 source 欄位的舊資料全部視為手動私密記憶，不存在可公開引用的頻道記憶。
          if (!isModernFacts(factColumns())) return [];
          return queryPublicFactsByMemberNames(db, scope, excludeOwner, names, maxMembers, now());
        }, []),
    },
    archiveStore: {
      searchWithContext: (channelId, queries, options) =>
        safe(() => searchArchiveWithContext(db, channelId, queries, options), []),
    },
    diaryStore: {
      listRecent: (channelId, limit) => safe(() => queryRecentDiaries(db, channelId, limit), []),
    },
    guildPersonaStore: {
      getPromptSection: (guildId) =>
        safe(() => formatGuildPersonaSection(queryGuildPersona(db, guildId)?.prompt), undefined),
    },

    listRecentMessages: (channelId, limit) =>
      safe(() => listRecentArchivedMessages(db, channelId, limit), []),

    listGuilds: () => {
      const guilds = new Map<string, DebugGuildSummary>();
      const ensure = (guildId: string): DebugGuildSummary => {
        let entry = guilds.get(guildId);
        if (!entry) {
          entry = { guildId, hasPersona: false, memberCount: 0, factCount: 0 };
          guilds.set(guildId, entry);
        }
        return entry;
      };
      const factRows = safe(
        () =>
          db
            .prepare(
              `SELECT scope, COUNT(DISTINCT owner) AS members, COUNT(*) AS cnt
               FROM facts
               WHERE scope LIKE 'guild:%' AND (expires_at = 0 OR expires_at > ?)
               GROUP BY scope`,
            )
            .all(now()) as Array<Record<string, unknown>>,
        [],
      );
      for (const row of factRows) {
        const entry = ensure(String(row.scope).slice(GUILD_SCOPE_PREFIX.length));
        entry.memberCount = Number(row.members);
        entry.factCount = Number(row.cnt);
      }
      const personaRows = safe(
        () => db.prepare("SELECT guild_id FROM guild_personas").all() as Array<Record<string, unknown>>,
        [],
      );
      for (const row of personaRows) ensure(String(row.guild_id)).hasPersona = true;
      return [...guilds.values()].sort((a, b) => a.guildId.localeCompare(b.guildId));
    },

    listGuildMembers: (guildId) => {
      const scope = `${GUILD_SCOPE_PREFIX}${guildId}`;
      const counts = safe(
        () =>
          db
            .prepare(
              `SELECT owner, COUNT(*) AS cnt FROM facts
               WHERE scope = ? AND (expires_at = 0 OR expires_at > ?)
               GROUP BY owner
               ORDER BY cnt DESC, owner ASC`,
            )
            .all(scope, now()) as Array<Record<string, unknown>>,
        [],
      );
      if (counts.length === 0) return [];
      // 兩次彙總查詢取得全部名稱，避免逐一成員查詢。
      const ownerNames = new Map<string, string>();
      const nameRows = safe(
        () =>
          db
            .prepare(
              `SELECT owner, owner_name FROM facts
               WHERE scope = ? AND owner_name != ''
               ORDER BY updated_at DESC`,
            )
            .all(scope) as Array<Record<string, unknown>>,
        [],
      );
      for (const row of nameRows) {
        const owner = String(row.owner);
        if (!ownerNames.has(owner)) ownerNames.set(owner, String(row.owner_name));
      }
      const speakerNames = new Map(latestSpeakers().map((author) => [author.id, author.name]));
      return counts.map((row) => {
        const id = String(row.owner);
        return {
          id,
          name: ownerNames.get(id) || speakerNames.get(id) || id,
          factCount: Number(row.cnt),
        };
      });
    },

    listAuthors: (channelId) => latestSpeakers(channelId),

    listChannels: () => {
      const channels = new Map<string, DebugChannelSummary>();
      const messageRows = safe(
        () =>
          db
            .prepare(
              `SELECT channel_id, COUNT(*) AS cnt, MAX(created_at) AS last_at
               FROM channel_messages GROUP BY channel_id`,
            )
            .all() as Array<Record<string, unknown>>,
        [],
      );
      for (const row of messageRows) {
        const channelId = String(row.channel_id);
        channels.set(channelId, {
          channelId,
          messageCount: Number(row.cnt),
          lastMessageAt: row.last_at === null || row.last_at === undefined ? null : Number(row.last_at),
          hasDiary: false,
        });
      }
      const diaryRows = safe(
        () =>
          db.prepare("SELECT DISTINCT channel_id FROM channel_diaries").all() as Array<
            Record<string, unknown>
          >,
        [],
      );
      for (const row of diaryRows) {
        const channelId = String(row.channel_id);
        const entry = channels.get(channelId);
        if (entry) entry.hasDiary = true;
        else channels.set(channelId, { channelId, messageCount: 0, lastMessageAt: null, hasDiary: true });
      }
      return [...channels.values()].sort(
        (a, b) => b.messageCount - a.messageCount || a.channelId.localeCompare(b.channelId),
      );
    },
  };
}
