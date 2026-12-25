import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError, loadAppConfig, type FishRvcTtsConfig } from "../src/config.js";
import {
  FishRvcTtsProvider,
  TtsQueueFullError,
  buildFishWorkerArgs,
  buildFishWorkerEnv,
  effectiveFishLangRefs,
  fishLangRefPitchWarnings,
  parseReadyInfo,
  prepareFishReferenceFiles,
  sanitizeWorkerError,
  toAsciiSafeJson,
  type PersistentWorkerClient,
  type WorkerResponse,
} from "../src/voice/fish-rvc-tts.js";
import {
  concatPcmSegmentsWithGap,
  segmentMultilingualTts,
  splitTaggedSpeechSentences,
  swapTaiwanParticles,
  toSimplifiedChinese,
} from "../src/voice/multilingual-tts.js";
import { ChatEngine } from "../src/core/chat.js";
import { stripSpeechLanguageTags } from "../src/core/text.js";
import { toTraditionalTaiwan } from "../src/core/traditional.js";
import { VoiceChatPipeline } from "../src/voice/voice-chat.js";
import {
  PCM_BYTES_PER_SECOND,
  generateTestTonePcm,
  type VoiceController,
  type VoiceSegment,
} from "../src/voice/voice.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

const SAMPLE_FISH_RVC_CONFIG: FishRvcTtsConfig = {
  fishPython: "python",
  fishRepo: "fish-repo",
  fishCheckpointDir: "fish-ckpt",
  refAudioPath: "ref.wav",
  refTextPath: "ref.txt",
  langRefs: [],
  twParticles: false,
  rvcEnabled: true,
  rvcPython: "python",
  rvcRepo: "rvc-repo",
  rvcModelPath: "model.pth",
  rvcIndexPath: "model.index",
  rvcSpeakerId: 0,
  rvcIndexRate: 0.25,
  rvcF0Method: "rmvpe",
  rvcRmsMixRate: 0.25,
  rvcProtect: 0.33,
  pitchZh: 0,
  pitchEn: 4,
  pitchJa: 6,
  seed: 42,
  device: "cuda",
  maxPending: 4,
  startupTimeoutMs: 60000,
  warmUpOnStart: false,
  compile: false,
};

test("segmentMultilingualTts 支援中英日與混合語句，保留原文順序並僅對中文做簡體正規化", () => {
  // 1. 純繁體中文 → 僅 ttsText 轉簡體，originalText 保留繁體
  const zh = segmentMultilingualTts("你好，我是大肥魚！今天天氣很好。");
  assert.equal(zh.length, 1);
  assert.equal(zh[0]?.lang, "zh");
  assert.equal(zh[0]?.pitchSemitones, 0);
  assert.equal(zh[0]?.originalText, "你好，我是大肥魚！今天天氣很好。");
  assert.equal(zh[0]?.ttsText, toSimplifiedChinese("你好，我是大肥魚！今天天氣很好。"));
  assert.match(zh[0]!.ttsText, /大肥鱼/);

  // 2. 純英文
  const en = segmentMultilingualTts("Hello, the weather is lovely today.");
  assert.equal(en.length, 1);
  assert.equal(en[0]?.lang, "en");
  assert.equal(en[0]?.pitchSemitones, 4);
  assert.equal(en[0]?.ttsText, "Hello, the weather is lovely today.");

  // 3. 純日文含漢字，不可切開也不可轉簡體
  const ja = segmentMultilingualTts("こんにちは。今日はいい天気ですね。出来事を話しましょう。");
  assert.equal(ja.length, 1);
  assert.equal(ja[0]?.lang, "ja");
  assert.equal(ja[0]?.pitchSemitones, 6);
  assert.equal(ja[0]?.ttsText, "こんにちは。今日はいい天気ですね。出来事を話しましょう。");

  // 4. 三語混合句：依原文順序切出 zh -> en -> ja
  const mixed = segmentMultilingualTts(
    "你好，我是大肥魚。Hello, nice to meet you. こんにちは、よろしくお願いします。",
  );
  assert.deepEqual(
    mixed.map((s) => [s.lang, s.pitchSemitones]),
    [
      ["zh", 0],
      ["en", 4],
      ["ja", 6],
    ],
  );
  assert.match(mixed[0]!.ttsText, /大肥鱼/);
  assert.equal(mixed[1]!.ttsText, "Hello, nice to meet you.");
  assert.equal(mixed[2]!.ttsText, "こんにちは、よろしくお願いします。");

  // 5. 中文夾雜英文縮寫、數字與專名：不應切碎
  const techZh = segmentMultilingualTts("今天用 Discord API 測 RTX 4070 Ti 和 Node.js 24，延遲降低 30%。");
  assert.equal(techZh.length, 1);
  assert.equal(techZh[0]?.lang, "zh");
  assert.match(techZh[0]!.ttsText, /Discord API/);
  assert.match(techZh[0]!.ttsText, /RTX 4070 Ti/);
  assert.match(techZh[0]!.ttsText, /Node\.js 24/);

  // 6. 中文夾雜完整英文長片語：保留原文順序 zh -> en -> zh
  const embeddedEn = segmentMultilingualTts("我跟你說 I'd like to listen to music with you 聽起來超棒。");
  assert.deepEqual(
    embeddedEn.map((s) => s.lang),
    ["zh", "en", "zh"],
  );
  assert.equal(embeddedEn[1]?.ttsText, "I'd like to listen to music with you");

  // 7. 無標點空白分隔之中日混合
  const zhJa = segmentMultilingualTts("早安 おはようございます");
  assert.deepEqual(
    zhJa.map((s) => s.lang),
    ["zh", "ja"],
  );

  // 8. 中文句內無空白直接夾雜日文假名：不可將中文黏進日文段
  const inlineJa = segmentMultilingualTts("會一些啦，日常簡單對話沒問題，像是こんにちは、ありがとう都可以。");
  assert.deepEqual(
    inlineJa.map((s) => [s.lang, s.pitchSemitones]),
    [
      ["zh", 0],
      ["ja", 6],
      ["zh", 0],
    ],
  );
  assert.equal(inlineJa[0]?.ttsText, "会一些啦，日常简单对话没问题，像是");
  assert.equal(inlineJa[1]?.ttsText, "こんにちは、ありがとう");
  assert.equal(inlineJa[2]?.ttsText, "都可以。");

  // 9. 中文句內以引號引用含漢字的日文句：完整保留日文漢字在日文段內
  const quotedJa = segmentMultilingualTts("日文的「今日はいい天気ですね」就是今天天氣很好的意思。");
  assert.deepEqual(
    quotedJa.map((s) => s.lang),
    ["zh", "ja", "zh"],
  );
  assert.equal(quotedJa[1]?.ttsText, "今日はいい天気ですね");

  // 10. 純日文句即使混入繁體舊字體漢字（如「會話」），仍整句判為日文不被誤切去唸中文
  const jaWithTradKanji = segmentMultilingualTts("短い日常會話はバッチリですよ！");
  assert.equal(jaWithTradKanji.length, 1);
  assert.equal(jaWithTradKanji[0]?.lang, "ja");
  assert.equal(jaWithTradKanji[0]?.pitchSemitones, 6);
  assert.equal(jaWithTradKanji[0]?.ttsText, "短い日常會話はバッチリですよ！");

  // 11. 簡轉繁不破壞日文句漢字（例如「会話」「天気」「音楽」「裏話」維持日文新字體，含冒號切分）
  assert.equal(
    toTraditionalTaiwan("我今天学了日语，短い日常会話はバッチリですよ！"),
    "我今天學了日語，短い日常会話はバッチリですよ！",
  );
  assert.equal(
    toTraditionalTaiwan("日文可以这样说：今日はいい天気ですね！実は裏話があるんですよ！"),
    "日文可以這樣說：今日はいい天気ですね！実は裏話があるんですよ！",
  );
  assert.equal(
    toTraditionalTaiwan("日文的「今日はいい天気ですね」就是今天天气很好的意思。"),
    "日文的「今日はいい天気ですね」就是今天天氣很好的意思。",
  );

  // 12. 冒號引入或無引號接在中文引導詞後的含漢字日文：保留完整日文漢字不被切回中文
  const colonJa = segmentMultilingualTts("日文可以這樣說：今日はいい天気ですね！");
  assert.deepEqual(
    colonJa.map((s) => [s.lang, s.ttsText]),
    [
      ["zh", "日文可以这样说："],
      ["ja", "今日はいい天気ですね！"],
    ],
  );

  const introJa = segmentMultilingualTts("或者今日はいい天気ですね喔！");
  assert.deepEqual(
    introJa.map((s) => [s.lang, s.ttsText]),
    [
      ["zh", "或者"],
      ["ja", "今日はいい天気ですね"],
      ["zh", "喔！"],
    ],
  );

  // 13. 含日文常用漢字「裏」的純日文句不被誤判為中文
  const uraJa = segmentMultilingualTts("実は裏話があるんですよ！");
  assert.equal(uraJa.length, 1);
  assert.equal(uraJa[0]?.lang, "ja");
  assert.equal(uraJa[0]?.ttsText, "実は裏話があるんですよ！");
});

test("toAsciiSafeJson 輸出純 ASCII JSON 並完整還原中英日文字，避免 Windows CP950 亂碼", () => {
  const sample = "嗯嗯，会一些基本的日文喔！Hello こんにちは～";
  const encoded = toAsciiSafeJson({ cmd: "synthesize", text: sample });
  assert.match(encoded, /^[\x00-\x7F]+$/);
  const decoded = JSON.parse(encoded) as { cmd: string; text: string };
  assert.equal(decoded.text, sample);
});

test("concatPcmSegmentsWithGap 正確拼接多段 48kHz stereo PCM 並插入停頓與起尾淡入淡出", () => {
  const seg1 = generateTestTonePcm(100, 0.2);
  const seg2 = generateTestTonePcm(100, 0.2);
  const gapMs = 100;
  const gapBytes = Math.floor((gapMs / 1000) * PCM_BYTES_PER_SECOND) & ~3;

  const joined = concatPcmSegmentsWithGap([seg1, seg2], gapMs);
  assert.equal(joined.length, seg1.length + gapBytes + seg2.length);
  assert.equal(joined.length % 4, 0);
  // 起音第一樣本已淡入歸零，中段停頓全為 0
  assert.equal(joined.readInt16LE(0), 0);
  const gapSlice = joined.subarray(seg1.length, seg1.length + gapBytes);
  assert.ok(gapSlice.every((b) => b === 0));
});

test("FishRvcTtsProvider 重用常駐 worker、依語系帶入 B 版音高並正確處理取消與佇列上限", async () => {
  let createCalls = 0;
  const fishCalls: Array<Record<string, unknown>> = [];
  const rvcCalls: Array<Record<string, unknown>> = [];
  let releaseHold: (() => void) | undefined;
  let holdFirstFish = false;
  const heldStarted = Promise.withResolvers<void>();

  const makeProvider = (maxPending: number = 4): FishRvcTtsProvider =>
    new FishRvcTtsProvider({
      config: { ...SAMPLE_FISH_RVC_CONFIG, maxPending },
      timeoutMs: 10000,
      onLog: () => undefined,
      createWorkers: async () => {
        createCalls += 1;
        const fish: PersistentWorkerClient = {
          label: "fish-speech",
          async ensureReady() {
            return { worker: "fish-speech", device: "cuda", loadSeconds: 1.2 };
          },
          async request(payload, _timeoutMs, signal) {
            if (signal?.aborted) throw new DOMException("aborted", "AbortError");
            fishCalls.push(payload);
            if (holdFirstFish) {
              holdFirstFish = false;
              await new Promise<void>((resolve, reject) => {
                releaseHold = resolve;
                heldStarted.resolve();
                signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("aborted", "AbortError")),
                  { once: true },
                );
              });
            }
            const outWav = String(payload.outputWav ?? "");
            if (outWav) await writeFile(outWav, Buffer.from("RIFFfake"));
            return { ok: true, audioSeconds: 0.2, elapsedSeconds: 0.1 } as WorkerResponse;
          },
          async close() {
            // noop
          },
        };
        const rvc: PersistentWorkerClient = {
          label: "rvc",
          async ensureReady() {
            return { worker: "rvc", device: "cuda", loadSeconds: 0.8 };
          },
          async request(payload, _timeoutMs, signal) {
            if (signal?.aborted) throw new DOMException("aborted", "AbortError");
            rvcCalls.push(payload);
            const outPcm = String(payload.outputPcm ?? "");
            if (outPcm) await writeFile(outPcm, generateTestTonePcm(80, 0.2));
            return { ok: true, audioSeconds: 0.08, elapsedSeconds: 0.05 } as WorkerResponse;
          },
          async close() {
            // noop
          },
        };
        return { fish, rvc };
      },
    });

  const provider = makeProvider(2);
  // 1. 連續兩輪呼叫只建立一次常駐 worker bundle
  const pcm1 = await provider.synthesizeToPcm48k("你好。Hello, nice to meet you. こんにちは。");
  assert.ok(pcm1.length > 0 && pcm1.length % 4 === 0);
  const pcm2 = await provider.synthesizeToPcm48k("今天天氣很好");
  assert.ok(pcm2.length > 0);
  assert.equal(createCalls, 1, "應重用常駐 worker，不重複啟動");
  assert.deepEqual(
    rvcCalls.map((c) => c.pitch),
    [0, 4, 6, 0],
  );
  assert.equal(rvcCalls[0]?.indexRate, 0.25);
  assert.equal(rvcCalls[0]?.rmsMixRate, 0.25);
  assert.equal(rvcCalls[0]?.protect, 0.33);
  assert.equal(rvcCalls[0]?.seed, 42);

  // 2. 佇列上限與排隊中取消
  const fishCountBefore = fishCalls.length;
  holdFirstFish = true;
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = provider.synthesizeToPcm48k("第一句卡住中", { signal: ac1.signal });
  await heldStarted.promise;
  const p2 = provider.synthesizeToPcm48k("第二句排隊中", { signal: ac2.signal });

  // 超過 maxPending=2 時拒絕
  await assert.rejects(() => provider.synthesizeToPcm48k("第三句超限"), TtsQueueFullError);

  // 取消排隊中的第二句：不進 worker 且立刻拋 AbortError
  ac2.abort();
  await assert.rejects(p2, (err: unknown) => err instanceof Error && err.name === "AbortError");

  // 取消執行中的第一句
  ac1.abort();
  releaseHold?.();
  await assert.rejects(p1, (err: unknown) => err instanceof Error && err.name === "AbortError");
  assert.equal(fishCalls.length, fishCountBefore + 1, "已取消排隊中的第二句不應進入 Fish Speech");

  await provider.close();
});

test("VoiceChatPipeline 搭配 FishRvcTtsProvider 時，插話立即中止舊合成並只播放最新回覆", async () => {
  const playedLengths: number[] = [];
  let releaseSlowSynth: (() => void) | undefined;
  let synthIdx = 0;
  const oldPcm = generateTestTonePcm(80, 0.2);
  const newPcm = generateTestTonePcm(140, 0.2);
  // 插話必須等舊合成真的卡在 Fish Speech 裡才發生；固定等幾毫秒在 CPU 忙碌時會太早，
  // 變成第二輪卡在沒人放行的合成上，整個測試檔就永遠不結束
  const slowSynthStarted = Promise.withResolvers<void>();

  const provider = new FishRvcTtsProvider({
    config: SAMPLE_FISH_RVC_CONFIG,
    timeoutMs: 10000,
    onLog: () => undefined,
    createWorkers: async () => ({
      fish: {
        label: "fish-speech",
        async ensureReady() {
          return { worker: "fish-speech", device: "cuda" };
        },
        async request(payload, _t, signal) {
          synthIdx += 1;
          if (synthIdx === 1) {
            await new Promise<void>((resolve, reject) => {
              releaseSlowSynth = resolve;
              slowSynthStarted.resolve();
              signal?.addEventListener(
                "abort",
                () => reject(new DOMException("aborted", "AbortError")),
                { once: true },
              );
            });
          }
          await writeFile(String(payload.outputWav), Buffer.from("RIFF"));
          return { ok: true };
        },
        async close() {
          // noop
        },
      },
      rvc: {
        label: "rvc",
        async ensureReady() {
          return { worker: "rvc", device: "cuda" };
        },
        async request(payload, _t, signal) {
          if (signal?.aborted) throw new DOMException("aborted", "AbortError");
          await writeFile(String(payload.outputPcm), synthIdx === 1 ? oldPcm : newPcm);
          return { ok: true };
        },
        async close() {
          // noop
        },
      },
    }),
  });

  const fakeVoice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    async playPcmAndWait(_g, pcm, signal) {
      if (signal?.aborted) return false;
      playedLengths.push(pcm.length);
      return true;
    },
    getStatus: () => null,
    getActiveSpeakerCount: () => 0,
    handleBotVoiceStateUpdate: () => undefined,
    destroyAll: () => undefined,
  };

  let asrTurn = 0;
  const pipeline = new VoiceChatPipeline({
    voice: fakeVoice,
    replier: {
      async reply(_ch, text) {
        return text.includes("新問題") ? "這是最新回答" : "這是舊回答";
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        asrTurn += 1;
        return asrTurn === 1 ? "舊問題" : "新問題";
      },
    },
    tts: provider,
    onLog: () => undefined,
  });

  const makeSeg = (startedAt: number): VoiceSegment => ({
    guildId: "g1",
    channelId: "vc1",
    userId: "u1",
    speaker: "NICK",
    pcm48kStereo: generateTestTonePcm(300, 0.2),
    durationMs: 300,
    startedAt,
    endedAt: startedAt + 300,
  });

  const p1 = pipeline.handleSpeechSegment(makeSeg(100));
  await slowSynthStarted.promise;

  // 在第一輪 Fish Speech 合成中插話第二輪
  const p2 = pipeline.handleSpeechSegment(makeSeg(500));
  releaseSlowSynth?.();
  await Promise.all([p1, p2]);

  assert.equal(playedLengths.length, 1, "被插話中止的舊回答不可繼續播放");
  assert.equal(playedLengths[0], newPcm.length, "應只播放最新回覆的音訊");
  await provider.close();
});

test("sanitizeWorkerError 遮蔽本機絕對路徑，loadAppConfig 正確驗證 fish-rvc 設定", () => {
  const cleaned = sanitizeWorkerError(
    "FileNotFoundError: C:\\example\\workspace\\secret\\model.pth and /home/user/private.wav",
  );
  assert.ok(!cleaned.includes("workspace"));
  assert.ok(!cleaned.includes("/home/user"));
  assert.match(cleaned, /<path>/);

  // 啟用 fish-rvc 但缺必要路徑會拋 ConfigError
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", TTS_PROVIDER: "fish-rvc" }),
    ConfigError,
  );

  // 完整設定可正確載入預設參數
  const cfg = loadAppConfig({
    ...BASE_ENV,
    VOICE_ENABLED: "true",
    TTS_PROVIDER: "fish-rvc",
    TTS_FISH_PYTHON: "vendor/fish-speech/.venv/Scripts/python.exe",
    TTS_FISH_REPO: "vendor/fish-speech/repo",
    TTS_FISH_CHECKPOINT_DIR: "vendor/fish-speech/checkpoints/model",
    TTS_FISH_REF_AUDIO: "vendor/voice/ref/000.wav",
    TTS_FISH_REF_TEXT: "vendor/voice/ref/000.txt",
    TTS_RVC_PYTHON: "vendor/rvc/.venv/Scripts/python.exe",
    TTS_RVC_REPO: "vendor/rvc/repo",
    TTS_RVC_MODEL: "vendor/rvc/weights/sample.pth",
    TTS_RVC_INDEX: "vendor/rvc/indices/sample.index",
  });
  assert.equal(cfg.voice.tts.provider, "fish-rvc");
  assert.equal(cfg.voice.tts.timeoutMs, 45000);
  assert.ok(cfg.voice.tts.fishRvc);
  assert.equal(cfg.voice.tts.fishRvc.rvcIndexRate, 0.25);
  assert.equal(cfg.voice.tts.fishRvc.rvcRmsMixRate, 0.25);
  assert.equal(cfg.voice.tts.fishRvc.rvcProtect, 0.33);
  assert.equal(cfg.voice.tts.fishRvc.rvcF0Method, "rmvpe");
  assert.equal(cfg.voice.tts.fishRvc.pitchZh, 0);
  assert.equal(cfg.voice.tts.fishRvc.pitchEn, 4);
  assert.equal(cfg.voice.tts.fishRvc.pitchJa, 6);
  assert.equal(cfg.voice.tts.fishRvc.seed, 42);
});

test("TTS_FISH_COMPILE 解析：預設關閉、啟用時啟動逾時預設拉到 300000 且不覆蓋明確設定", () => {
  const fishEnv = {
    ...BASE_ENV,
    VOICE_ENABLED: "true",
    TTS_PROVIDER: "fish-rvc",
    TTS_FISH_PYTHON: "vendor/fish-speech/.venv/Scripts/python.exe",
    TTS_FISH_REPO: "vendor/fish-speech/repo",
    TTS_FISH_CHECKPOINT_DIR: "vendor/fish-speech/checkpoints/model",
    TTS_FISH_REF_AUDIO: "vendor/voice/ref/000.wav",
    TTS_FISH_REF_TEXT: "vendor/voice/ref/000.txt",
    TTS_FISH_RVC_ENABLED: "false",
  };

  const off = loadAppConfig(fishEnv).voice.tts.fishRvc;
  assert.ok(off);
  assert.equal(off.compile, false);
  assert.equal(off.startupTimeoutMs, 120000);

  const on = loadAppConfig({ ...fishEnv, TTS_FISH_COMPILE: "true" }).voice.tts.fishRvc;
  assert.ok(on);
  assert.equal(on.compile, true);
  assert.equal(on.startupTimeoutMs, 300000);

  const explicit = loadAppConfig({
    ...fishEnv,
    TTS_FISH_COMPILE: "true",
    TTS_FISH_STARTUP_TIMEOUT_MS: "90000",
  }).voice.tts.fishRvc;
  assert.ok(explicit);
  assert.equal(explicit.compile, true);
  assert.equal(explicit.startupTimeoutMs, 90000);

  const offExplicit = loadAppConfig({
    ...fishEnv,
    TTS_FISH_COMPILE: "false",
    TTS_FISH_STARTUP_TIMEOUT_MS: "60000",
  }).voice.tts.fishRvc;
  assert.ok(offExplicit);
  assert.equal(offExplicit.compile, false);
  assert.equal(offExplicit.startupTimeoutMs, 60000);

  assert.throws(() => loadAppConfig({ ...fishEnv, TTS_FISH_COMPILE: "yes" }), ConfigError);
});

test("buildFishWorkerArgs／buildFishWorkerEnv：僅在 compile 啟用時附加 --compile 與編譯快取目錄，且不覆蓋既有環境變數", () => {
  const baseArgs = [
    "--repo",
    "fish-repo",
    "--checkpoint",
    "fish-ckpt",
    "--ref-audio",
    "ref.wav",
    "--ref-text-file",
    "ref-simplified.txt",
    "--device",
    "cuda",
    "--seed",
    "42",
  ];
  assert.deepEqual(buildFishWorkerArgs(SAMPLE_FISH_RVC_CONFIG, "ref-simplified.txt"), baseArgs);
  const compileCfg: FishRvcTtsConfig = { ...SAMPLE_FISH_RVC_CONFIG, compile: true };
  assert.deepEqual(buildFishWorkerArgs(compileCfg, "ref-simplified.txt"), [
    ...baseArgs,
    "--compile",
  ]);

  assert.deepEqual(buildFishWorkerEnv(SAMPLE_FISH_RVC_CONFIG, {}, "root"), {});
  const extra = buildFishWorkerEnv(compileCfg, {}, "root");
  assert.deepEqual(Object.keys(extra).sort(), ["TORCHINDUCTOR_CACHE_DIR", "TRITON_CACHE_DIR"]);
  assert.match(extra.TORCHINDUCTOR_CACHE_DIR ?? "", /^root[\\/]data[\\/]cache[\\/]fish-compile[\\/]/);
  assert.match(extra.TRITON_CACHE_DIR ?? "", /^root[\\/]data[\\/]cache[\\/]fish-compile[\\/]/);
  assert.notEqual(extra.TORCHINDUCTOR_CACHE_DIR, extra.TRITON_CACHE_DIR);

  // 使用者已自行指定的快取目錄不得被覆蓋
  assert.deepEqual(
    buildFishWorkerEnv(compileCfg, { TORCHINDUCTOR_CACHE_DIR: "custom-inductor" }, "root"),
    { TRITON_CACHE_DIR: extra.TRITON_CACHE_DIR },
  );
  assert.deepEqual(
    buildFishWorkerEnv(
      compileCfg,
      { TORCHINDUCTOR_CACHE_DIR: "custom-inductor", TRITON_CACHE_DIR: "custom-triton" },
      "root",
    ),
    {},
  );
});

test("[ja]/[en] 語系標記優先分段、簡轉繁不破壞日文、且字幕與對話歷史完全剝除標籤", async () => {
  // 1. 極端無標點無引導詞混寫：透過 [ja]...[/ja] 精準鎖定日文段且不被 OpenCC 改成繁體
  const converted = toTraditionalTaiwan("我今天超爱[ja]天気の子[/ja]和[ja]短い日常会話はバッチリですよ！[/ja]");
  assert.equal(converted, "我今天超愛[ja]天気の子[/ja]和[ja]短い日常会話はバッチリですよ！[/ja]");

  const segs = segmentMultilingualTts("我今天超愛[ja]天気の子[/ja]喔！");
  assert.deepEqual(
    segs.map((s) => [s.lang, s.pitchSemitones, s.ttsText]),
    [
      ["zh", 0, "我今天超爱"],
      ["ja", 6, "天気の子"],
      ["zh", 0, "喔！"],
    ],
  );

  // 2. 相鄰兩個 [ja] 塊中間只有頓號時自動合併成一段流暢日文
  const bridged = segmentMultilingualTts(
    "會一些啦，像是[ja]こんにちは[/ja]、[ja]ありがとう[/ja]都可以。",
  );
  assert.deepEqual(
    bridged.map((s) => [s.lang, s.ttsText]),
    [
      ["zh", "会一些啦，像是"],
      ["ja", "こんにちは、ありがとう"],
      ["zh", "都可以。"],
    ],
  );

  // 3. 跨句切分在 [ja]...[/ja] 內部斷開時，自動補回成對標籤且 displayText 乾淨無標籤
  const split = splitTaggedSpeechSentences(
    "[ja]短い日常会話はバッチリですよ！今日はいい天気ですね。[/ja]你可以考考我！",
    45,
  );
  assert.deepEqual(split, [
    {
      displayText: "短い日常会話はバッチリですよ！",
      ttsInput: "[ja]短い日常会話はバッチリですよ！[/ja]",
    },
    {
      displayText: "今日はいい天気ですね。",
      ttsInput: "[ja]今日はいい天気ですね。[/ja]",
    },
    {
      displayText: "你可以考考我！",
      ttsInput: "你可以考考我！",
    },
  ]);

  // 4. ChatEngine：onFormattedReply 拿到保留標籤版本，回傳與歷史完全剝除標籤不外露
  let capturedTagged = "";
  const seenHistoryCalls: string[] = [];
  const engine = new ChatEngine({
    persona: "你是大肥魚。",
    completer: {
      complete: async (messages) => {
        seenHistoryCalls.push(JSON.stringify(messages));
        return "我今天学了[ja]短い日常会話はバッチリですよ！[/ja]還有[en]Nice to meet you![/en]";
      },
    },
    contextTokens: 4096,
    maxOutputTokens: 256,
    historyMaxMessages: 10,
    queueMaxPending: 4,
    formatReply: toTraditionalTaiwan,
  });

  const cleanAnswer = await engine.reply("voice:c1", "說日文", "NICK", {
    onFormattedReply: (formatted) => {
      capturedTagged = formatted;
    },
  });
  assert.equal(
    capturedTagged,
    "我今天學了[ja]短い日常会話はバッチリですよ！[/ja]還有[en]Nice to meet you![/en]",
  );
  assert.equal(cleanAnswer, "我今天學了短い日常会話はバッチリですよ！還有Nice to meet you!");
  assert.equal(stripSpeechLanguageTags(capturedTagged), cleanAnswer);

  // 下一輪送給模型的對話歷史也不得殘留任何 [ja]/[en] 標籤
  await engine.reply("voice:c1", "下一句", "NICK");
  assert.ok(!seenHistoryCalls[1]!.includes("[ja]"));
  assert.ok(!seenHistoryCalls[1]!.includes("[en]"));
});

test("parseReadyInfo 解析 ready 訊息：支援 warmupSeconds、容許缺欄位並忽略型別錯誤欄位", () => {
  assert.deepEqual(
    parseReadyInfo({
      type: "ready",
      worker: "fish-speech",
      device: "cuda",
      sampleRate: 44100,
      loadSeconds: 21.5,
      warmupSeconds: 6.25,
      compiled: true,
      vramAllocatedMb: 3100.4,
    }),
    {
      worker: "fish-speech",
      device: "cuda",
      loadSeconds: 21.5,
      warmupSeconds: 6.25,
      compiled: true,
      vramAllocatedMb: 3100.4,
      sampleRate: 44100,
    },
  );

  // 舊版 worker 沒有 warmupSeconds；略過或失敗時為 0 也要保留
  assert.deepEqual(parseReadyInfo({ type: "ready", device: "cpu", loadSeconds: 9 }), {
    device: "cpu",
    loadSeconds: 9,
  });
  assert.equal(parseReadyInfo({ type: "ready", warmupSeconds: 0 }).warmupSeconds, 0);
  assert.deepEqual(parseReadyInfo({ type: "ready" }), {});
  // compiled 為 false（未啟用或已退回未編譯）也要保留；非布林值忽略
  assert.equal(parseReadyInfo({ type: "ready", compiled: false }).compiled, false);
  assert.equal(parseReadyInfo({ type: "ready", compiled: "true" }).compiled, undefined);

  // 型別錯誤的欄位一律忽略，不得帶入結果
  assert.deepEqual(
    parseReadyInfo({
      type: "ready",
      worker: 1,
      device: null,
      loadSeconds: "21.5",
      warmupSeconds: "6",
      vramAllocatedMb: true,
      sampleRate: { hz: 44100 },
    }),
    {},
  );
});

const FISH_ENV_FOR_LANG_REFS = {
  ...BASE_ENV,
  VOICE_ENABLED: "true",
  TTS_PROVIDER: "fish-rvc",
  TTS_FISH_PYTHON: "vendor/fish-speech/.venv/Scripts/python.exe",
  TTS_FISH_REPO: "vendor/fish-speech/repo",
  TTS_FISH_CHECKPOINT_DIR: "vendor/fish-speech/checkpoints/model",
  TTS_FISH_REF_AUDIO: "vendor/voice/ref/000.wav",
  TTS_FISH_REF_TEXT: "vendor/voice/ref/000.txt",
  TTS_FISH_RVC_ENABLED: "false",
};

test("語言專屬參考設定：選填、須成對、未設定時退回預設，TTS_FISH_TW_PARTICLES 預設關閉", () => {
  // 未設定任何專屬參考：只有預設參考，語氣詞換字關閉
  const base = loadAppConfig(FISH_ENV_FOR_LANG_REFS).voice.tts.fishRvc;
  assert.ok(base);
  assert.deepEqual(base.langRefs, []);
  assert.equal(base.twParticles, false);
  assert.match(base.refAudioPath, /000\.wav$/);
  assert.deepEqual(fishLangRefPitchWarnings(base), []);

  // 只設一半一律拋 ConfigError（zh 與 ja、缺音檔與缺逐字稿都要擋）
  for (const half of [
    { TTS_FISH_REF_AUDIO_ZH: "refs/tw.wav" },
    { TTS_FISH_REF_TEXT_ZH: "refs/tw.txt" },
    { TTS_FISH_REF_AUDIO_JA: "refs/ja.wav" },
    { TTS_FISH_REF_TEXT_JA: "refs/ja.txt" },
  ]) {
    assert.throws(() => loadAppConfig({ ...FISH_ENV_FOR_LANG_REFS, ...half }), ConfigError);
  }

  // 只設 JA：zh 退回預設（不在清單內），預設參考原封不動
  const jaOnly = loadAppConfig({
    ...FISH_ENV_FOR_LANG_REFS,
    TTS_FISH_REF_AUDIO_JA: "refs/ja.wav",
    TTS_FISH_REF_TEXT_JA: "refs/ja.txt",
    TTS_FISH_PITCH_JA: "3",
  }).voice.tts.fishRvc;
  assert.ok(jaOnly);
  assert.deepEqual(
    jaOnly.langRefs.map((r) => [r.lang, r.pitchExplicit]),
    [["ja", true]],
  );
  assert.ok(path.isAbsolute(jaOnly.langRefs[0]!.audioPath));
  assert.match(jaOnly.langRefs[0]!.audioPath, /refs[\\/]ja\.wav$/);
  assert.match(jaOnly.langRefs[0]!.textPath, /refs[\\/]ja\.txt$/);
  assert.equal(jaOnly.refAudioPath, base.refAudioPath);
  assert.equal(jaOnly.refTextPath, base.refTextPath);
  assert.equal(jaOnly.pitchJa, 3);
  assert.deepEqual(fishLangRefPitchWarnings(jaOnly), []);

  // ZH 與 JA 都設、開啟語氣詞換字；沒明確設定 pitch 的語言要有警告，且警告不含任何路徑
  const both = loadAppConfig({
    ...FISH_ENV_FOR_LANG_REFS,
    TTS_FISH_REF_AUDIO_ZH: "refs/tw.wav",
    TTS_FISH_REF_TEXT_ZH: "refs/tw.txt",
    TTS_FISH_REF_AUDIO_JA: "refs/ja.wav",
    TTS_FISH_REF_TEXT_JA: "refs/ja.txt",
    TTS_FISH_PITCH_ZH: "6",
    TTS_FISH_TW_PARTICLES: "true",
  }).voice.tts.fishRvc;
  assert.ok(both);
  assert.deepEqual(
    both.langRefs.map((r) => [r.lang, r.pitchExplicit]),
    [
      ["zh", true],
      ["ja", false],
    ],
  );
  assert.equal(both.twParticles, true);
  assert.equal(both.pitchZh, 6);
  const warnings = fishLangRefPitchWarnings(both);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /TTS_FISH_PITCH_JA/);
  assert.ok(!/refs|\.wav|\.txt/.test(warnings[0]!));

  assert.throws(
    () => loadAppConfig({ ...FISH_ENV_FOR_LANG_REFS, TTS_FISH_TW_PARTICLES: "yes" }),
    ConfigError,
  );

  // 與預設參考路徑完全相同的專屬參考視為重複，不另外載入也不警告
  const dup: FishRvcTtsConfig = {
    ...SAMPLE_FISH_RVC_CONFIG,
    langRefs: [
      { lang: "zh", audioPath: "ref.wav", textPath: "ref.txt", pitchExplicit: false },
      { lang: "ja", audioPath: "ja.wav", textPath: "ja.txt", pitchExplicit: true },
    ],
  };
  assert.deepEqual(
    effectiveFishLangRefs(dup).map((r) => r.lang),
    ["ja"],
  );
  assert.deepEqual(fishLangRefPitchWarnings(dup), []);
});

test("swapTaiwanParticles：喔／欸／句尾囉會換，哈囉、囉嗦、嘍囉等詞彙不換", () => {
  // 以簡體為鍵（實際流程在繁轉簡之後呼叫）
  assert.equal(
    swapTaiwanParticles(toSimplifiedChinese("好喔，那我們等一下再說囉！")),
    "好哦，那我们等一下再说咯！",
  );
  assert.equal(
    swapTaiwanParticles(toSimplifiedChinese("真的假的啦，你也太厲害了吧，欸我跟你說喔。")),
    "真的假的啦，你也太厉害了吧，诶我跟你说哦。",
  );
  // 直接給簡體「啰」「喽」也會換；字串結尾、空白、其他語氣詞之前都算語氣詞位置
  assert.equal(swapTaiwanParticles("走啰"), "走咯");
  assert.equal(swapTaiwanParticles("出发喽 下次见"), "出发咯 下次见");
  assert.equal(swapTaiwanParticles("好啰喔～"), "好咯哦～");
  assert.equal(swapTaiwanParticles("要开始啰！准备好了吗？"), "要开始咯！准备好了吗？");

  // 詞彙內的「啰／喽」一律不換（即使後面緊接標點或位於字串結尾）
  const hello = toSimplifiedChinese("哈囉，你今天也太囉嗦了吧！");
  assert.equal(swapTaiwanParticles(hello), hello);
  assert.equal(swapTaiwanParticles("哈啰"), "哈啰");
  assert.equal(swapTaiwanParticles("哈啰！"), "哈啰！");
  assert.equal(swapTaiwanParticles("别啰唆。"), "别啰唆。");
  assert.equal(swapTaiwanParticles("啰啰嗦嗦"), "啰啰嗦嗦");
  assert.equal(swapTaiwanParticles("啰里啰嗦"), "啰里啰嗦");
  const nagging = toSimplifiedChinese("你真的很囉哩囉嗦欸。");
  assert.equal(swapTaiwanParticles(nagging), nagging.replace("欸", "诶"));
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("囉哩囉嗦")), toSimplifiedChinese("囉哩囉嗦"));
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("哈囉！")), toSimplifiedChinese("哈囉！"));
  // 「哈哈囉」是笑聲後的語氣詞，句尾的囉照換；「哈囉」本身仍不換
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("哈哈囉")), "哈哈咯");
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("那就這樣哈哈囉！")), "那就这样哈哈咯！");
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("哈囉哈囉")), toSimplifiedChinese("哈囉哈囉"));
  // 疊字整串一致替換；夾在句中的（來囉來囉的第一個）不處理
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("好囉囉")), "好咯咯");
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("好囉囉～")), "好咯咯～");
  assert.equal(swapTaiwanParticles("走喽喽！"), "走咯咯！");
  assert.equal(swapTaiwanParticles(toSimplifiedChinese("來囉來囉")), "来啰来咯");
  const minion = toSimplifiedChinese("他只是個小嘍囉。");
  assert.equal(swapTaiwanParticles(minion), minion);
  assert.equal(swapTaiwanParticles("小喽啰"), "小喽啰");
  // 同一句內詞彙不換、句尾語氣詞照換
  assert.equal(swapTaiwanParticles("哈啰，我来啰！"), "哈啰，我来咯！");

  // 不含目標字的文字（含日文與英文）原樣返回
  assert.equal(swapTaiwanParticles("こんにちは、Hello 你好"), "こんにちは、Hello 你好");
  assert.equal(swapTaiwanParticles(""), "");
});

test("segmentMultilingualTts 的語氣詞換字選項：預設關閉且輸出不變，開啟時只改中文段的 ttsText", () => {
  const samples = [
    "好喔，那我們等一下再說囉！",
    "哈囉，你今天也太囉嗦了吧！",
    "日文的早安是[ja]おはようございます[/ja]喔。",
    "[zh]等一下再說喔[/zh]",
    "或者今日はいい天気ですね喔！",
    "Hello, nice to meet you. 你好喔。",
  ];
  // 選項關閉（未傳、傳空物件、明確 false）時輸出與原本完全相同
  for (const sample of samples) {
    const baseline = segmentMultilingualTts(sample);
    assert.deepEqual(segmentMultilingualTts(sample, undefined, undefined, {}), baseline);
    assert.deepEqual(
      segmentMultilingualTts(sample, undefined, undefined, { taiwanParticles: false }),
      baseline,
    );
    // 開啟後分段數、語系、音高與 originalText 都不變（換字發生在分段與語系判定之後）
    const swapped = segmentMultilingualTts(sample, undefined, undefined, { taiwanParticles: true });
    assert.deepEqual(
      swapped.map((s) => [s.lang, s.originalText, s.pitchSemitones]),
      baseline.map((s) => [s.lang, s.originalText, s.pitchSemitones]),
    );
  }
  assert.equal(segmentMultilingualTts(samples[0]!)[0]?.ttsText, "好喔，那我们等一下再说啰！");

  const on = { taiwanParticles: true };
  const plain = segmentMultilingualTts(samples[0]!, undefined, undefined, on);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]?.originalText, "好喔，那我們等一下再說囉！");
  assert.equal(plain[0]?.ttsText, "好哦，那我们等一下再说咯！");

  const wordy = segmentMultilingualTts(samples[1]!, undefined, undefined, on);
  assert.equal(wordy[0]?.ttsText, toSimplifiedChinese(samples[1]!));

  // [zh]…喔[/zh] 標籤段會換
  const taggedZh = segmentMultilingualTts(samples[3]!, undefined, undefined, on);
  assert.deepEqual(
    taggedZh.map((s) => [s.lang, s.ttsText]),
    [["zh", "等一下再说哦"]],
  );

  // 日文段不換（即使被標成 ja 的內容含「喔」），前後的中文段才換
  const mixed = segmentMultilingualTts(samples[2]!, undefined, undefined, on);
  assert.deepEqual(
    mixed.map((s) => [s.lang, s.ttsText]),
    [
      ["zh", "日文的早安是"],
      ["ja", "おはようございます"],
      ["zh", "哦。"],
    ],
  );
  const jaTagged = segmentMultilingualTts("[ja]喔はよう[/ja]好喔", undefined, undefined, on);
  assert.deepEqual(
    jaTagged.map((s) => [s.lang, s.ttsText]),
    [
      ["ja", "喔はよう"],
      ["zh", "好哦"],
    ],
  );
  const enTagged = segmentMultilingualTts("[en]Oh 喔 yes[/en]", undefined, undefined, on);
  assert.deepEqual(
    enTagged.map((s) => [s.lang, s.ttsText]),
    [["en", "Oh 喔 yes"]],
  );
});

test("prepareFishReferenceFiles：逐字稿由 Node 正規化寫入暫存目錄（預設與 ZH 轉簡體、JA 原樣），失敗時清掉暫存目錄", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-test-refs-"));
  try {
    const srcDir = path.join(root, "src");
    const tmpRoot = path.join(root, "tmp");
    await mkdir(srcDir);
    await mkdir(tmpRoot);
    const defaultTxt = path.join(srcDir, "default.txt");
    const zhTxt = path.join(srcDir, "zh.txt");
    const jaTxt = path.join(srcDir, "ja.txt");
    const emptyTxt = path.join(srcDir, "empty.txt");
    const jaOriginal = "今日は朝から天気がよかったので、學校の圖書館へ行きました。會話も樂しかった喔。";
    await writeFile(defaultTxt, "  今天天氣很好，我們去學校喔。\n", "utf8");
    await writeFile(zhTxt, "\n順便繞到公園走一走，心情也跟著變得很輕鬆囉。  ", "utf8");
    await writeFile(jaTxt, `  ${jaOriginal}\n`, "utf8");
    await writeFile(emptyTxt, "  \n", "utf8");

    const cfg: FishRvcTtsConfig = {
      ...SAMPLE_FISH_RVC_CONFIG,
      refAudioPath: path.join(srcDir, "default.wav"),
      refTextPath: defaultTxt,
      twParticles: true,
      langRefs: [
        { lang: "zh", audioPath: path.join(srcDir, "zh.wav"), textPath: zhTxt, pitchExplicit: true },
        { lang: "ja", audioPath: path.join(srcDir, "ja.wav"), textPath: jaTxt, pitchExplicit: true },
      ],
    };
    const prepared = await prepareFishReferenceFiles(cfg, tmpRoot);
    assert.ok(prepared.dir.startsWith(tmpRoot));
    // 預設與 ZH：trim 後轉簡體；即使開了語氣詞換字，參考逐字稿也不換字（喔、啰保留）
    assert.equal(await readFile(prepared.defaultTextFile, "utf8"), "今天天气很好，我们去学校喔。");
    assert.deepEqual(
      prepared.langRefs.map((r) => [r.lang, r.audioPath]),
      [
        ["zh", path.join(srcDir, "zh.wav")],
        ["ja", path.join(srcDir, "ja.wav")],
      ],
    );
    assert.equal(
      await readFile(prepared.langRefs[0]!.textFile, "utf8"),
      "顺便绕到公园走一走，心情也跟着变得很轻松啰。",
    );
    // JA：只 trim，內容逐字不變（不可繁轉簡、不可換語氣詞）
    assert.equal(await readFile(prepared.langRefs[1]!.textFile, "utf8"), jaOriginal);
    assert.notEqual(toSimplifiedChinese(jaOriginal), jaOriginal, "測試前提：此日文逐字稿若被繁轉簡會改變");
    // 暫存檔皆位於同一個暫存目錄，原始檔未被改動
    for (const file of [prepared.defaultTextFile, ...prepared.langRefs.map((r) => r.textFile)]) {
      assert.equal(path.dirname(file), prepared.dir);
    }
    assert.equal(await readFile(jaTxt, "utf8"), `  ${jaOriginal}\n`);

    // worker 參數：預設參考原樣在前，專屬參考以 --lang-ref <語言> <音檔> <逐字稿檔> 附加在最後
    const args = buildFishWorkerArgs(cfg, prepared.defaultTextFile, prepared.langRefs);
    assert.deepEqual(args, [
      ...buildFishWorkerArgs(cfg, prepared.defaultTextFile),
      "--lang-ref",
      "zh",
      path.join(srcDir, "zh.wav"),
      prepared.langRefs[0]!.textFile,
      "--lang-ref",
      "ja",
      path.join(srcDir, "ja.wav"),
      prepared.langRefs[1]!.textFile,
    ]);
    assert.ok(!buildFishWorkerArgs(cfg, prepared.defaultTextFile).includes("--lang-ref"));
    // --compile 在前、--lang-ref 緊接其後
    const compileArgs = buildFishWorkerArgs({ ...cfg, compile: true }, "d.txt", prepared.langRefs);
    const compileIdx = compileArgs.indexOf("--compile");
    assert.ok(compileIdx >= 0);
    assert.equal(compileArgs.indexOf("--lang-ref"), compileIdx + 1);
    await rm(prepared.dir, { recursive: true, force: true });

    // 與預設相同路徑的專屬參考不重複準備
    const dedup = await prepareFishReferenceFiles(
      {
        ...cfg,
        langRefs: [
          { lang: "zh", audioPath: cfg.refAudioPath, textPath: defaultTxt, pitchExplicit: true },
        ],
      },
      tmpRoot,
    );
    assert.deepEqual(dedup.langRefs, []);
    await rm(dedup.dir, { recursive: true, force: true });
    assert.deepEqual(await readdir(tmpRoot), []);

    // 專屬參考逐字稿為空或讀不到：拋錯且不殘留暫存目錄
    await assert.rejects(
      () =>
        prepareFishReferenceFiles(
          {
            ...cfg,
            langRefs: [
              { lang: "ja", audioPath: "ja.wav", textPath: emptyTxt, pitchExplicit: true },
            ],
          },
          tmpRoot,
        ),
      /ja 專屬參考逐字稿檔案為空/,
    );
    await assert.rejects(() =>
      prepareFishReferenceFiles(
        {
          ...cfg,
          langRefs: [
            {
              lang: "zh",
              audioPath: "zh.wav",
              textPath: path.join(srcDir, "missing.txt"),
              pitchExplicit: true,
            },
          ],
        },
        tmpRoot,
      ),
    );
    await assert.rejects(
      () => prepareFishReferenceFiles({ ...cfg, refTextPath: emptyTxt }, tmpRoot),
      /參考逐字稿檔案為空/,
    );
    assert.deepEqual(await readdir(tmpRoot), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("FishRvcTtsProvider 每段請求帶 lang，並依 TTS_FISH_TW_PARTICLES 決定是否換語氣詞", async () => {
  const run = async (
    twParticles: boolean,
    text: string,
    withLangRefs: boolean = true,
  ): Promise<{ fish: Array<Record<string, unknown>>; rvc: Array<Record<string, unknown>>; logs: string[] }> => {
    const fish: Array<Record<string, unknown>> = [];
    const rvc: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    const provider = new FishRvcTtsProvider({
      config: {
        ...SAMPLE_FISH_RVC_CONFIG,
        twParticles,
        pitchZh: 6,
        pitchJa: 3,
        langRefs: withLangRefs
          ? [
              { lang: "zh", audioPath: "tw.wav", textPath: "tw.txt", pitchExplicit: true },
              { lang: "ja", audioPath: "ja.wav", textPath: "ja.txt", pitchExplicit: false },
            ]
          : [],
      },
      timeoutMs: 10000,
      onLog: (message) => logs.push(message),
      createWorkers: async () => ({
        fish: {
          label: "fish-speech",
          async ensureReady() {
            return { worker: "fish-speech", langRefs: ["ja", "zh"] };
          },
          async request(payload) {
            fish.push(payload);
            await writeFile(String(payload.outputWav), Buffer.from("RIFFfake"));
            return { ok: true, elapsedSeconds: 0.1 };
          },
          async close() {
            // noop
          },
        },
        rvc: {
          label: "rvc",
          async ensureReady() {
            return { worker: "rvc" };
          },
          async request(payload) {
            rvc.push(payload);
            await writeFile(String(payload.outputPcm), generateTestTonePcm(60, 0.2));
            return { ok: true, elapsedSeconds: 0.05, audioSeconds: 0.06 };
          },
          async close() {
            // noop
          },
        },
      }),
    });
    await provider.synthesizeToPcm48k(text);
    await provider.close();
    return { fish, rvc, logs };
  };

  const text = "[en]Nice to meet you![/en] 很高興認識你喔，[ja]よろしくお願いします[/ja]。";
  const on = await run(true, text);
  assert.deepEqual(
    on.fish.map((c) => [c.lang, c.text]),
    [
      ["en", "Nice to meet you!"],
      ["zh", "很高兴认识你哦，"],
      ["ja", "よろしくお願いします。"],
    ],
  );
  assert.deepEqual(
    on.rvc.map((c) => c.pitch),
    [4, 6, 3],
  );
  // 沒明確設定 pitch 的專屬參考語言在建立時警告一次，且不含路徑
  const warnings = on.logs.filter((l) => l.includes("警告"));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /TTS_FISH_PITCH_JA/);
  assert.ok(!warnings[0]!.includes("ja.wav"));
  // 分段日誌標示使用的參考（en 無專屬參考 → 預設），不含路徑
  const segLogs = on.logs.filter((l) => l.startsWith("分段["));
  assert.equal(segLogs.length, 3);
  assert.match(segLogs[0]!, /\[en, pitch=\+4, 參考=預設\]/);
  assert.match(segLogs[1]!, /\[zh, pitch=\+6, 參考=zh\]/);
  assert.match(segLogs[2]!, /\[ja, pitch=\+3, 參考=ja\]/);
  assert.ok(on.logs.every((l) => !/\.wav|\.txt/.test(l)));

  // 沒有任何專屬參考時：分段日誌不多印「參考」欄位（與變更前相同），也沒有警告；lang 仍照帶
  const noRefs = await run(false, text, false);
  assert.deepEqual(
    noRefs.fish.map((c) => c.lang),
    ["en", "zh", "ja"],
  );
  assert.ok(noRefs.logs.every((l) => !l.includes("參考") && !l.includes("警告")));
  assert.match(noRefs.logs.find((l) => l.startsWith("分段[1]")) ?? "", /^分段\[1\]\[en, pitch=\+4\] Fish=/);

  // 關閉語氣詞換字：送出的中文段維持原本的簡體正規化結果，lang 仍照帶
  const off = await run(false, text);
  assert.deepEqual(
    off.fish.map((c) => [c.lang, c.text]),
    [
      ["en", "Nice to meet you!"],
      ["zh", "很高兴认识你喔，"],
      ["ja", "よろしくお願いします。"],
    ],
  );
});

test("parseReadyInfo 解析 langRefs：只接受字串陣列", () => {
  assert.deepEqual(parseReadyInfo({ type: "ready", langRefs: ["ja", "zh"] }).langRefs, ["ja", "zh"]);
  assert.deepEqual(parseReadyInfo({ type: "ready", langRefs: [] }).langRefs, []);
  assert.equal(parseReadyInfo({ type: "ready", langRefs: "zh" }).langRefs, undefined);
  assert.equal(parseReadyInfo({ type: "ready", langRefs: ["zh", 1] }).langRefs, undefined);
});

test("FishRvcTtsProvider：worker 還在初始化時 close()，初始化完成後立刻關閉兩個 worker 並清理，不留下行程", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let created = 0;
  let fishClosed = 0;
  let rvcClosed = 0;
  let cleaned = 0;
  let readied = 0;
  const provider = new FishRvcTtsProvider({
    config: SAMPLE_FISH_RVC_CONFIG,
    timeoutMs: 1000,
    onLog: () => undefined,
    createWorkers: async () => {
      created += 1;
      await gate;
      return {
        fish: {
          label: "fish-speech",
          async ensureReady() {
            readied += 1;
            return { worker: "fish-speech" };
          },
          async request() {
            return { ok: true };
          },
          async close() {
            fishClosed += 1;
          },
        },
        rvc: {
          label: "rvc",
          async ensureReady() {
            readied += 1;
            return { worker: "rvc" };
          },
          async request() {
            return { ok: true };
          },
          async close() {
            rvcClosed += 1;
          },
        },
        cleanup: async () => {
          cleaned += 1;
        },
      };
    },
  });

  const warming = provider.warmUp();
  const synth = provider.synthesizeToPcm48k("你好");
  const outcomes = Promise.allSettled([warming, synth]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(created, 1, "初始化已經開始");

  // close() 當下 bundle 還沒建立，拿不到 worker
  await provider.close();
  assert.deepEqual([fishClosed, rvcClosed, cleaned], [0, 0, 0]);

  release();
  const [warmResult, synthResult] = await outcomes;
  assert.equal(warmResult.status, "rejected");
  assert.match(String((warmResult as PromiseRejectedResult).reason), /已關閉/);
  assert.equal(synthResult.status, "rejected");
  assert.deepEqual([fishClosed, rvcClosed, cleaned], [1, 1, 1], "晚到的 worker 必須被關閉、暫存檔必須被清理");
  assert.equal(readied, 0, "已關閉後不得再使用晚到的 worker");

  // 關閉後不會再建立新的 worker
  await provider.warmUp();
  await assert.rejects(() => provider.synthesizeToPcm48k("你好"), /已關閉/);
  assert.equal(created, 1);
});
