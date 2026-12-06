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
import { toTraditionalTaiwan } from "./traditional.js";

async function main(): Promise<void> {
  loadEnv();
  const cliMode = process.argv.slice(2).includes("--cli");

  const config = loadAppConfig();
  const persona = await loadPersona(config.personaPath);
  const engine = new ChatEngine({
    persona,
    completer: new ChatCompletionsClient(config.llm),
    contextTokens: config.llm.contextTokens,
    maxOutputTokens: config.llm.maxOutputTokens,
    historyMaxMessages: config.historyMaxMessages,
    queueMaxPending: config.queueMaxPending,
    ...(config.convertToTraditional ? { formatReply: toTraditionalTaiwan } : {}),
  });

  if (cliMode) {
    const { RememberingChat } = await import("./remembering-chat.js");
    const store = config.memory.enabled
      ? new (await import("./memory.js")).MemoryStore(config.memory.path, config.memory.ttlDays)
      : null;
    const replier = new RememberingChat(engine, store, config.queueMaxPending);
    const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "你> " });
    let closed = false;
    rl.once("close", () => { closed = true; });
    try {
      const retention = config.memory.ttlDays === 0 ? "永久保存，直到更新或刪除" : `保存 ${config.memory.ttlDays} 天`;
      console.log(store ? `明確記憶已啟用，${retention}。/memories 查看；/remember 名稱=內容 儲存。` : "持久記憶已停用。");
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
      rl.close();
      store?.close();
    }
    return;
  }

  // Discord 設定與 discord.js 只在此分支才讀取／載入；缺少白名單或 Token 會直接中止。
  const discordConfig = loadDiscordConfig();
  const { startDiscordBot } = await import("./discord.js");
  const client = await startDiscordBot({
    token: discordConfig.token,
    allowedChannels: discordConfig.allowedChannels,
    replier: engine,
  });

  const shutdown = (signal: string): void => {
    console.log(`[main] 收到 ${signal}，正在關閉…`);
    client
      .destroy()
      .catch(() => undefined)
      .finally(() => process.exit(0));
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
