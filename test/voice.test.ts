import assert from "node:assert/strict";
import test from "node:test";
import { MessageFlags, type VoiceBasedChannel } from "discord.js";
import {
  OpenAiAsrProvider,
  cleanTranscriptText,
  downsample48kStereoTo16kMonoFloat32,
  encodePcm16kMonoWav,
  isSilenceOrNoise,
} from "../src/asr.js";
import type { Replier } from "../src/chat.js";
import { ConfigError, loadAppConfig } from "../src/config.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord.js";
import { OpenAiTtsProvider, splitSpeechSentences } from "../src/tts.js";
import { VoiceChatPipeline, matchWakeWord } from "../src/voice-chat.js";
import {
  PCM_BYTES_PER_SECOND,
  PcmSegmentCollector,
  generateTestTonePcm,
  type VoiceController,
  type VoiceGuildStatus,
  type VoiceSegment,
} from "../src/voice.js";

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

test("handleSlashCommand 處理 /join、/leave、/stop、/voice-test（白名單與 Ephemeral 強制隔離）", async () => {
  const allowed = new Set(["111111111111111111"]);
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
