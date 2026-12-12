import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { REST, Routes } from "discord.js";
import { z } from "zod";
import { loadEnv, loadAppConfig, loadDiscordConfig, parseChannelIds, PROJECT_ROOT, resolveDatabasePath } from "../src/config.js";
import { ChatCompletionsClient, createAuxiliaryLlmConfig } from "../src/core/llm.js";
import { openProfileStore, owner } from "./bot-memory.ts";
import { WorkingProfiles } from "./src/profile/working.ts";
import { skip } from "./src/profile/extract.ts";

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);
type Verified = { profiles: WorkingProfiles; guilds: ReadonlyMap<string, string> };

// 封存表沒有 guild_id。只有明確套用時才透過正式 Bot 的唯讀 API 查證身分與頻道。
export async function verifyChannels(channels: ReadonlySet<string>, get: (route: `/${string}`) => Promise<unknown>) {
  const self = z.object({ id: snowflake, bot: z.literal(true) }).parse(await get(Routes.user()));
  const guilds = new Map<string, string>();
  for (const id of channels) {
    const channel = z.object({ id: z.literal(id), guild_id: snowflake })
      .parse(await get(Routes.channel(snowflake.parse(id))));
    guilds.set(id, channel.guild_id);
  }
  return { botId: self.id, guilds };
}

export async function replayArchive(
  db: DatabaseSync, channels: ReadonlySet<string>, botId: string, verified?: Verified,
  onProgress?: (count: number) => void,
) {
  snowflake.parse(botId);
  if (!channels.size) throw new Error("缺少記憶頻道");
  for (const id of channels) {
    snowflake.parse(id);
    if (verified) snowflake.parse(verified.guilds.get(id));
  }
  const stats = { candidates: 0, processed: 0, stale: 0, saved: 0 };
  // 舊訊息回填的 seq 可能反序。Discord ID 以長度、數字字串排序，跨頻道依發言先後處理。
  // 分頁讀完即釋放 SQLite 讀取鎖，等待推論時不占用長交易。
  const ids = [...channels];
  const page = db.prepare(`
    SELECT channel_id, message_id, created_at, author_id, content FROM channel_messages
    WHERE channel_id IN (${ids.map(() => "?").join(",")}) AND author_id <> ?
      AND length(message_id) BETWEEN 17 AND 20 AND message_id NOT GLOB '*[^0-9]*'
      AND (length(message_id), message_id) > (?, ?)
    ORDER BY length(message_id), message_id LIMIT 500`);
  let after = "";
  const now = Date.now();
  while (true) {
    const rows = page.all(...ids, botId, after.length, after);
    if (!rows.length) break;
    for (const row of rows) {
      after = String(row.message_id);
      const at = Number(row.created_at);
      if (!snowflake.safeParse(after).success || !snowflake.safeParse(row.author_id).success ||
          !Number.isSafeInteger(at) || at <= 0 || at > now || typeof row.content !== "string") continue;
      const text = row.content.trim();
      // 不重播短答、管理指令或其他人的轉述。只送出單則可獨立判斷的自述。
      if (!/^(?:我(?!們)|(?:以後|請|可以)?叫我|(?:請)?用.{1,12}回[覆答]我)/u.test(text) || skip(text)) continue;
      stats.candidates++;
      if (!verified) continue;
      const channel = String(row.channel_id);
      const account = owner({ guildId: verified.guilds.get(channel)!, userId: String(row.author_id) });
      const result = await verified.profiles.turn(account, {
        id: after, at, text, channel, auto: true, replay: true,
      });
      if (result.status === "stale") stats.stale++;
      else stats.processed++;
      if (result.status === "saved") stats.saved++;
      if (stats.candidates % 100 === 0) onProgress?.(stats.candidates);
    }
  }
  return stats;
}

async function run() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply")) {
    throw new Error("參數錯誤");
  }
  loadEnv();
  const memoryChannels = parseChannelIds(process.env.MEMORY_CHANNELS ?? process.env.ALLOWED_CHANNELS);
  const path = resolveDatabasePath();
  if (!memoryChannels.size || path === ":memory:") {
    console.error("請先設定記憶頻道並確認有本機封存。");
    process.exitCode = 1;
    return;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (!args.includes("--apply")) {
      const botId = snowflake.safeParse(process.env.DISCORD_CLIENT_ID?.trim());
      if (!botId.success) {
        console.error("離線預覽需設定 DISCORD_CLIENT_ID，以排除機器人發言。");
        process.exitCode = 1;
        return;
      }
      const stats = await replayArchive(db, memoryChannels, botId.data);
      console.log(`離線預覽｜自述候選 ${stats.candidates} 則（含已處理訊息）。未連線、未寫入。`);
      return;
    }
    const config = loadAppConfig();
    if (!config.memory.enabled || !config.mastraBot || !config.mastraWorkingMemory || !config.memory.autoExtract) {
      console.error("請先啟用 Mastra、Working Memory、記憶及自動擷取。");
      process.exitCode = 1;
      return;
    }
    const api = new REST({ version: "10" }).setToken(loadDiscordConfig().token);
    const { guilds, botId } = await verifyChannels(memoryChannels, route => api.get(route));
    if (config.activity.clientId && config.activity.clientId !== botId) throw new Error("Bot 身分不符");
    const client = new ChatCompletionsClient(createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort),
      (input, init) => fetch(input, { ...init, redirect: "error" }));
    const store = await openProfileStore(PROJECT_ROOT);
    try {
      const profiles = new WorkingProfiles(store, client, Date.now, "discord", config.memory.ttlDays);
      const stats = await replayArchive(db, memoryChannels, botId, { profiles, guilds },
        count => console.log(`已檢查 ${count} 則候選訊息`));
      console.log(`新處理 ${stats.processed} 則｜略過舊訊息 ${stats.stale} 則｜更新檔案 ${stats.saved} 次`);
    } finally { await store.close(); }
  } finally { db.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch(() => {
    console.error("重播未完成。請檢查參數、頻道權限、資料庫及模型連線。修復後可重新執行以接續進度。");
    process.exitCode = 1;
  });
}
