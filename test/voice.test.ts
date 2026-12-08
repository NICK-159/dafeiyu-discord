import assert from "node:assert/strict";
import test from "node:test";
import { MessageFlags, type VoiceBasedChannel } from "discord.js";
import {
  OpenAiAsrProvider,
  cleanTranscriptText,
  downsample48kStereoTo16kMonoFloat32,
  encodePcm16kMonoWav,
  isSilenceOrNoise,
} from "../src/voice/asr.js";
import type { Replier } from "../src/core/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord/discord.js";
import { OpenAiTtsProvider, splitSpeechSentences } from "../src/voice/tts.js";
import {
  VoiceChatPipeline,
  formatVoiceBatchPrompt,
  isExplicitInterrupt,
  matchWakeWord,
} from "../src/voice/voice-chat.js";
import {
  FadeablePcmStream,
  PCM_BYTES_PER_SECOND,
  PCM_FRAME_BYTES,
  PcmSegmentCollector,
  generateTestTonePcm,
  type VoiceController,
  type VoiceGuildStatus,
  type VoiceSegment,
} from "../src/voice/voice.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

const dummyReplier: Replier = {
  async reply() {
    return "ok";
  },
  resetChannel() {
    // noop
  },
};

test("generateTestTonePcm 產出正確長度的 48kHz stereo 16-bit PCM 且無靜音或溢位", () => {
  const buf = generateTestTonePcm(400, 0.2);
  const expectedBytes = Math.floor((48000 * 400) / 1000) * 4;
  assert.equal(buf.length, expectedBytes);
  let maxAbs = 0;
  for (let i = 0; i < buf.length; i += 2) {
    const sample = Math.abs(buf.readInt16LE(i));
    if (sample > maxAbs) maxAbs = sample;
  }
  assert.ok(maxAbs > 1000 && maxAbs <= 32767);
});

test("PcmSegmentCollector 過濾過短雜音、精確計時並限制單段最大秒數", () => {
  const shortCollector = new PcmSegmentCollector(10, 250);
  shortCollector.push(Buffer.alloc(Math.floor(PCM_BYTES_PER_SECOND * 0.1)));
  assert.equal(shortCollector.finalize(), null);

  const bounded = new PcmSegmentCollector(2, 250);
  const oneSec = Buffer.alloc(PCM_BYTES_PER_SECOND, 1);
  assert.equal(bounded.push(oneSec), true);
  assert.equal(bounded.push(oneSec), false);
  // 超過 2 秒上限後不再寫入
  assert.equal(bounded.push(oneSec), false);
  const merged = bounded.finalize();
  assert.ok(merged);
  assert.equal(merged.length, PCM_BYTES_PER_SECOND * 2);
  assert.equal(bounded.durationMs, 2000);
});

test("FadeablePcmStream 插話中斷時平滑淡出至零並補靜音收尾幀，避免爆音截斷", async () => {
  // 產生 1 秒固定振幅（約 16000）方波/恆定值 PCM，方便精確驗證淡入淡出包絡
  const oneSec = Buffer.alloc(PCM_BYTES_PER_SECOND);
  for (let i = 0; i < oneSec.length; i += 2) {
    oneSec.writeInt16LE(16000, i);
  }

  const stream = new FadeablePcmStream(oneSec, {
    fadeInMs: 5,
    interruptFadeOutMs: 60,
    trailingSilenceFrames: 3,
  });

  const chunks: Buffer[] = [];
  let frameIndex = 0;
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
    frameIndex += 1;
    if (frameIndex === 5) {
      // 播了 100ms 後模擬插話中斷
      stream.fadeOutAndEnd();
    }
  }

  const combined = Buffer.concat(chunks);
  // 應提早結束（5 幀原音 + 最多 1 幀高水位緩衝 + 3 幀淡出 + 3 幀靜音 = 遠小於 1 秒 50 幀）
  assert.ok(combined.length < oneSec.length / 2, "中斷後不應繼續播完整段 1 秒音訊");

  // 驗證開頭第 1 個樣本已淡入從 0 起步
  assert.equal(combined.readInt16LE(0), 0);

  // 驗證結尾 3 幀（60ms）全為純靜音 0，供 Discord Opus 編解碼器平滑收口
  const silenceBytes = PCM_FRAME_BYTES * 3;
  const tailSilence = combined.subarray(combined.length - silenceBytes);
  let tailMaxAbs = 0;
  for (let i = 0; i < tailSilence.length; i += 2) {
    const v = Math.abs(tailSilence.readInt16LE(i));
    if (v > tailMaxAbs) tailMaxAbs = v;
  }
  assert.equal(tailMaxAbs, 0, "結尾 3 幀應全為純靜音 0");

  // 驗證靜音前最後 60ms 的淡出區振幅由高平滑遞減至接近 0
  const fadeZone = combined.subarray(combined.length - silenceBytes - PCM_FRAME_BYTES * 3, combined.length - silenceBytes);
  const fadeStartSample = Math.abs(fadeZone.readInt16LE(0));
  const fadeMidSample = Math.abs(fadeZone.readInt16LE(Math.floor(fadeZone.length / 2) & ~3));
  const fadeEndSample = Math.abs(fadeZone.readInt16LE(fadeZone.length - 4));
  assert.ok(fadeStartSample > 12000, `淡出起點應維持原音量附近，實得 ${fadeStartSample}`);
  assert.ok(fadeMidSample < fadeStartSample && fadeMidSample > fadeEndSample, "淡出中段應平滑遞減");
  assert.ok(fadeEndSample < 500, `淡出尾端應趨近 0，實得 ${fadeEndSample}`);
});

test("handleSlashCommand 處理 /join、/leave、/stop、/voice-test（白名單與 Ephemeral 強制隔離）", async () => {
  const allowed = { mode: "whitelist" as const, channels: new Set(["111111111111111111"]) };
  const replies: Array<{ content: string; ephemeral: boolean }> = [];
  let joinedStatus: VoiceGuildStatus | null = null;
  let stoppedCount = 0;
  let toneCount = 0;

  const fakeVoice: VoiceController = {
    async join(channel) {
      joinedStatus = {
        guildId: "g1",
        channelId: channel.id,
        channelName: channel.name,
        connected: true,
        listening: true,
        playing: false,
        daveEnabled: true,
      };
      return { channelName: channel.name, testTonePlayed: true };
    },
    leave(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      joinedStatus = null;
      return true;
    },
    stopPlayback(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      stoppedCount += 1;
      return true;
    },
    playTestTone(guildId) {
      if (!joinedStatus || joinedStatus.guildId !== guildId) return false;
      toneCount += 1;
      return true;
    },
    async playPcmAndWait(guildId) {
      return Boolean(joinedStatus && joinedStatus.guildId === guildId);
    },
    getStatus(guildId) {
      return joinedStatus?.guildId === guildId ? joinedStatus : null;
    },
    handleBotVoiceStateUpdate() {
      // noop
    },
    destroyAll() {
      joinedStatus = null;
    },
  };

  const makeInteraction = (
    commandName: string,
    opts: { channelId?: string; voiceChannel?: VoiceBasedChannel | null } = {},
  ): SlashCommandInteraction => ({
    commandName,
    guildId: "g1",
    channelId: opts.channelId ?? "111111111111111111",
    userId: "u1",
    getStringOption: () => null,
    getMemberVoiceChannel: async () => opts.voiceChannel ?? null,
    reply: async (payload) => {
      replies.push({ content: payload.content, ephemeral: payload.flags === MessageFlags.Ephemeral });
    },
  });

  // 非白名單頻道被拒
  await handleSlashCommand(
    makeInteraction("join", { channelId: "999999999999999999" }),
    allowed,
    dummyReplier,
    { voice: fakeVoice },
  );
  assert.match(replies[0]?.content ?? "", /沒有開放/);
  assert.equal(replies[0]?.ephemeral, true);

  // 未啟用語音時提示
  await handleSlashCommand(makeInteraction("join"), allowed, dummyReplier, { voice: null });
  assert.match(replies[1]?.content ?? "", /語音功能目前已停用/);

  // 使用者未在語音頻道
  await handleSlashCommand(makeInteraction("join", { voiceChannel: null }), allowed, dummyReplier, {
    voice: fakeVoice,
  });
  assert.match(replies[2]?.content ?? "", /不在任何語音頻道/);

  // 正常加入語音頻道
  const fakeChannel = { id: "vc1", name: "語音測試房" } as unknown as VoiceBasedChannel;
  await handleSlashCommand(
    makeInteraction("join", { voiceChannel: fakeChannel }),
    allowed,
    dummyReplier,
    { voice: fakeVoice },
  );
  assert.match(replies[3]?.content ?? "", /語音測試房/);
  assert.match(replies[3]?.content ?? "", /DAVE/);
  assert.match(replies[3]?.content ?? "", /不保存原始錄音/);

  // /voice-test 與 /stop
  await handleSlashCommand(makeInteraction("voice-test"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(toneCount, 1);
  assert.match(replies[4]?.content ?? "", /已送出測試提示音/);

  await handleSlashCommand(makeInteraction("stop"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(stoppedCount, 1);
  assert.match(replies[5]?.content ?? "", /已停止目前的語音播放/);

  // /leave 離開並釋放
  await handleSlashCommand(makeInteraction("leave"), allowed, dummyReplier, { voice: fakeVoice });
  assert.equal(joinedStatus, null);
  assert.match(replies[6]?.content ?? "", /已離開語音頻道/);
  assert.ok(replies.every((r) => r.ephemeral));
});

test("loadAppConfig 驗證語音傳輸、ASR 與 TTS 設定", () => {
  const def = loadAppConfig(BASE_ENV);
  assert.equal(def.voice.enabled, false);
  assert.equal(def.voice.silenceMs, 1000);
  assert.equal(def.voice.maxSegmentSec, 30);
  assert.deepEqual(def.voice.wakeWords, []);
  assert.equal(def.voice.asr.provider, "sherpa");
  assert.equal(def.voice.tts.provider, "edge");
  assert.equal(def.voice.tts.voice, "zh-TW-HsiaoYuNeural");

  const custom = loadAppConfig({
    ...BASE_ENV,
    VOICE_ENABLED: "true",
    VOICE_SILENCE_MS: "1500",
    VOICE_MAX_SEGMENT_SEC: "45",
    VOICE_WAKE_WORDS: "大肥魚, 肥魚",
    TTS_VOICE: "zh-TW-YunJheNeural",
  });
  assert.equal(custom.voice.enabled, true);
  assert.equal(custom.voice.silenceMs, 1500);
  assert.equal(custom.voice.maxSegmentSec, 45);
  assert.deepEqual(custom.voice.wakeWords, ["大肥魚", "肥魚"]);
  assert.equal(custom.voice.tts.voice, "zh-TW-YunJheNeural");

  assert.throws(() => loadAppConfig({ ...BASE_ENV, VOICE_SILENCE_MS: "100" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, VOICE_MAX_SEGMENT_SEC: "200" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, ASR_PROVIDER: "bad" }), ConfigError);
  assert.throws(() => loadAppConfig({ ...BASE_ENV, TTS_PROVIDER: "bad" }), ConfigError);
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", ASR_PROVIDER: "openai" }),
    ConfigError,
  );
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", TTS_PROVIDER: "openai" }),
    ConfigError,
  );
});

test("ASR 純函式：降採樣、靜音過濾、WAV 封裝與標籤清理", () => {
  const silent = Buffer.alloc(PCM_BYTES_PER_SECOND);
  assert.equal(isSilenceOrNoise(silent), true);

  const tone = generateTestTonePcm(300, 0.2);
  assert.equal(isSilenceOrNoise(tone), false);

  const mono16 = downsample48kStereoTo16kMonoFloat32(tone);
  assert.equal(mono16.length, Math.floor(Math.floor(tone.length / 4) / 3));

  const wav = encodePcm16kMonoWav(mono16);
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.length, 44 + mono16.length * 2);

  assert.equal(cleanTranscriptText("<|zh|><|NEUTRAL|>  早安  大肥魚 "), "早安 大肥魚");
});

test("TTS splitSpeechSentences 清理 Markdown／網址並切分短句", () => {
  const sentences = splitSpeechSentences(
    "**重點**：今天天氣不錯！詳細看 https://example.com/news 。\n```js\nconsole.log(1)\n```",
  );
  assert.equal(sentences.length, 3);
  assert.ok(!sentences.join(" ").includes("https://"));
  assert.ok(!sentences.join(" ").includes("**"));
  assert.match(sentences[2] ?? "", /程式碼省略/);
});

test("matchWakeWord 支援直聊模式與喚醒詞模式", () => {
  assert.equal(matchWakeWord("好", []).matched, false);
  assert.equal(matchWakeWord("今天天氣如何", []).matched, true);
  assert.equal(matchWakeWord("今天天氣如何", ["大肥魚", "肥魚"]).matched, false);
  assert.equal(matchWakeWord("欸肥魚你覺得呢", ["大肥魚", "肥魚"]).matched, true);
});

test("VoiceChatPipeline 按句合成播音，且插話時立即中止並丟棄過期生成", async () => {
  const playedSentences: string[] = [];
  let stopCount = 0;
  let releaseFirstLlm: ((text: string) => void) | undefined;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave() {
      return true;
    },
    stopPlayback() {
      stopCount += 1;
      return true;
    },
    playTestTone() {
      return true;
    },
    async playPcmAndWait(_guildId, pcm, signal) {
      if (signal?.aborted) return false;
      playedSentences.push(pcm.toString("utf8"));
      return true;
    },
    getStatus() {
      return {
        guildId: "g1",
        channelId: "vc1",
        channelName: "語音房",
        connected: true,
        listening: true,
        playing: false,
        daveEnabled: true,
      };
    },
    handleBotVoiceStateUpdate() {
      // noop
    },
    destroyAll() {
      // noop
    },
  };

  let llmCount = 0;
  const fakeReplier: Replier = {
    async reply(_ch, text) {
      llmCount += 1;
      if (llmCount === 1) {
        return new Promise<string>((resolve) => {
          releaseFirstLlm = resolve;
        });
      }
      assert.match(text, /第二個問題/);
      return "新回答第一句。新回答第二句！";
    },
    resetChannel() {
      // noop
    },
  };

  let asrCall = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: fakeReplier,
    asr: {
      name: "fake-asr",
      async transcribe() {
        asrCall += 1;
        return asrCall === 1 ? "第一個問題" : "第二個問題";
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    onLog: () => undefined,
  });

  const makeSeg = (): VoiceSegment => ({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "阿明",
    pcm48kStereo: generateTestTonePcm(400, 0.2),
    durationMs: 400,
    startedAt: 0,
    endedAt: 400,
  });

  // 送入第一個問題（卡在 LLM 等待）
  const p1 = pipeline.handleSpeechSegment(makeSeg());
  await new Promise((r) => setTimeout(r, 10));

  // 在第一個還沒回完時插話第二個問題
  const p2 = pipeline.handleSpeechSegment(makeSeg());
  await p2;

  // 即使第一個慢吞吞終於回傳，也應該被直接丟棄不播音
  releaseFirstLlm?.("這句是過期舊回答，絕不該被播出來。");
  await p1;

  assert.ok(stopCount >= 2);
  assert.deepEqual(playedSentences, ["新回答第一句。", "新回答第二句！"]);

  // 測試 /voice-preview 試聽指定聲線
  playedSentences.length = 0;
  const previewed = await pipeline.previewVoices("g1", "zh-CN-YunxiNeural");
  assert.equal(previewed.played.length, 1);
  assert.equal(previewed.failed.length, 0);
  assert.match(previewed.played[0] ?? "", /雲希/);
  assert.equal(playedSentences.length, 1);
});

test("OpenAiAsrProvider 與 OpenAiTtsProvider 錯誤時遮蔽 API 金鑰", async () => {
  const secret = "sk-voice-secret-999";
  const failFetch: typeof fetch = async () => new Response(`bad key ${secret}`, { status: 401 });

  const asr = new OpenAiAsrProvider(
    { apiUrl: "https://example.com/v1/audio/transcriptions", model: "whisper-1", apiKey: secret, timeoutMs: 3000 },
    failFetch,
  );
  await assert.rejects(
    () => asr.transcribe(generateTestTonePcm(300, 0.2)),
    (err: unknown) => err instanceof Error && !err.message.includes(secret) && err.message.includes("***"),
  );

  const tts = new OpenAiTtsProvider(
    { apiUrl: "https://example.com/v1/audio/speech", model: "tts-1", voice: "alloy", apiKey: secret, timeoutMs: 3000 },
    failFetch,
    async (b) => b,
  );
  await assert.rejects(
    () => tts.synthesizeToPcm48k("測試"),
    (err: unknown) => err instanceof Error && !err.message.includes(secret) && err.message.includes("***"),
  );
});

test("VoiceChatPipeline 插話中止背景預合成 TTS 時，即使拋出非 AbortError 也不會觸發 unhandledRejection", async () => {
  let unhandled: unknown = null;
  const onUnhandled = (reason: unknown): void => {
    unhandled = reason;
  };
  process.on("unhandledRejection", onUnhandled);

  let releasePlay: ((ok: boolean) => void) | undefined;
  let ttsCalls = 0;

  const fakeVoice: VoicePlaybackTarget = {
    stopPlayback() {
      releasePlay?.(false);
    },
    playPcmAndWait(_guildId, _pcm, signal) {
      return new Promise<boolean>((resolve) => {
        releasePlay = resolve;
        signal?.addEventListener("abort", () => resolve(false), { once: true });
      });
    },
  };

  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply() {
        return "第一句正在播放。第二句背景預合成。";
      },
      resetChannel() {
        // noop
      },
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return "你好";
      },
    },
    tts: {
      name: "fake-edge-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      synthesizeToPcm48k(text, opts) {
        ttsCalls += 1;
        if (ttsCalls === 1) return Promise.resolve(Buffer.from(text, "utf8"));
        // 模擬 msedge-tts 在 close() 時拋出普通 Error 而非 AbortError
        return new Promise<Buffer>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(new Error("Stream closed before the synthesis completed (no turn.end received).")),
            { once: true },
          );
        });
      },
    },
    onLog: () => undefined,
  });

  try {
    const run = pipeline.handleSpeechSegment({
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      pcm48kStereo: generateTestTonePcm(400, 0.2),
      durationMs: 400,
      startedAt: 0,
      endedAt: 400,
    });
    await new Promise((r) => setTimeout(r, 20));
    pipeline.cancelGuild("g1");
    await run;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled, null, "不應有任何未處理的 Promise 拒絕");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("isExplicitInterrupt 與 formatVoiceBatchPrompt 正確分辨打斷詞並依開口時間排序多人對話", () => {
  assert.equal(isExplicitInterrupt("哈哈哈好笑", []), false);
  assert.equal(isExplicitInterrupt("欸等一下", []), true);
  assert.equal(isExplicitInterrupt("大肥魚停一下", ["大肥魚"]), true);
  assert.equal(isExplicitInterrupt("普通聊天", ["大肥魚"]), false);

  const single = formatVoiceBatchPrompt([
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      text: "今晚吃什麼",
      startedAt: 100,
      endedAt: 500,
      asrMs: 120,
    },
  ]);
  assert.equal(single.speakerLabel, "NICK");
  assert.equal(single.overlaySpeaker, "NICK");
  assert.equal(single.overlayUserText, "今晚吃什麼");
  assert.match(single.userPrompt, /今晚吃什麼/);

  const multi = formatVoiceBatchPrompt([
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u2",
      speaker: "小明",
      text: "我比較想吃燒肉",
      startedAt: 250,
      endedAt: 600,
      asrMs: 90,
    },
    {
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      text: "今晚想吃拉麵",
      startedAt: 100,
      endedAt: 700,
      asrMs: 150,
    },
  ]);
  assert.equal(multi.speakerLabel, "NICK、小明");
  assert.equal(multi.overlaySpeaker, "");
  assert.equal(multi.maxAsrMs, 150);
  assert.ok(multi.userPrompt.indexOf("[NICK]: 今晚想吃拉麵") < multi.userPrompt.indexOf("[小明]: 我比較想吃燒肉"));
  assert.equal(multi.overlayUserText, "NICK：今晚想吃拉麵\n小明：我比較想吃燒肉");
});

test("VoiceChatPipeline 多人同時說話時合併成一輪按開口時間回覆，不互砍也無多餘等待", async () => {
  const llmCalls: Array<{ text: string; speaker: string }> = [];
  const played: string[] = [];
  let releaseAsrA: ((text: string) => void) | undefined;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    async playPcmAndWait(_g, pcm) {
      played.push(pcm.toString("utf8"));
      return true;
    },
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  let asrIdx = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text, speaker) {
        llmCalls.push({ text, speaker });
        return "NICK想吃拉麵、小明想吃燒肉，那就猜拳啦！";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      transcribe() {
        asrIdx += 1;
        if (asrIdx === 1) {
          // A 的 ASR 稍慢，模擬多人同時收尾時序交錯
          return new Promise<string>((resolve) => {
            releaseAsrA = resolve;
          });
        }
        return Promise.resolve("我比較想吃燒肉");
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    multiSpeakerCoalesceMs: 300,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // A 先開口（startedAt=100）但 ASR 較慢；B 晚一點開口（startedAt=200）但 ASR 先結束
  const pA = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  const pB = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 200,
    endedAt: 500,
  });
  await pB;
  // B 完成時因 A 的 ASR 還在進行中，應先暫緩等待合併，尚未送 LLM
  assert.equal(llmCalls.length, 0);

  // A 完成 ASR 後，兩者立刻合併送出單一次 LLM 並按開口時間排序
  releaseAsrA?.("今晚想吃拉麵");
  await pA;

  assert.equal(llmCalls.length, 1);
  assert.equal(llmCalls[0]?.speaker, "NICK、小明");
  assert.ok(
    llmCalls[0]!.text.indexOf("[NICK]: 今晚想吃拉麵") <
      llmCalls[0]!.text.indexOf("[小明]: 我比較想吃燒肉"),
  );
  assert.equal(played.length, 1);
});

test("VoiceChatPipeline 播音時他人順口搭話不中斷、播完接續回；喊打斷詞則立即插話", async () => {
  const llmInputs: string[] = [];
  const played: string[] = [];
  let releaseFirstPlay: ((ok: boolean) => void) | undefined;
  let playIndex = 0;

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback() {
      releaseFirstPlay?.(false);
      return true;
    },
    playTestTone: () => true,
    playPcmAndWait(_g, pcm, signal) {
      playIndex += 1;
      const text = pcm.toString("utf8");
      if (playIndex === 1) {
        return new Promise<boolean>((resolve) => {
          releaseFirstPlay = (ok) => {
            if (ok) played.push(text);
            resolve(ok);
          };
          signal?.addEventListener("abort", () => resolve(false), { once: true });
        });
      }
      played.push(text);
      return Promise.resolve(true);
    },
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const scripts = ["你覺得這場能贏嗎", "哈哈哈我也覺得", "大肥魚等一下先別說了"];
  let idx = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text) {
        llmInputs.push(text);
        return `回第${llmInputs.length}輪`;
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return scripts[idx++] ?? "";
      },
    },
    tts: {
      name: "fake-tts",
      defaultVoice: "zh-TW-HsiaoYuNeural",
      async synthesizeToPcm48k(text) {
        return Buffer.from(text, "utf8");
      },
    },
    multiSpeakerCoalesceMs: 50,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // 1. NICK 發問，進入第一輪播音中
  const p1 = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(llmInputs.length, 1);

  // 2. 播音進行中，小明順口搭話（未含打斷詞）：不中斷第一輪
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 500,
    endedAt: 800,
  });
  assert.equal(llmInputs.length, 1, "未含打斷詞不應中途打斷正在播音的第一輪");

  // 3. 第一輪正常播完後，應自動接續回應小明剛才那句
  releaseFirstPlay?.(true);
  await p1;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(llmInputs.length, 2);
  assert.match(llmInputs[1] ?? "", /哈哈哈我也覺得/);
  assert.deepEqual(played, ["回第1輪", "回第2輪"]);

  // 4. 再測：明確喊出打斷詞時會立刻中斷正在播音的上一輪
  scripts.push("再問一題", "大肥魚停一下換我");
  idx = 3;
  playIndex = 0; // 讓下一次播音卡在 gate
  const p4 = pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1500,
    endedAt: 1800,
  });
  await new Promise((r) => setTimeout(r, 20));
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1600,
    endedAt: 1900,
  });
  await p4;
  assert.match(llmInputs[llmInputs.length - 1] ?? "", /大肥魚停一下換我/);
});

test("VoiceChatPipeline 另一人持續講話超過聚合上限時，先回已說完的人不無限等待", async () => {
  const llmCalls: string[] = [];
  let activeCount = 1; // 模擬另一個人還在長篇大論

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => activeCount,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text) {
        llmCalls.push(text);
        return "先回你這句";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return "我先問完了";
      },
    },
    tts: null,
    multiSpeakerCoalesceMs: 40,
    onLog: () => undefined,
  });

  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: generateTestTonePcm(300, 0.2),
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  // 當下因為另一個人還在說話，先暫緩等待
  assert.equal(llmCalls.length, 0);

  // 超過 40ms 上限後，即使另一個人還在講話也應自動先回 NICK
  await new Promise((r) => setTimeout(r, 80));
  activeCount = 0;
  assert.equal(llmCalls.length, 1);
  assert.match(llmCalls[0] ?? "", /我先問完了/);
});

test("VoiceChatPipeline 喚醒詞模式保留近 2 分鐘旁聽脈絡，並可由 clearGuildContext 清除", async () => {
  const capturedExtraPrompts: Array<string | undefined> = [];
  let fakeNow = 10_000;
  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    playPcmAndWait: async () => true,
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  const lines = [
    "欸我剛剛抽卡大保底才中",
    "你好非喔哈哈",
    "大肥魚你幫我安慰一下他",
    "這句會被重設清掉",
    "大肥魚嗨",
  ];
  let i = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, _text, _speaker, opts) {
        capturedExtraPrompts.push(opts?.extraSystemPrompt);
        return "拍拍你啦";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return lines[i++] ?? "";
      },
    },
    tts: null,
    wakeWords: ["大肥魚"],
    now: () => fakeNow,
    onLog: () => undefined,
  });

  const pcm = generateTestTonePcm(300, 0.2);
  // 兩句未喊喚醒詞的聊天進入旁聽緩衝，不觸發 LLM
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 100,
    endedAt: 400,
  });
  fakeNow += 2000;
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 500,
    endedAt: 800,
  });
  assert.equal(capturedExtraPrompts.length, 0);

  // 第三句喊到喚醒詞：附帶剛才旁聽背景
  fakeNow += 2000;
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u2",
    speaker: "小明",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 900,
    endedAt: 1200,
  });
  assert.equal(capturedExtraPrompts.length, 1);
  assert.match(capturedExtraPrompts[0] ?? "", /NICK：欸我剛剛抽卡大保底才中/);
  assert.match(capturedExtraPrompts[0] ?? "", /小明：你好非喔哈哈/);

  // 清除後不再殘留舊旁聽
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 1500,
    endedAt: 1800,
  });
  pipeline.clearGuildContext("g1");
  await pipeline.handleSpeechSegment({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: pcm,
    durationMs: 300,
    startedAt: 2000,
    endedAt: 2300,
  });
  assert.equal(capturedExtraPrompts.length, 2);
  assert.equal(capturedExtraPrompts[1], undefined);
});
