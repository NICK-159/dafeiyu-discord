import path from "node:path";
import { selectActions, actionPrompt, loadActions, type ActionLibrary } from "./live2d/actions.js";
import { startStudio } from "./studio-start.js";
import { loadSongRenderer } from "./voice/song-renderer.js";
import { openWorkingMemory, type WorkingMemory } from "./memory/working.js";
import { createInterface } from "node:readline";
import { ChatEngine, type PromptLayoutInfo, type ReplyHookOptions, type TurnContextSection } from "./core/chat.js";
import { runChatLoop } from "./cli.js";
import {
  ConfigError,
  PROJECT_ROOT,
  loadAppConfig,
  loadDiscordConfig,
  loadEnv,
  loadPersona,
} from "./config.js";
import { ChatCompletionsClient, createAuxiliaryLlmConfig, formatLlmUsageLog } from "./core/llm.js";
import { createKeepAliveFetch, type KeepAliveFetch } from "./core/keepAliveFetch.js";
import { GuildPersonaStore } from "./discord/guild-persona.js";
import { speechVocabulary } from "./discord/asr-vocabulary.js";
import { getChannelActivityContext } from "./discord/activity.js";
import {
  ChannelDiaryStore,
  ChannelDiaryWriter,
  LivenessTracker,
  RecentGuildTextBridge,
  inferMoodFromLive2dDirectives,
  parseAndStripLivenessTags,
} from "./discord/liveness.js";
import { ensureLocalReader } from "./threads-start.js";
import { describeFrames } from "./tools/threads-vision.js";
import { createToolsFromConfig } from "./tools/tools.js";
import { toTraditionalTaiwan } from "./core/traditional.js";
import { installConsoleTimestamps } from "./core/log-timestamp.js";

/** LLM 專用連線池；放在模組層，讓啟動失敗的收尾也能關閉。 */
let workingMemory: WorkingMemory | undefined;
let botRuntime: import("./core/turn-runner.js").BotRuntime | undefined;
let llmPool: KeepAliveFetch | undefined;

async function main(): Promise<void> {
  loadEnv();
  const cliMode = process.argv.slice(2).includes("--cli");
  // bot 模式的 log 每行開頭加上本地時間；終端機互動模式的輸出是對話畫面，不加。
  if (!cliMode) installConsoleTimestamps();

  const config = loadAppConfig();
  const persona = await loadPersona(config.personaPath);
  await ensureLocalReader(PROJECT_ROOT, config.tools.reader);
  // 主對話與背景輔助任務共用同一個 LLM 連線池，閒置連線保持 LLM_KEEPALIVE_MS。
  const pool = createKeepAliveFetch(config.llm.keepAliveMs);
  llmPool = pool;
  // 非終端機模式下，每次請求輸出一行 token 用量與快取命中紀錄（不含 prompt 內容），用來觀察端點的前綴快取。
  const usageLogger = (label: string) =>
    cliMode
      ? {}
      : {
          onUsage: (usage: Parameters<typeof formatLlmUsageLog>[1]) => {
            console.log(formatLlmUsageLog(label, usage));
          },
        };
  const completer = new ChatCompletionsClient(config.llm, pool.fetchImpl, usageLogger("主對話"));
  const auxCompleter = new ChatCompletionsClient(
    createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort),
    pool.fetchImpl,
    usageLogger("輔助"),
  );
  const formatText = config.convertToTraditional ? toTraditionalTaiwan : undefined;
  const tools = createToolsFromConfig(config.tools, {
    describeVideo: config.vision.enabled ? describeFrames(config.llm) : undefined,
    onSearchError: (message) => {
      console.warn(`[search] ${message}`);
    },
  });

  const livenessTracker = new LivenessTracker({
    followupCooldownMs: config.liveness.followupCooldownMs,
    nameTriggerCooldownMs: config.liveness.nameTriggerCooldownMs,
  });

  // Discord 分支若啟用 VTube Studio 或 Discord Activity，先準備轉接層與表情目錄。
  // 表情與動作改以動態 system prompt 注入＋內聯 [live2d:名稱] 標籤零延遲觸發，不增加額外工具呼叫往返。
  let vts: import("./live2d/vts.js").VtsAdapter | null = null;
  let parseLive2dTags: typeof import("./live2d/vts.js").parseAndStripLive2dTags | null = null;
  let activityModelCatalog: import("./activity/model-catalog.js").ActivityModelCatalog | null = null;
  let actions: ActionLibrary | undefined;
  let activityHub: import("./activity/stage-hub.js").ActivityStageHub | null = null;
  const voiceChannelToGuild = new Map<string, string>();

  if (!cliMode && (config.vts.enabled || config.activity.enabled)) {
    actions = loadActions(path.join(PROJECT_ROOT, "data/live2d-behaviors.json"),
      Object.keys(config.vts.expressions), config.vts.excludeActions);
    const vtsMod = await import("./live2d/vts.js");
    parseLive2dTags = vtsMod.parseAndStripLive2dTags;
    if (config.vts.enabled) {
      vts = new vtsMod.VtsAdapter({ config: config.vts });
    }
    if (config.activity.enabled) {
      const [{ loadActivityModelCatalog }, { ActivityStageHub }] = await Promise.all([
        import("./activity/model-catalog.js"),
        import("./activity/stage-hub.js"),
      ]);
      if (config.activity.modelDir) {
        activityModelCatalog = loadActivityModelCatalog(
          config.activity.modelDir,
          config.vts.excludeActions,
          path.join(PROJECT_ROOT, "data/live2d-cache"),
        );
        if (!activityModelCatalog) {
          console.warn(
            "[activity] 模型入口不唯一、缺少資源或設定無效，請用 live2d:inspect 檢查，將改以動態語音舞台模式呈現。",
          );
        }
      }
      activityHub = new ActivityStageHub({
        actions,
        modelCatalog: activityModelCatalog,
        lipSyncGain: config.vts.lipSyncGain,
        expressionAutoResetMs: config.vts.expressionAutoResetMs,
      });
    }
  }

  if (!cliMode && config.mastraBot) {
    const { loadBotRuntime } = await import("./core/turn-runner.js");
    try {
      botRuntime = await loadBotRuntime(PROJECT_ROOT, config.mastraTraceContent);
      console.log("[mastra] Discord 已接入 Workflow 與 Agent，Studio 追蹤" + (config.mastraTraceContent ? "會在本機保存遮罩後的問答、模型上下文與工具內容" : "只保留步驟與用量"));
    } catch {
      console.warn("[mastra] 初始化失敗，沿用原對話流程。請檢查 studio 相依套件和本機資料目錄");
    }
  }
  let trends: ReturnType<typeof import("./threads-trends.js").startTrends>;
  const expressionState = (channelId: string) => {
    if (channelId.startsWith("voice:") && activityHub && activityModelCatalog) {
      const guild = voiceChannelToGuild.get(channelId.slice("voice:".length));
      return guild ? activityHub.expressionState(guild) : undefined;
    }
    return vts?.getPromptStateSection(actions);
  };
  const engine = new ChatEngine({
    getThreadsContext: (budget, channelId, allowHints) => {
      if (!trends) return;
      const channel = client.channels.cache.get(channelId.replace(/^voice:/, ""));
      return trends.prompt(budget, channel && !channel.isDMBased() ? channel.guildId : undefined,
        !allowHints || channelId.startsWith("voice:") ? undefined : channelId);
    },
    turns: botRuntime,
    persona,
    completer,
    contextTokens: config.llm.contextTokens,
    maxOutputTokens: config.llm.maxOutputTokens,
    historyMaxMessages: config.historyMaxMessages,
    queueMaxPending: config.queueMaxPending,
    budgetPercentages: config.budgetPercentages,
    promptCacheLayout: config.promptCacheLayout,
    // 整批重建 prompt 時輸出一行原因（不含 prompt 內容），搭配 [llm] 用量紀錄觀察快取命中；終端機模式不輸出。
    ...(cliMode
      ? {}
      : {
          onPromptLayout: (info: PromptLayoutInfo) => {
            if (info.mode === "rebuild") {
              const streak =
                info.consecutiveBudgetRebuilds !== undefined && info.consecutiveBudgetRebuilds >= 3
                  ? `（已連續 ${info.consecutiveBudgetRebuilds} 輪）`
                  : "";
              console.log(
                `[llm] 整批重建 prompt｜頻道 ${info.channelId}｜原因：${info.reason ?? "未知"}${streak}`,
              );
            }
          },
        }),
    // system prompt 補充段：快取友善配置下只放跨輪不變的文字（Live2D 能力說明、心情標籤規則）；
    // 每輪變動的部分（Live2D 目前表情、時間感與心情狀態）改由 getTurnContextAddon 放進「本輪脈絡」。
    getSystemPromptAddon: (channelId: string, opts?: ReplyHookOptions) => {
      const cacheLayout = config.promptCacheLayout;
      const parts: string[] = [];
      if (!opts?.skipLive2d) {
        if (actions && (vts?.getStatus().authenticated || (channelId.startsWith("voice:") && activityModelCatalog))) {
          parts.push(actionPrompt(actions));
          const state = !cacheLayout && expressionState(channelId);
          if (state) parts.push(state);
        }
      }
      // 終端機或語音模式也帶入簡潔時間感與心情狀態（Discord 文字由 discord.ts 帶入完整互動段）
      if (cliMode || channelId.startsWith("voice:")) {
        const livenessOpts = {
          allowReact: false,
          allowFollowup: false,
          allowMood: config.liveness.moodEnabled,
        };
        const section = cacheLayout
          ? livenessTracker.buildStaticPromptSection(livenessOpts)
          : livenessTracker.buildPromptSection(channelId, { ...livenessOpts, moodOwner: opts?.moodOwner });
        if (section) parts.push(section);
      }
      return parts.length > 0 ? parts.join("\n\n") : undefined;
    },
    getTurnContextAddon: (channelId: string, opts?: ReplyHookOptions) => {
      if (!config.promptCacheLayout) return undefined;
      const parts: TurnContextSection[] = [];
      if (!opts?.skipLive2d) parts.push({ key: "Live2D 目前表情", text: expressionState(channelId) });
      if (cliMode || channelId.startsWith("voice:")) {
        parts.push({
          key: "目前狀態",
          text: livenessTracker.buildTurnStateSections(channelId, { moodOwner: opts?.moodOwner }).status,
          always: true,
        });
      }
      return parts;
    },
    transformReply: (raw: string, channelId: string, opts?: ReplyHookOptions) => {
      let current = raw;
      if ((vts || activityHub) && parseLive2dTags) {
        const parsedLive2d = parseLive2dTags(current);
        if (!opts?.skipLive2d && parsedLive2d.directives.length > 0) {
          const selected = actions ? selectActions(actions, parsedLive2d.directives) : [];
          if (selected.length && actions) {
            if (vts) void vts.perform(selected[0]!, actions, selected[1]);
            if (activityHub && channelId.startsWith("voice:")) {
              const targetGuildId = voiceChannelToGuild.get(channelId.slice("voice:".length));
              if (targetGuildId) activityHub.applyDirectives(targetGuildId, selected);
            }
          }
          if (config.liveness.moodEnabled) {
            const inferred = inferMoodFromLive2dDirectives(parsedLive2d.directives);
            if (inferred) livenessTracker.setMood(channelId, inferred, opts?.moodOwner);
          }
        }
        current = parsedLive2d.text;
      }
      // 兜底剝除可能殘留的 [react/mood/followup] 標籤（例如語音或終端機模式），確保絕不外露
      const parsedLiveness = parseAndStripLivenessTags(current);
      if (parsedLiveness.mood && config.liveness.moodEnabled) {
        livenessTracker.setMood(channelId, parsedLiveness.mood, opts?.moodOwner);
      }
      if (cliMode || channelId.startsWith("voice:")) {
        livenessTracker.recordInteraction(channelId);
      }
      return parsedLiveness.text;
    },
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
    const { RememberingChat } = await import("./memory/remembering-chat.js");
    const db = config.memory.enabled ? (await import("./memory/db.js")).openDatabase(config.dbPath) : null;
    const store = db
      ? new (await import("./memory/memory.js")).MemoryStore(db, config.memory.ttlDays, undefined, {
          maxFactsPerOwner: config.memory.maxFactsPerOwner,
          maxKeyChars: config.memory.maxKeyChars,
          maxValueChars: config.memory.maxValueChars,
        })
      : null;
    const autoMemory =
      store && config.memory.autoExtract
        ? new (await import("./memory/auto-memory.js")).AutoMemoryExtractor(auxCompleter, store, {
            runWhenIdle: (task) => engine.runWhenIdle(task),
            contextTokens: config.llm.contextTokens,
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
        const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用一般網搜）";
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
      await pool.close().catch(() => undefined);
    }
    return;
  }

  // Discord 設定與 discord.js 只在此分支才讀取／載入；缺少 Token 會直接中止。
  const discordConfig = loadDiscordConfig();
  const { isCommandChannelAllowed, startDiscordBot } = await import("./discord/discord.js");
  const { createRagPlanner, ragPlannerTokenLimit } = await import("./memory/rag.js");
  const db = (await import("./memory/db.js")).openDatabase(config.dbPath);
  const guildPersonaStore = new GuildPersonaStore(db);
  const memoryStore =
    db && config.memory.enabled
      ? new (await import("./memory/memory.js")).MemoryStore(db, config.memory.ttlDays, undefined, {
          maxFactsPerOwner: config.memory.maxFactsPerOwner,
          maxKeyChars: config.memory.maxKeyChars,
          maxValueChars: config.memory.maxValueChars,
        })
      : null;
  const archiveStore =
    db && config.archive.enabled
      ? new (await import("./memory/archive.js")).ChannelArchiveStore(db)
      : null;
  if (memoryStore && botRuntime && config.mastraWorkingMemory) {
    try {
      const memoryConfig = { ...createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort), temperature: 0 };
      workingMemory = await openWorkingMemory(PROJECT_ROOT, {
        client: new ChatCompletionsClient(memoryConfig, pool.fetchImpl, usageLogger("記憶")),
        channels: discordConfig.memoryChannels, auto: config.memory.autoExtract,
        ttlDays: config.memory.ttlDays, isIdle: () => engine.isIdle(),
        database: db, replayEnabled: config.archive.enabled && config.memory.autoReplay,
        replayClient: signal => new ChatCompletionsClient(
          memoryConfig,
          (input, init) => pool.fetchImpl(input, {
            ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          }),
        ),
        changed: ({ guildId, userId }) => engine.invalidateTranscripts({ memoryKey: `guild:${guildId}:${userId}` }),
      });
      console.log("[memory] 已啟用 Discord 個人 Working Memory（D 版提案與複核，共用主資料庫）");
    } catch {
      throw new Error("無法開啟 Working Memory，請檢查 Studio 相依套件、主庫及舊檔移轉狀態");
    }
  }
  const autoMemory =
    !workingMemory && memoryStore && config.memory.autoExtract
      ? new (await import("./memory/auto-memory.js")).AutoMemoryExtractor(auxCompleter, memoryStore, {
          runWhenIdle: (task) => engine.runWhenIdle(task),
          isIdle: () => engine.isIdle(),
          concurrency: config.memory.autoExtractConcurrency,
          contextTokens: config.llm.contextTokens,
          ...(formatText ? { formatText } : {}),
          onSaved: (_scope, _owner, facts) => {
            console.log(`[memory] 背景已自動記錄：${facts.map((f) => f.key).join("、")}`);
          },
        })
      : null;
  const diaryStore = db && config.liveness.diaryEnabled ? new ChannelDiaryStore(db) : null;
  const diaryWriter = diaryStore
    ? new ChannelDiaryWriter(auxCompleter, diaryStore, {
        runWhenIdle: (task) => engine.runWhenIdle(task),
        ...(formatText ? { formatText } : {}),
        onUpdated: (_channelId, date, summary) => {
          console.log(`[diary] 已更新今日頻道小日記（${date}）：${summary}`);
        },
      })
    : null;

  let overlay: import("./live2d/overlay.js").OverlayServer | null = null;
  if (config.overlay.enabled) {
    const { OverlayServer } = await import("./live2d/overlay.js");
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
  // OBS 透明字幕與 Discord Activity 專屬於語音；語音狀態同時驅動 OBS、VTS 與對應伺服器的 Activity 舞台
  const onVoiceOverlayEvent =
    overlay || vts || activityHub
      ? (event: import("./live2d/overlay.js").OverlayUpdate) => {
          overlay?.update(event);
          vts?.setActivityState(event.state);
          if (activityHub && event.guildId) {
            activityHub.updateVoiceOverlay(event.guildId, event.channelId ?? "", event);
          }
        }
      : undefined;
  const recentTextBridge = new RecentGuildTextBridge();

  const voice = config.voice.enabled
    ? new (await import("./voice/voice.js")).DiscordVoiceManager({
        silenceMs: config.voice.silenceMs,
        vadModel: config.voice.vadModel,
        maxSegmentSec: config.voice.maxSegmentSec,
      })
    : null;

  let voiceChat: import("./voice/voice-chat.js").VoiceChatPipeline | null = null;
  let ttsProvider: import("./voice/tts.js").TtsProvider | null = null;
  let singing: ReturnType<typeof loadSongRenderer>;
  if (voice) {
    const [{ createAsrProvider }, { createTtsProvider }, { VoiceChatPipeline }] = await Promise.all([
      import("./voice/asr.js"),
      import("./voice/tts.js"),
      import("./voice/voice-chat.js"),
    ]);
    const asr = createAsrProvider(config.voice.asr, formatText);
    const tts = createTtsProvider(config.voice.tts);
    ttsProvider = tts;
    if (
      tts?.warmUp &&
      (config.voice.tts.fishRvc?.warmUpOnStart || config.voice.tts.gptSovits?.warmUpOnStart)
    ) {
      void tts.warmUp().catch((error: unknown) => {
        console.warn(
          "[voice] TTS 啟動預熱失敗：",
          error instanceof Error ? error.message : String(error),
        );
      });
    }
    singing = loadSongRenderer(config.voice.singingConfig);
    if (asr || tts || singing) {
      voiceChat = new VoiceChatPipeline({
        workingMemory, memoryChannels: discordConfig.memoryChannels,
        voice,
        replier: engine,
        asr,
        tts,
        singing,
        stagePlayerEnabled: config.activity.enabled,
        wakeWords: config.voice.wakeWords,
        ...(onVoiceOverlayEvent ? { onOverlayEvent: onVoiceOverlayEvent } : {}),
        resolveMemberName: (guildId, userId) => {
          const guild = client?.guilds.cache.get(guildId);
          return guild?.members.cache.get(userId)?.displayName
            ?? client?.users.cache.get(userId)?.displayName;
        },
        getGuildPersonaSection: (guildId) => guildPersonaStore.getPromptSection(guildId),
        getActivityContext: (guildId, channelId) => {
          if (!discordConfig.activityAwarenessEnabled) return undefined;
          const guild = client?.guilds.cache.get(guildId);
          return guild ? getChannelActivityContext(guild, channelId) : undefined;
        },
        getRecentTextContext: (guildId, voiceText) => recentTextBridge.getContextForVoice(guildId, voiceText),
        promptCacheLayout: config.promptCacheLayout,
      });
      voice.setHooks({
        beginSpeech: asr?.beginSpeech ? (guildId, channelId) => asr.beginSpeech!(
          config.voice.asr.dynamicVocabulary ? speechVocabulary(
            client?.guilds.cache.get(guildId), channelId, discordConfig.activityAwarenessEnabled,
            recentTextBridge.recentVocabularyContext(guildId),
          ) : [],
        ) : undefined,
        onSpeechSegment: (segment) => {
          voiceChannelToGuild.set(segment.channelId, segment.guildId);
          return voiceChat!.handleSpeechSegment(segment);
        },
        onStopRequested: (guildId) => voiceChat!.cancelGuild(guildId),
        onSessionClosed: (guildId) => {
          voiceChat!.clearGuildContext(guildId);
          activityHub?.clearGuild(guildId);
        },
      });
    }
  }

  if (voice && (vts || activityHub)) {
    voice.setHooks({
      onPlaybackAudioStart: (guildId, pcm, vocals, performance, lyrics) => {
        vts?.startLipSyncForPcm(pcm, vocals);
        activityHub?.startLipSync(guildId, pcm, vocals, performance, lyrics);
      },
      onPlaybackAudioEnd: (guildId) => {
        vts?.stopLipSync();
        activityHub?.stopLipSync(guildId);
      },
    });
  }

  let activityServer: import("./activity/activity-server.js").ActivityServer | null = null;
  if (config.activity.enabled && activityHub) {
    const { ActivityServer } = await import("./activity/activity-server.js");
    activityServer = new ActivityServer({
      host: config.activity.host,
      port: config.activity.port,
      fadeMs: config.activity.fadeMs,
      clientId: config.activity.clientId,
      clientSecret: config.activity.clientSecret,
      hub: activityHub,
      modelCatalog: activityModelCatalog,
      vendorDir: config.activity.vendorDir,
      allowDevPreview: config.activity.allowDevPreview,
      strictVoiceCheck: config.activity.strictVoiceCheck,
      thumbnail: singing?.thumbnail,
      player: singing && voiceChat ? voiceChat.activityPlayer.bind(voiceChat) : undefined,
      // 只讀 gateway 快取（GuildVoiceStates），不發 REST；伺服器不在快取時回傳 undefined 不中斷
      isMemberInVoiceChannel: (guildId, channelId, userId) => {
        const guild = client?.guilds.cache.get(guildId);
        if (!guild) return undefined;
        return guild.voiceStates.cache.get(userId)?.channelId === channelId;
      },
      authorizeMember: async (guildId, channelId, userId) => {
        const guild = client?.guilds.cache.get(guildId);
        if (!guild) {
          return { allowed: false, reason: "大肥魚尚未加入此伺服器或連線尚未就緒" };
        }
        if (!isCommandChannelAllowed(channelId, discordConfig.commandChannels)) {
          return { allowed: false, reason: "此頻道沒有開放使用大肥魚互動功能" };
        }
        const member =
          guild.members.cache.get(userId) ??
          (await guild.members.fetch(userId).catch(() => null));
        if (!member) {
          return { allowed: false, reason: "無法驗證你在這個伺服器的成員身分" };
        }
        if (config.activity.strictVoiceCheck && member.voice?.channelId !== channelId) {
          return { allowed: false, reason: "請先進入這個語音頻道，再開啟大肥魚舞台" };
        }
        return { allowed: true };
      },
    });
    try {
      await activityServer.start();
    } catch (error) {
      console.warn(
        `[activity] 無法啟動 Discord Activity 舞台（${config.activity.host}:${config.activity.port}）：`,
        error instanceof Error ? error.message : error,
      );
      activityServer = null;
    }
  }
  if (vts) {
    vts.start();
    console.log("[vts] 已啟用 Live2D 行為與模型同步");
  }

  if (tools) {
    const searchLabel = config.tools.search ? `（聯網搜尋：${config.tools.search.provider}）` : "（未啟用一般網搜）";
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
    // 與 provider 實際載入一致：使用去重後的有效專屬參考清單
    const fishLangRefLangs =
      config.voice.tts.provider === "fish-rvc" && config.voice.tts.fishRvc
        ? (await import("./voice/fish-rvc-tts.js"))
            .effectiveFishLangRefs(config.voice.tts.fishRvc)
            .map((ref) => ref.lang)
        : [];
    const ttsLabel =
      config.voice.tts.provider === "fish-rvc"
        ? `fish-rvc（${config.voice.tts.fishRvc?.rvcEnabled ? "RVC 開" : "僅 Fish Speech"}｜pitch zh=${config.voice.tts.fishRvc?.pitchZh ?? 0}/en=${config.voice.tts.fishRvc?.pitchEn ?? 4}/ja=${config.voice.tts.fishRvc?.pitchJa ?? 6}${
            fishLangRefLangs.length > 0 ? `｜專屬參考：${fishLangRefLangs.join("/")}` : ""
          }${config.voice.tts.fishRvc?.twParticles ? "｜台灣語氣詞換字" : ""}）`
        : config.voice.tts.provider === "gpt-sovits"
          ? // 只印版本與開關，不印任何本機路徑
            `gpt-sovits（${config.voice.tts.gptSovits?.version ?? "?"}｜參考語言 ${config.voice.tts.gptSovits?.refLang ?? "?"}｜語速 ${config.voice.tts.gptSovits?.speed ?? 1}｜讀音表：${config.voice.tts.gptSovits?.readingsPath ? "自訂" : "內建"}${
              config.voice.tts.gptSovits?.warmUpOnStart ? "｜啟動預熱" : ""
            }）`
          : `${config.voice.tts.provider}（${config.voice.tts.voice}）`;
    console.log(
      `[voice] 語音已啟用（DAVE 加密｜ASR：${config.voice.asr.provider}｜TTS：${ttsLabel}｜${modeLabel}｜不保存原始錄音）`,
    );
  }

  // RAG 查詢判斷：快取版面下每頻道沿用上一輪送出的判斷請求、只往後追加（見 createRagPlanner）；
  // 與主對話共用同一條序列佇列與逐字稿世代。重建時輸出一行原因，不含 prompt 內容。
  const ragPlanner = createRagPlanner({
    completer: auxCompleter,
    enabled: config.promptCacheLayout,
    runInQueue: (task) => engine.enqueue(task),
    getEpoch: () => engine.getTranscriptEpoch(),
    maxTokens: ragPlannerTokenLimit(config.llm.contextTokens, config.llm.maxOutputTokens),
    onLayout: (info) => {
      if (info.mode === "rebuild") {
        console.log(
          `[llm] 整批重建檢索判斷 prompt｜頻道 ${info.channelId ?? "未知"}｜原因：${info.reason ?? "未知"}`,
        );
      }
    },
  });

  const emojiCatalog = config.liveness.reactionsEnabled
    ? new (await import("./discord/emoji-catalog.js")).EmojiCatalog({
        db, idle: () => engine.isIdle(), trace: botRuntime?.traceEmoji, log: line => console.log(line),
        client: config.vision.enabled ? new ChatCompletionsClient({
          ...createAuxiliaryLlmConfig(config.llm), temperature: 0, maxOutputTokens: 650, timeoutMs: 20000,
        }, pool.fetchImpl, usageLogger("表情辨識")) : undefined,
      }) : undefined;
  const shareLearning = archiveStore && tools && config.tools.reader && discordConfig.memoryChannels.size &&
    !/^(0|false|off|no)$/i.test(process.env.THREADS_TRENDS_ENABLED?.trim() ?? "")
    ? new (await import("./threads-shares.js")).ShareLearning({
        db, tools, idle: () => engine.isIdle(), log: line => console.log(line),
        client: new ChatCompletionsClient({
          ...createAuxiliaryLlmConfig(config.llm), temperature: 0, maxOutputTokens: 250, timeoutMs: 20000,
        }, pool.fetchImpl, usageLogger("分享分析")),
      }) : undefined;
  let client: Awaited<ReturnType<typeof startDiscordBot>>;
  try {
    client = await startDiscordBot({
      emojiCatalog,
      observeThreads: shareLearning?.observe.bind(shareLearning),
      archiveSynced: shareLearning ? async (guild, channel, bot) => {
        const { archiveSignals } = await import("./threads-interests.js");
        const messages = await archiveSignals(db, channel, bot, shareLearning.signal, shareLearning.log);
        shareLearning.enqueueHistory(guild, messages);
      } : undefined,
      ...(config.tools.reader && !/^(0|false|off|no)$/i.test(process.env.THREADS_TRENDS_ENABLED?.trim() ?? "") ? {
        threadsReport: (guild: string, channel?: string) => trends?.report(guild, channel) ?? "Threads 見聞尚未就緒。",
      } : {}),
      token: discordConfig.token,
      activityAwarenessEnabled: discordConfig.activityAwarenessEnabled,
      activityEntryPointEnabled: config.activity.enabled,
      memoryChannels: discordConfig.memoryChannels,
      usedLegacyAllowedChannels: discordConfig.usedLegacyAllowedChannels,
      commandChannels: discordConfig.commandChannels,
      userCooldownMs: discordConfig.userCooldownMs,
      historyMaxMessages: config.historyMaxMessages,
      promptCacheLayout: config.promptCacheLayout,
      memoryStore,
      workingMemory,
      autoMemory,
      archiveStore,
      archiveMaxBackfill: config.archive.maxBackfill,
      planRag: (speaker, userText, recentHistory, meta) => ragPlanner.plan(speaker, userText, recentHistory, meta),
      vision: config.vision,
      voice,
      voiceChat,
      vts,
      ...(vts ? { onTextActivityState: (state) => vts.setActivityState(state) } : {}),
      ...(voice ? { isVoiceActive: (guildId) => voice.hasActiveConnection(guildId) } : {}),
      ...(activityHub
        ? {
            onVoiceStateUpdate: (event) => {
              if (event.isSelf) {
                // 機器人加入／被移動語音頻道：舊頻道觀眾畫面清空，房間改綁新頻道
                if (event.channelId) activityHub?.setGuildChannel(event.guildId, event.channelId);
                else activityHub?.clearGuild(event.guildId);
                return;
              }
              activityServer?.handleMemberVoiceStateUpdate(event.guildId, event.userId, event.channelId);
            },
          }
        : {}),
      recentTextBridge,
      liveness: config.liveness,
      livenessTracker,
      diaryStore,
      diaryWriter,
      guildPersonaStore,
      ...(formatText ? { formatText } : {}),
      replier: engine,
    });
    const { startTrends } = await import("./threads-trends.js");
    const { createFriendMatches } = await import("./threads-friends.js");
    const { guildInterests } = await import("./threads-interests.js");
    const startReading = (ready: import("discord.js").Client<true>) => {
      trends = !config.tools.reader ? undefined :
        startTrends(PROJECT_ROOT, config.tools.reader, {
          dbPath: config.dbPath,
          enabled: process.env.THREADS_TRENDS_ENABLED,
          idle: () => engine.isIdle(),
          trace: botRuntime?.traceTrends,
          traceHints: botRuntime?.traceHints,
          friends: shareLearning ? createFriendMatches(db, ready, discordConfig.memoryChannels) : undefined,
          persona,
          profiles: archiveStore ? signal => guildInterests(ready, db, discordConfig.memoryChannels, signal, shareLearning) : undefined,
          describe: config.vision.enabled ? describeFrames(config.llm) : undefined,
          inputBudget: Math.min(3600, config.llm.contextTokens - 1000),
          client: new ChatCompletionsClient({
            ...createAuxiliaryLlmConfig(config.llm), temperature: 0, maxOutputTokens: 900, timeoutMs: 30000,
          }, pool.fetchImpl, usageLogger("熱門摘要")),
        });
    };
    if (client.isReady()) startReading(client);
    else client.once("clientReady", startReading);
  } catch (error) {
    void overlay?.close();
    void activityServer?.stop();
    activityHub?.dispose();
    vts?.close();
    voice?.destroyAll();
    singing?.close?.();
    void ttsProvider?.close?.();
    autoMemory?.stop();
    trends?.close();
    shareLearning?.close();
    emojiCatalog?.close();
    db?.close();
    throw error;
  }

  if (config.mastraBot) startStudio(PROJECT_ROOT);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    trends?.close();
    shareLearning?.close();
    emojiCatalog?.close();
    console.log(`[main] 收到 ${signal}，正在關閉…`);
    void overlay?.close();
    const activityCleanup = activityServer ? activityServer.stop().catch(() => undefined) : Promise.resolve();
    activityHub?.dispose();
    voice?.destroyAll();
    singing?.close?.();
    autoMemory?.stop();
    const ttsCleanup = ttsProvider?.close ? ttsProvider.close().catch(() => undefined) : Promise.resolve();
    const vtsCleanup = vts ? vts.shutdown().catch(() => vts.close()) : Promise.resolve();
    Promise.allSettled([activityCleanup, ttsCleanup, vtsCleanup, client.destroy(), pool.close(), workingMemory?.close(), botRuntime?.close()])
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
  // 啟動失敗時關閉 LLM 連線池，避免殘留連線讓程序無法結束。
  void workingMemory?.close().catch(() => undefined);
  void botRuntime?.close().catch(() => undefined);
  void llmPool?.close().catch(() => undefined);
});
