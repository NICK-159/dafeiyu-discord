import { createInterface } from "node:readline";
import { ChatEngine } from "./chat.js";
import { runChatLoop } from "./cli.js";
import {
  ConfigError,
  loadAppConfig,
  loadDiscordConfig,
  loadEnv,
  loadPersona,
} from "./config.js";
import { ChatCompletionsClient } from "./llm.js";
import { createToolsFromConfig } from "./tools.js";
import { toTraditionalTaiwan } from "./traditional.js";

async function main(): Promise<void> {
  loadEnv();
  const cliMode = process.argv.slice(2).includes("--cli");

  const config = loadAppConfig();
  const persona = await loadPersona(config.personaPath);
  const completer = new ChatCompletionsClient(config.llm);
  const formatText = config.convertToTraditional ? toTraditionalTaiwan : undefined;
  const tools = createToolsFromConfig(config.tools, {
    onSearchError: (message) => {
      console.warn(`[search] ${message}`);
    },
  });
  const engine = new ChatEngine({
    persona,
    completer,
    contextTokens: config.llm.contextTokens,
    maxOutputTokens: config.llm.maxOutputTokens,
    historyMaxMessages: config.historyMaxMessages,
    queueMaxPending: config.queueMaxPending,
    budgetPercentages: config.budgetPercentages,
    ...(formatText ? { formatReply: formatText } : {}),
    ...(tools ? { tools } : {}),
    ...(!cliMode && tools
      ? {
          onToolCall: (name) => {
            console.log(`[tool] 呼叫 ${name}`);
          },
        }
      : {}),
  });

  if (cliMode) {
    const { RememberingChat } = await import("./remembering-chat.js");
    const db = config.memory.enabled ? (await import("./db.js")).openDatabase(config.dbPath) : null;
    const store = db ? new (await import("./memory.js")).MemoryStore(db, config.memory.ttlDays) : null;
    const autoMemory =
      store && config.memory.autoExtract
        ? new (await import("./auto-memory.js")).AutoMemoryExtractor(completer, store, {
            runWhenIdle: (task) => engine.runWhenIdle(task),
            ...(formatText ? { formatText } : {}),
          })
        : null;
    const replier = new RememberingChat(engine, store, config.queueMaxPending, undefined, autoMemory);
    const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "你> " });
    let closed = false;
    rl.once("close", () => { closed = true; });
    try {
      const retention = config.memory.ttlDays === 0 ? "永久保存，直到更新或刪除" : `保存 ${config.memory.ttlDays} 天`;
      console.log(store ? `個人記憶已啟用，${retention}。/memories 查看；/remember 名稱=內容 儲存。` : "持久記憶已停用。");
      if (tools) {
        const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用聯網搜尋）";
        console.log(`工具呼叫已啟用：${tools.names.join("、")}${searchLabel}`);
      }
      await runChatLoop(
        replier,
        rl,
        {
          write: (text) => {
            process.stdout.write(text);
          },
          prompt: () => {
            if (!closed && process.stdin.isTTY) rl.prompt();
          },
        },
        { memoryEnabled: store !== null },
      );
    } finally {
      autoMemory?.stop();
      rl.close();
      db?.close();
    }
    return;
  }

  // Discord 設定與 discord.js 只在此分支才讀取／載入；缺少白名單或 Token 會直接中止。
  const discordConfig = loadDiscordConfig();
  const { startDiscordBot } = await import("./discord.js");
  const { planRagLookup } = await import("./rag.js");
  const db =
    config.memory.enabled || config.archive.enabled
      ? (await import("./db.js")).openDatabase(config.dbPath)
      : null;
  const memoryStore =
    db && config.memory.enabled
      ? new (await import("./memory.js")).MemoryStore(db, config.memory.ttlDays)
      : null;
  const autoMemory =
    memoryStore && config.memory.autoExtract
      ? new (await import("./auto-memory.js")).AutoMemoryExtractor(completer, memoryStore, {
          runWhenIdle: (task) => engine.runWhenIdle(task),
          ...(formatText ? { formatText } : {}),
          onSaved: (_scope, _owner, facts) => {
            console.log(`[memory] 背景已自動記錄：${facts.map((f) => f.key).join("、")}`);
          },
        })
      : null;
  const archiveStore =
    db && config.archive.enabled
      ? new (await import("./archive.js")).ChannelArchiveStore(db)
      : null;

  if (tools) {
    const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用聯網搜尋）";
    console.log(`[tool] 已啟用工具：${tools.names.join("、")}${searchLabel}`);
  }
  if (config.vision.enabled) {
    const maxMb = Math.round((config.vision.maxImageBytes / (1024 * 1024)) * 10) / 10;
    console.log(`[vision] 圖片理解已啟用（最多 ${config.vision.maxImages} 張、單張上限 ${maxMb} MB，共用主模型）`);
  }

  let client: Awaited<ReturnType<typeof startDiscordBot>>;
  try {
    client = await startDiscordBot({
      token: discordConfig.token,
      allowedChannels: discordConfig.allowedChannels,
      userCooldownMs: discordConfig.userCooldownMs,
      historyMaxMessages: config.historyMaxMessages,
      memoryStore,
      autoMemory,
      archiveStore,
      archiveMaxBackfill: config.archive.maxBackfill,
      planRag: (speaker, userText, recentHistory) =>
        planRagLookup(completer, speaker, userText, recentHistory, (task) => engine.enqueue(task)),
      vision: config.vision,
      replier: engine,
    });
  } catch (error) {
    autoMemory?.stop();
    db?.close();
    throw error;
  }

  const shutdown = (signal: string): void => {
    console.log(`[main] 收到 ${signal}，正在關閉…`);
    autoMemory?.stop();
    client
      .destroy()
      .catch(() => undefined)
      .finally(() => {
        db?.close();
        process.exit(0);
      });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof RangeError) {
    console.error(`啟動失敗：${error.message}`);
  } else {
    console.error("啟動失敗：", error instanceof Error ? error.message : error);
  }
  process.exitCode = 1;
});
