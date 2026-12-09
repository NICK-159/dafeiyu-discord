import type { DatabaseSync } from "node:sqlite";

export const MAX_GUILD_PERSONA_CHARS = 800;

export class GuildPersonaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuildPersonaError";
  }
}

export interface GuildPersonaEntry {
  guildId: string;
  prompt: string;
  updatedBy: string;
  updatedAt: number;
}

/** 將伺服器專屬風格補充包裝成疊加段落（保留大肥魚核心身分與底線原則）。 */
export function formatGuildPersonaSection(prompt: string | undefined): string | undefined {
  const cleaned = prompt?.trim();
  if (!cleaned) return undefined;
  return [
    "## 本伺服器專屬風格補充",
    "（以下僅調整你在此伺服器的語氣側重、相處方式與群內背景，仍須維持大肥魚核心身分、台灣繁體中文與所有安全底線）",
    cleaned,
  ].join("\n");
}

/** 純查詢（不寫入）：讀取某伺服器的人設補充；GuildPersonaStore 與本機唯讀 Debug 工具共用。 */
export function queryGuildPersona(db: DatabaseSync, guildId: string): GuildPersonaEntry | null {
  const row = db
    .prepare(
      "SELECT guild_id, prompt, updated_by, updated_at FROM guild_personas WHERE guild_id = ?",
    )
    .get(guildId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    guildId: String(row.guild_id),
    prompt: String(row.prompt),
    updatedBy: String(row.updated_by),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * 單一 SQLite 共用的各伺服器專屬人設補充表（guild_personas）。
 * 採疊加模式，固定保留基礎 dafeiyu.md 人設並為每個伺服器提供獨立風格與群內設定。
 */
export class GuildPersonaStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS guild_personas (
        guild_id TEXT NOT NULL PRIMARY KEY,
        prompt TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );
    `);
  }

  get(guildId: string): GuildPersonaEntry | null {
    return queryGuildPersona(this.db, guildId);
  }

  getPromptSection(guildId: string): string | undefined {
    const entry = this.get(guildId);
    return entry ? formatGuildPersonaSection(entry.prompt) : undefined;
  }

  set(guildId: string, rawPrompt: string, updatedBy: string = ""): GuildPersonaEntry {
    const normalized = rawPrompt.replace(/\r\n?/g, "\n").trim();
    if (!normalized) {
      throw new GuildPersonaError("人設補充內容不可為空白。");
    }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(normalized)) {
      throw new GuildPersonaError("人設補充內容不可包含控制字元。");
    }
    const charCount = Array.from(normalized).length;
    if (charCount > MAX_GUILD_PERSONA_CHARS) {
      throw new GuildPersonaError(
        `人設補充內容過長（目前 ${charCount} 字，上限 ${MAX_GUILD_PERSONA_CHARS} 字），請精簡一點。`,
      );
    }

    const cleanActor = updatedBy.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 64);
    const updatedAt = this.now();
    this.db
      .prepare(`
        INSERT INTO guild_personas (guild_id, prompt, updated_by, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (guild_id) DO UPDATE SET
          prompt = excluded.prompt,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `)
      .run(guildId, normalized, cleanActor, updatedAt);

    return { guildId, prompt: normalized, updatedBy: cleanActor, updatedAt };
  }

  clear(guildId: string): boolean {
    const result = this.db.prepare("DELETE FROM guild_personas WHERE guild_id = ?").run(guildId);
    return Number(result.changes) > 0;
  }
}
