import { createInterface } from "node:readline";
import { ConfigError, loadAppConfig, loadEnv, loadPersona } from "./config.js";
import {
  ChatCompletionsClient,
  createAuxiliaryLlmConfig,
  formatLlmUsageLog,
  type LlmUsageInfo,
} from "./core/llm.js";
import { toTraditionalTaiwan } from "./core/traditional.js";
import { DebugChatSession, runDebugChatLoop } from "./debug/debug-session.js";
import { DebugDbError, createReadOnlySources, openReadOnlyDatabase } from "./debug/readonly-sources.js";
import { createToolsFromConfig } from "./tools/tools.js";

/**
 * `npm run debug:chat`：模擬其他伺服器成員或陌生人的本機唯讀 Debug 模式。
 * 不讀取 Discord 設定（不需要 DISCORD_TOKEN）、不載入 discord.js、不連線 Discord，資料庫一律唯讀開啟。
 */

const USAGE = [
  "用法：npm run debug:chat -- [選項]",
  "  --no-tools      本次停用工具呼叫（預設跟隨 .env 的工具與聯網搜尋設定）",
  "  --bot-id <ID>   大肥魚的 Discord 使用者 ID，用來在歸檔歷史中分辨大肥魚自己的發言",
  "                  （預設取 DISCORD_CLIENT_ID）",
  "  --help          顯示本說明",
].join("\n");

interface DebugCliArgs {
  noTools: boolean;
  botId: string | undefined;
  help: boolean;
}

function parseArgs(argv: readonly string[]): DebugCliArgs {
  const args: DebugCliArgs = { noTools: false, botId: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-tools") {
      args.noTools = true;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--bot-id") {
      const value = argv[i + 1]?.trim();
      if (!value || value.startsWith("--")) throw new ConfigError("--bot-id 需要接一個 ID");
      args.botId = value;
      i += 1;
    } else if (arg.startsWith("--bot-id=")) {
      const value = arg.slice("--bot-id=".length).trim();
      if (!value) throw new ConfigError("--bot-id 需要接一個 ID");
      args.botId = value;
    } else {
      throw new ConfigError(`不認得的參數：${arg}\n${USAGE}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  loadEnv();
  // 只讀取應用程式設定；刻意不呼叫 loadDiscordConfig()（它強制要求 DISCORD_TOKEN）。
  const config = loadAppConfig();
  const persona = await loadPersona(config.personaPath);
  const botId = args.botId ?? (process.env.DISCORD_CLIENT_ID?.trim() || undefined);
  const tools = args.noTools ? null : createToolsFromConfig(config.tools, {
    onSearchError: (message) => {
      console.warn(`[search] ${message}`);
    },
  });

  // 每次請求印出一行 token 用量與快取沿用量（不含 prompt 內容），用來觀察逐字稿追加是否讓端點重用快取。
  const usageLogger = (label: string) => ({
    onUsage: (usage: LlmUsageInfo) => {
      console.log(formatLlmUsageLog(label, usage));
    },
  });

  const db = openReadOnlyDatabase(config.dbPath);
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "你> " });
  let closed = false;
  rl.once("close", () => {
    closed = true;
  });
  try {
    const session = new DebugChatSession({
      persona,
      completer: new ChatCompletionsClient(config.llm, undefined, usageLogger("主對話")),
      auxCompleter: new ChatCompletionsClient(
        createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort),
        undefined,
        usageLogger("輔助"),
      ),
      sources: createReadOnlySources(db),
      contextTokens: config.llm.contextTokens,
      maxOutputTokens: config.llm.maxOutputTokens,
      historyMaxMessages: config.historyMaxMessages,
      queueMaxPending: config.queueMaxPending,
      budgetPercentages: config.budgetPercentages,
      promptCacheLayout: config.promptCacheLayout,
      memoryEnabled: config.memory.enabled,
      archiveEnabled: config.archive.enabled,
      liveness: config.liveness,
      ...(config.convertToTraditional ? { formatText: toTraditionalTaiwan } : {}),
      tools,
      ...(botId ? { botId } : {}),
    });

    console.log("資料庫已以唯讀模式開啟；本工具不會寫入頻道歷史、個人記憶或小日記。");
    if (!config.memory.enabled) console.log("（MEMORY_ENABLED=false：不帶入個人記憶與成員公開記憶）");
    if (!config.archive.enabled) console.log("（ARCHIVE_ENABLED=false：不做頻道歷史檢索）");
    if (tools) {
      const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用聯網搜尋）";
      console.log(`工具呼叫已啟用：${tools.names.join("、")}${searchLabel}`);
    } else {
      console.log(args.noTools ? "工具呼叫已由 --no-tools 停用。" : "工具呼叫未啟用（TOOLS_ENABLED=false）。");
    }
    if (!botId) {
      console.warn(
        "[警告] 未提供 --bot-id 也沒有設定 DISCORD_CLIENT_ID：歸檔歷史中大肥魚自己的發言會被當成一般成員訊息。",
      );
    }

    await runDebugChatLoop(session, rl, {
      write: (text) => {
        process.stdout.write(text);
      },
      prompt: () => {
        if (!closed && process.stdin.isTTY) rl.prompt();
      },
    });
  } finally {
    rl.close();
    db.close();
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof DebugDbError || error instanceof RangeError) {
    console.error(`啟動失敗：${error.message}`);
  } else {
    console.error("啟動失敗：", error instanceof Error ? error.message : error);
  }
  process.exitCode = 1;
});
