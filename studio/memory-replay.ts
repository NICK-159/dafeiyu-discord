import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { REST, Routes } from "discord.js";
import { z } from "zod";
import { loadEnv, loadAppConfig, loadDiscordConfig, parseChannelIds, PROJECT_ROOT, resolveDatabasePath } from "../src/config.js";
import { ChatCompletionsClient, createAuxiliaryLlmConfig } from "../src/core/llm.js";
import { openProfileStore } from "./bot-memory.ts";
import { WorkingProfiles } from "./src/profile/working.ts";
import { replayArchive, replayProgressLog, styleProgressLog } from "./src/profile/replay.ts";
export { replayArchive };

const snowflake = z.string().regex(/^[1-9]\d{16,19}$/);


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

async function run() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply")) {
    throw new Error("參數錯誤");
  }
  loadEnv();
  const memoryChannels = parseChannelIds(process.env.MEMORY_CHANNELS ?? process.env.ALLOWED_CHANNELS);
  const path = resolveDatabasePath();
  if (!memoryChannels.size || path === ":memory:" || !existsSync(path)) {
    console.error("請先設定記憶頻道並確認有本機封存。");
    process.exitCode = 1;
    return;
  }
  const db = new DatabaseSync(path, { readOnly: !args.includes("--apply") });
  try {
    if (!args.includes("--apply")) {
      const botId = snowflake.safeParse(process.env.DISCORD_CLIENT_ID?.trim());
      if (!botId.success) {
        console.error("離線預覽需設定 DISCORD_CLIENT_ID，以排除機器人發言。");
        process.exitCode = 1;
        return;
      }
      console.log("離線預覽，未連線、未寫入。");
      await replayArchive(db, memoryChannels, botId.data, undefined, replayProgressLog());
      return;
    }
    const config = loadAppConfig();
    if (!config.memory.enabled || !config.mastraBot || !config.mastraWorkingMemory || !config.memory.autoExtract) {
      console.error("請先啟用 Mastra、Working Memory、記憶及自動擷取。");
      process.exitCode = 1;
      return;
    }
    db.exec("PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON");
    const api = new REST({ version: "10" }).setToken(loadDiscordConfig().token);
    const { guilds, botId } = await verifyChannels(memoryChannels, route => api.get(route));
    if (config.activity.clientId && config.activity.clientId !== botId) throw new Error("Bot 身分不符");
    const client = new ChatCompletionsClient({...createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort),temperature:0},
      (input, init) => fetch(input, { ...init, redirect: "error" }));
    const store = await openProfileStore(PROJECT_ROOT, db);
    try {
      const profiles = new WorkingProfiles(store, client, Date.now, "discord", config.memory.ttlDays);
      const stats = await replayArchive(db, memoryChannels, botId, { profiles, guilds, styleProgress:styleProgressLog },
        replayProgressLog());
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
