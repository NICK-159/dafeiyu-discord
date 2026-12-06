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

  // Discord 分支若啟用 VTube Studio，先準備轉接層（驗證設定後才啟動連線）。
  // 表情與動作改以動態 system prompt 注入＋內聯 [live2d:名稱] 標籤零延遲觸發，不增加額外工具呼叫往返。
  let vts: import("./vts.js").VtsAdapter | null = null;
  let parseLive2dTags: typeof import("./vts.js").parseAndStripLive2dTags | null = null;
  if (!cliMode && config.vts.enabled) {
    const vtsMod = await import("./vts.js");
    vts = new vtsMod.VtsAdapter({ config: config.vts });
    parseLive2dTags = vtsMod.parseAndStripLive2dTags;
  }

  const engine = new ChatEngine({
    persona,
    completer,
    contextTokens: config.llm.contextTokens,
    maxOutputTokens: config.llm.maxOutputTokens,
    historyMaxMessages: config.historyMaxMessages,
    queueMaxPending: config.queueMaxPending,
    budgetPercentages: config.budgetPercentages,
    ...(vts
      ? {
          getSystemPromptAddon: () => vts.getPromptCapabilitySection(),
          transformReply: (raw: string) => {
            if (!parseLive2dTags) return raw;
            const parsed = parseLive2dTags(raw);
            if (parsed.directives.length > 0) {
              void vts.applyDirectives(parsed.directives);
            }
            return parsed.text;
          },
        }
      : {}),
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

  let overlay: import("./overlay.js").OverlayServer | null = null;
  if (config.overlay.enabled) {
    const { OverlayServer } = await import("./overlay.js");
    overlay = new OverlayServer({
      host: config.overlay.host,
      port: config.overlay.port,
      fadeMs: config.overlay.fadeMs,
    });
    try {
      await overlay.start();
    } catch (error) {
      console.warn(
        `[overlay] 無法啟動 OBS 字幕頁（${config.overlay.host}:${config.overlay.port}）：`,
        error instanceof Error ? error.message : error,
      );
      overlay = null;
    }
  }
  const onOverlayEvent =
    overlay || vts
      ? (event: import("./overlay.js").OverlayUpdate) => {
          overlay?.update(event);
          vts?.setActivityState(event.state);
        }
      : undefined;

  const voice = config.voice.enabled
    ? new (await import("./voice.js")).DiscordVoiceManager({
        silenceMs: config.voice.silenceMs,
        maxSegmentSec: config.voice.maxSegmentSec,
      })
    : null;

  let voiceChat: import("./voice-chat.js").VoiceChatPipeline | null = null;
  if (voice) {
    const [{ createAsrProvider }, { createTtsProvider }, { VoiceChatPipeline }] = await Promise.all([
      import("./asr.js"),
      import("./tts.js"),
      import("./voice-chat.js"),
    ]);
    const asr = createAsrProvider(config.voice.asr, formatText);
    const tts = createTtsProvider(config.voice.tts);
    if (asr || tts) {
      voiceChat = new VoiceChatPipeline({
        voice,
        replier: engine,
        asr,
        tts,
        wakeWords: config.voice.wakeWords,
        ...(onOverlayEvent ? { onOverlayEvent } : {}),
      });
      voice.setHooks({
        onSpeechSegment: (segment) => voiceChat!.handleSpeechSegment(segment),
        onStopRequested: (guildId) => voiceChat!.cancelGuild(guildId),
      });
    }
  }

  if (voice && vts) {
    voice.setHooks({
      onPlaybackAudioStart: (_guildId, pcm) => vts.startLipSyncForPcm(pcm),
      onPlaybackAudioEnd: () => vts.stopLipSync(),
    });
  }
  if (vts) {
    vts.start();
    const exprNames = Object.keys(config.vts.expressions);
    const resetLabel =
      config.vts.expressionAutoResetMs > 0
        ? `${Math.round(config.vts.expressionAutoResetMs / 1000)} 秒自動恢復`
        : "不自動恢復";
    const modeLabel =
      exprNames.length > 0 ? `白名單表情：${exprNames.join("、")}` : "自動同步模型表情與動作";
    console.log(
      `[vts] Live2D 已啟用（${config.vts.wsUrl}｜待機動作：${config.vts.idleMotion ? "開" : "關"}｜${modeLabel}｜${resetLabel}）`,
    );
  }

  if (tools) {
    const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用聯網搜尋）";
    console.log(`[tool] 已啟用工具：${tools.names.join("、")}${searchLabel}`);
  }
  if (config.vision.enabled) {
    const maxMb = Math.round((config.vision.maxImageBytes / (1024 * 1024)) * 10) / 10;
    console.log(`[vision] 圖片理解已啟用（最多 ${config.vision.maxImages} 張、單張上限 ${maxMb} MB，共用主模型）`);
  }
  if (voice) {
    const modeLabel =
      config.voice.wakeWords.length > 0
        ? `喚醒詞：${config.voice.wakeWords.join("／")}`
        : "直聊模式";
    console.log(
      `[voice] 語音已啟用（DAVE 加密｜ASR：${config.voice.asr.provider}｜TTS：${config.voice.tts.provider}（${config.voice.tts.voice}）｜${modeLabel}｜不保存原始錄音）`,
    );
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
      voice,
      voiceChat,
      vts,
      ...(onOverlayEvent ? { onOverlayEvent } : {}),
      replier: engine,
    });
  } catch (error) {
    void overlay?.close();
    vts?.close();
    voice?.destroyAll();
    autoMemory?.stop();
    db?.close();
    throw error;
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[main] 收到 ${signal}，正在關閉…`);
    void overlay?.close();
    voice?.destroyAll();
    autoMemory?.stop();
    const vtsCleanup = vts ? vts.shutdown().catch(() => vts.close()) : Promise.resolve();
    Promise.allSettled([vtsCleanup, client.destroy()])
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
