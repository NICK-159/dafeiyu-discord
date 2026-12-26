import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigError, PROJECT_ROOT, loadAppConfig, type GptSovitsTtsConfig } from "../src/config.js";
import {
  NdjsonPythonWorker,
  TtsQueueFullError,
  parseReadyInfo,
  type PersistentWorkerClient,
  type WorkerResponse,
} from "../src/voice/fish-rvc-tts.js";
import {
  DEFAULT_GSV_READINGS_RELATIVE_PATH,
  GptSovitsTtsProvider,
  buildGptSovitsWorkerArgs,
  loadGsvReadingsFile,
  parseGsvReadings,
  resolveGsvReadingsPath,
} from "../src/voice/gpt-sovits-tts.js";
import {
  SPEECH_LANG_TAG_PROMPT_SECTION,
  segmentMultilingualTts,
  splitTaggedSpeechSentences,
  toSimplifiedChinese,
} from "../src/voice/multilingual-tts.js";
import { EdgeTtsProvider, createTtsProvider, type TtsProvider } from "../src/voice/tts.js";
import { VoiceChatPipeline } from "../src/voice/voice-chat.js";
import {
  generateTestTonePcm,
  type VoiceController,
  type VoiceSegment,
} from "../src/voice/voice.js";

const BASE_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
};

const GSV_ENV = {
  ...BASE_ENV,
  VOICE_ENABLED: "true",
  TTS_PROVIDER: "gpt-sovits",
  TTS_GSV_PYTHON: "vendor/gpt-sovits/.venv/Scripts/python.exe",
  TTS_GSV_REPO: "vendor/gpt-sovits/repo",
  TTS_GSV_REF_AUDIO: "vendor/voice/ref.wav",
  TTS_GSV_REF_TEXT: "vendor/voice/ref.txt",
};

const SAMPLE_GSV_CONFIG: GptSovitsTtsConfig = {
  python: "python",
  repo: "gsv-repo",
  version: "v2ProPlus",
  refAudioPath: "ref.wav",
  refTextPath: "ref.txt",
  refLang: "zh",
  readingsPath: undefined,
  device: "cuda",
  seed: 42,
  speed: 1,
  emotions: [],
  mixedLang: "segments",
  targetRms: 0.1,
  maxPending: 4,
  startupTimeoutMs: 60000,
  warmUpOnStart: false,
};

/** 中日混合句：官方 auto 模式會把句尾「喔。」併進日文段而漏念，這裡必須切成 zh／ja／zh。 */
const MIXED_ZH_JA = "日文的早安是[ja]おはようございます[/ja]喔。";

const isAbortError = (err: unknown): boolean => err instanceof Error && err.name === "AbortError";

test("TTS_PROVIDER=gpt-sovits 設定解析：必要項、預設值、路徑解析與範圍檢查", () => {
  // 必要項逐一缺漏都要拋 ConfigError，且訊息指出缺的是哪一項
  for (const name of [
    "TTS_GSV_PYTHON",
    "TTS_GSV_REPO",
    "TTS_GSV_REF_AUDIO",
    "TTS_GSV_REF_TEXT",
  ] as const) {
    const env: Record<string, string> = { ...GSV_ENV };
    delete env[name];
    assert.throws(
      () => loadAppConfig(env),
      (err: unknown) => err instanceof ConfigError && err.message.includes(name),
      `缺 ${name} 應拋 ConfigError`,
    );
  }

  const cfg = loadAppConfig(GSV_ENV);
  assert.equal(cfg.voice.tts.provider, "gpt-sovits");
  assert.equal(cfg.voice.tts.timeoutMs, 45000);
  assert.equal(cfg.voice.tts.fishRvc, undefined);
  const gsv = cfg.voice.tts.gptSovits;
  assert.ok(gsv);
  // 相對路徑一律以專案根目錄解析成絕對路徑
  assert.equal(gsv.python, path.resolve(PROJECT_ROOT, "vendor/gpt-sovits/.venv/Scripts/python.exe"));
  assert.equal(gsv.repo, path.resolve(PROJECT_ROOT, "vendor/gpt-sovits/repo"));
  assert.equal(gsv.refAudioPath, path.resolve(PROJECT_ROOT, "vendor/voice/ref.wav"));
  assert.equal(gsv.refTextPath, path.resolve(PROJECT_ROOT, "vendor/voice/ref.txt"));
  // 預設值
  assert.equal(gsv.version, "v2ProPlus");
  assert.equal(gsv.refLang, "zh");
  assert.equal(gsv.readingsPath, undefined);
  assert.equal(gsv.device, "cuda");
  assert.equal(gsv.seed, 42);
  assert.equal(gsv.speed, 1);
  assert.equal(gsv.topK, 15);
  assert.equal(gsv.topP, 1);
  assert.equal(gsv.temperature, 1);
  assert.equal(gsv.repetitionPenalty, 1.35);
  assert.equal(gsv.clarityEq, 0);
  assert.equal(gsv.clarityEqProfile, "v1");
  assert.equal(gsv.targetRms, 0.1);
  assert.equal(gsv.maxPending, 6);
  assert.equal(gsv.startupTimeoutMs, 120000);
  assert.equal(gsv.warmUpOnStart, false);

  // 明確設定
  const custom = loadAppConfig({
    ...GSV_ENV,
    TTS_GSV_VERSION: "v2Pro",
    TTS_GSV_REF_LANG: "JA",
    TTS_GSV_READINGS: "data/my-readings.json",
    TTS_GSV_DEVICE: "cpu",
    TTS_GSV_SEED: "7",
    TTS_GSV_SPEED: "1.15",
    TTS_GSV_TOP_K: "8",
    TTS_GSV_TOP_P: "0.8",
    TTS_GSV_TEMPERATURE: "0.7",
    TTS_GSV_REPETITION_PENALTY: "1.2",
    TTS_GSV_CLARITY_EQ: "0.75",
    TTS_GSV_CLARITY_EQ_PROFILE: "claude",
    TTS_GSV_TARGET_RMS: "0",
    TTS_GSV_MAX_PENDING: "3",
    TTS_GSV_STARTUP_TIMEOUT_MS: "200000",
    TTS_GSV_WARMUP: "true",
    TTS_TIMEOUT_MS: "30000",
  }).voice.tts;
  assert.equal(custom.timeoutMs, 30000);
  assert.deepEqual(
    { ...custom.gptSovits, python: "", repo: "", refAudioPath: "", refTextPath: "" },
    {
      python: "",
      repo: "",
      version: "v2Pro",
      refAudioPath: "",
      refTextPath: "",
      refLang: "ja",
      readingsPath: path.resolve(PROJECT_ROOT, "data/my-readings.json"),
      device: "cpu",
      seed: 7,
      speed: 1.15,
      topK: 8,
      topP: 0.8,
      temperature: 0.7,
      repetitionPenalty: 1.2,
      clarityEq: 0.75,
      clarityEqProfile: "claude",
      emotions: [],
      mixedLang: "single",
      pauseRepair: true,
      targetRms: 0,
      maxPending: 3,
      startupTimeoutMs: 200000,
      warmUpOnStart: true,
    },
  );

  // 範圍與列舉檢查
  for (const bad of [
    { TTS_GSV_VERSION: "v2proplus" },
    { TTS_GSV_VERSION: "v9" },
    { TTS_GSV_REF_LANG: "ko" },
    { TTS_GSV_DEVICE: "gpu" },
    { TTS_GSV_SPEED: "3" },
    { TTS_GSV_SPEED: "fast" },
    { TTS_GSV_TOP_K: "0" },
    { TTS_GSV_TOP_K: "101" },
    { TTS_GSV_TOP_P: "0.01" },
    { TTS_GSV_TOP_P: "1.5" },
    { TTS_GSV_TEMPERATURE: "0" },
    { TTS_GSV_TEMPERATURE: "2.5" },
    { TTS_GSV_REPETITION_PENALTY: "0.9" },
    { TTS_GSV_REPETITION_PENALTY: "2.5" },
    { TTS_GSV_CLARITY_EQ: "1.2" },
    { TTS_GSV_CLARITY_EQ: "high" },
    { TTS_GSV_CLARITY_EQ_PROFILE: "unknown" },
    { TTS_GSV_TARGET_RMS: "0.9" },
    { TTS_GSV_MAX_PENDING: "0" },
    { TTS_GSV_WARMUP: "yes" },
    { TTS_GSV_PAUSE_REPAIR: "yes" },
  ]) {
    assert.throws(() => loadAppConfig({ ...GSV_ENV, ...bad }), ConfigError, JSON.stringify(bad));
  }
});

test("provider 不是 gpt-sovits 時不要求也不解析 TTS_GSV_* 設定", () => {
  // 預設 edge、openai、none：完全沒有 TTS_GSV_* 也能載入，且 gptSovits 為 undefined
  for (const env of [
    { ...BASE_ENV, VOICE_ENABLED: "true" },
    { ...BASE_ENV, VOICE_ENABLED: "true", TTS_PROVIDER: "none" },
    {
      ...BASE_ENV,
      VOICE_ENABLED: "true",
      TTS_PROVIDER: "openai",
      TTS_API_URL: "http://127.0.0.1:9880/v1/audio/speech",
      TTS_MODEL: "tts-1",
    },
  ]) {
    const tts = loadAppConfig(env).voice.tts;
    assert.equal(tts.gptSovits, undefined);
    assert.equal(tts.timeoutMs, 15000);
  }
  // 其他 provider 下，就算 TTS_GSV_* 填了不合法的值也不檢查
  const edge = loadAppConfig({
    ...BASE_ENV,
    VOICE_ENABLED: "true",
    TTS_PROVIDER: "edge",
    TTS_GSV_VERSION: "不存在的版本",
    TTS_GSV_SPEED: "abc",
  });
  assert.equal(edge.voice.tts.gptSovits, undefined);
  // 語音功能整體關閉時，gpt-sovits 缺路徑不擋啟動（與 fish-rvc 一致）
  const disabled = loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "false", TTS_PROVIDER: "gpt-sovits" });
  assert.equal(disabled.voice.tts.provider, "gpt-sovits");
  assert.equal(disabled.voice.tts.gptSovits, undefined);
  // fish-rvc 缺路徑的既有檢查不受影響
  assert.throws(
    () => loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true", TTS_PROVIDER: "fish-rvc" }),
    ConfigError,
  );
});

test("createTtsProvider 建立 GptSovitsTtsProvider；能力旗標只在多語 Provider 上", async () => {
  const cfg = loadAppConfig(GSV_ENV);
  const provider = createTtsProvider(cfg.voice.tts);
  assert.ok(provider instanceof GptSovitsTtsProvider);
  assert.equal(provider.name, "gpt-sovits");
  assert.equal(provider.speechLangTags, true);
  assert.ok(provider.previewLabel);
  await provider.close?.();

  const edge: TtsProvider | null = createTtsProvider(
    loadAppConfig({ ...BASE_ENV, VOICE_ENABLED: "true" }).voice.tts,
  );
  assert.ok(edge instanceof EdgeTtsProvider);
  assert.equal((edge as TtsProvider).speechLangTags, undefined);
  assert.equal((edge as TtsProvider).previewLabel, undefined);

  assert.throws(
    () => createTtsProvider({ ...cfg.voice.tts, gptSovits: undefined }),
    /gpt-sovits 缺少必要路徑設定/,
  );
});

test("中日混合句迴歸：句尾「喔」必須留在 zh 段，切成 zh／ja／zh 三段", () => {
  const segments = segmentMultilingualTts(MIXED_ZH_JA, { zh: 0, en: 0, ja: 0 }, undefined, {
    simplifyChinese: false,
  });
  assert.deepEqual(
    segments.map((s) => [s.lang, s.ttsText]),
    [
      ["zh", "日文的早安是"],
      ["ja", "おはようございます"],
      ["zh", "喔。"],
    ],
  );

  // 語音聊天實際路徑：先切短句（保留標記）再分段，結果相同
  const sentences = splitTaggedSpeechSentences(MIXED_ZH_JA, 45);
  assert.equal(sentences.length, 1);
  assert.equal(sentences[0]?.displayText, "日文的早安是おはようございます喔。");
  assert.deepEqual(
    segmentMultilingualTts(sentences[0]!.ttsInput).map((s) => s.lang),
    ["zh", "ja", "zh"],
  );

  // 沒有標記時由規則保底，「喔」同樣不可併進日文段
  const untagged = segmentMultilingualTts("日文的早安是おはようございます喔。");
  assert.deepEqual(
    untagged.map((s) => s.lang),
    ["zh", "ja", "zh"],
  );
  assert.match(untagged[2]!.originalText, /喔/);
});

test("segmentMultilingualTts 的 simplifyChinese 選項：預設仍轉簡體，關閉時中文段原樣保留繁體", () => {
  const text = "垃圾要記得拿去丟，欸我跟你說喔。";
  const byDefault = segmentMultilingualTts(text);
  assert.equal(byDefault[0]?.ttsText, toSimplifiedChinese(text));
  assert.notEqual(byDefault[0]?.ttsText, text);
  const kept = segmentMultilingualTts(text, undefined, undefined, { simplifyChinese: false });
  assert.equal(kept[0]?.ttsText, text);
  assert.equal(kept[0]?.originalText, text);
});

test("GptSovitsTtsProvider 重用常駐 worker，逐段帶明確語言依序送出，並處理取消與佇列上限", async () => {
  let createCalls = 0;
  let cleanupCalls = 0;
  let closeCalls = 0;
  const calls: Array<Record<string, unknown>> = [];
  const timeouts: number[] = [];
  let releaseHold: (() => void) | undefined;
  let holdNext = false;
  // 等第一句真的卡在 worker 裡才排下一句；固定等幾毫秒在 CPU 忙碌時會太早
  const held = Promise.withResolvers<void>();

  const provider = new GptSovitsTtsProvider({
    config: { ...SAMPLE_GSV_CONFIG, maxPending: 2, seed: 7, speed: 1.1, targetRms: 0.08 },
    timeoutMs: 12345,
    onLog: () => undefined,
    createWorker: async () => {
      createCalls += 1;
      const worker: PersistentWorkerClient = {
        label: "gpt-sovits",
        async ensureReady() {
          return { worker: "gpt-sovits", device: "cuda", loadSeconds: 1 };
        },
        async request(payload, timeoutMs, signal) {
          if (signal?.aborted) throw new DOMException("aborted", "AbortError");
          calls.push(payload);
          timeouts.push(timeoutMs);
          if (holdNext) {
            holdNext = false;
            await new Promise<void>((resolve, reject) => {
              releaseHold = resolve;
              held.resolve();
              signal?.addEventListener(
                "abort",
                () => reject(new DOMException("aborted", "AbortError")),
                { once: true },
              );
            });
          }
          await writeFile(String(payload.outputPcm), generateTestTonePcm(80, 0.2));
          return { ok: true, audioSeconds: 0.08, elapsedSeconds: 0.05, vramPeakMb: 1750 } as WorkerResponse;
        },
        async close() {
          closeCalls += 1;
        },
      };
      return {
        worker,
        cleanup: async () => {
          cleanupCalls += 1;
        },
      };
    },
  });

  // 1. 中日混合句：zh／ja／zh 三段依序送出，句尾「喔」在 zh 段，中文維持繁體原文
  const pcm1 = await provider.synthesizeToPcm48k(MIXED_ZH_JA);
  assert.ok(pcm1.length > 0 && pcm1.length % 4 === 0);
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text]),
    [
      ["zh", "日文的早安是"],
      ["ja", "おはようございます"],
      ["zh", "喔。"],
    ],
  );
  for (const call of calls) {
    assert.equal(call.cmd, "synthesize");
    assert.equal(call.seed, 7);
    assert.equal(call.speed, 1.1);
    assert.equal(call.targetRms, 0.08);
    assert.match(String(call.outputPcm), /seg_\d+_out\.pcm$/);
    assert.ok(!("pitch" in call), "GPT-SoVITS 不經 RVC，不帶音高偏移");
  }
  assert.deepEqual(timeouts, [12345, 12345, 12345]);
  // 三段之間各插入停頓，總長度大於三段原始 PCM 相加
  assert.ok(pcm1.length > generateTestTonePcm(80, 0.2).length * 3);

  // 2. 三語混合與繁體原文：en／ja 各自成段，中文不轉簡體、不換語氣詞
  calls.length = 0;
  await provider.synthesizeToPcm48k(
    "[en]Nice to meet you![/en] 很高興認識你，欸我跟你說喔，[ja]よろしくお願いします[/ja]。",
  );
  assert.deepEqual(
    calls.map((c) => c.lang),
    ["en", "zh", "ja"],
  );
  assert.equal(calls[0]?.text, "Nice to meet you!");
  assert.equal(calls[1]?.text, "很高興認識你，欸我跟你說喔，");
  assert.match(String(calls[2]?.text), /^よろしくお願いします/);
  assert.equal(createCalls, 1, "應重用常駐 worker，不重複啟動");

  // 沒有可念內容時不進 worker
  calls.length = 0;
  assert.equal((await provider.synthesizeToPcm48k("……！？")).length, 0);
  assert.equal(calls.length, 0);

  // 3. 佇列上限與取消
  holdNext = true;
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const p1 = provider.synthesizeToPcm48k("第一句卡住中", { signal: ac1.signal });
  await held.promise;
  const p2 = provider.synthesizeToPcm48k("第二句排隊中", { signal: ac2.signal });
  // 超過 maxPending=2 時拒絕
  await assert.rejects(() => provider.synthesizeToPcm48k("第三句超限"), TtsQueueFullError);
  // 取消排隊中的第二句：不進 worker 且立刻拋 AbortError
  ac2.abort();
  await assert.rejects(p2, isAbortError);
  // 取消執行中的第一句
  ac1.abort();
  releaseHold?.();
  await assert.rejects(p1, isAbortError);
  assert.deepEqual(
    calls.map((c) => c.text),
    ["第一句卡住中"],
    "已取消排隊中的第二句不應進入 worker",
  );
  // 已中止的 signal 直接拒絕
  await assert.rejects(
    () => provider.synthesizeToPcm48k("不會送出", { signal: AbortSignal.abort() }),
    isAbortError,
  );

  // 4. 取消之後下一個請求照常完成（佇列沒有卡住）
  calls.length = 0;
  const pcmAfter = await provider.synthesizeToPcm48k("取消後的下一句");
  assert.ok(pcmAfter.length > 0);
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text]),
    [["zh", "取消後的下一句"]],
  );

  // 5. warmUp 與 close
  await provider.warmUp();
  await provider.close();
  assert.equal(closeCalls, 1);
  assert.equal(cleanupCalls, 1);
  await assert.rejects(() => provider.synthesizeToPcm48k("關閉後"), /已關閉/);
});

/** 以 Node 腳本冒充 Python worker：照同一套 NDJSON 協議回應，文字含「卡住」時永不回應。 */
const FAKE_WORKER_SOURCE = `
const fs = require("node:fs");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
send({ type: "ready", worker: "gpt-sovits", device: "cpu", loadSeconds: 0.01, warmupSeconds: 0, vramAllocatedMb: 0, vramPeakMb: 12.5 });
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.cmd === "shutdown") process.exit(0);
    if (msg.cmd !== "synthesize") continue;
    if (String(msg.text).includes("卡住")) continue;
    if (String(msg.text).includes("壞掉")) {
      send({ id: msg.id, ok: false, error: "FileNotFoundError: C:\\\\secret\\\\place\\\\model.pth" });
      continue;
    }
    fs.writeFileSync(msg.outputPcm, Buffer.alloc(19200, 1));
    send({ id: msg.id, ok: true, lang: msg.lang, audioSeconds: 0.1, elapsedSeconds: 0.01, vramPeakMb: 12.5 });
  }
});
process.stdin.on("end", () => process.exit(0));
`;

test("GptSovitsTtsProvider 逾時：單段推論逾時拋 TimeoutError 並重設 worker，下一個請求自動恢復", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-gsv-test-"));
  const script = path.join(dir, "fake-worker.cjs");
  await writeFile(script, FAKE_WORKER_SOURCE, "utf8");
  const logs: string[] = [];
  let created = 0;
  const provider = new GptSovitsTtsProvider({
    config: SAMPLE_GSV_CONFIG,
    timeoutMs: 400,
    onLog: (message) => logs.push(message),
    createWorker: async () => {
      created += 1;
      return {
        worker: new NdjsonPythonWorker("gpt-sovits", process.execPath, script, [], 10000, (m) =>
          logs.push(m),
        ),
      };
    },
  });
  try {
    const ok = await provider.synthesizeToPcm48k("正常的一句");
    assert.equal(ok.length, 19200);

    await assert.rejects(
      () => provider.synthesizeToPcm48k("這句會卡住"),
      (err: unknown) => err instanceof Error && err.name === "TimeoutError" && /逾時/.test(err.message),
    );

    // 逾時後 worker 被重設；下一個請求會重新啟動同一個常駐 worker 並正常完成
    const recovered = await provider.synthesizeToPcm48k("恢復後的一句");
    assert.equal(recovered.length, 19200);
    assert.equal(created, 1);
    assert.equal(logs.filter((line) => line.includes("模型已常駐就緒")).length, 2);
    assert.ok(logs.some((line) => line.includes("載入與預熱尖峰：12.5 MB")));
    assert.ok(logs.some((line) => /分段\[1\]\[zh\].*顯存尖峰=12\.5 MB/.test(line)));

    // worker 回報的錯誤不得帶出本機路徑
    await assert.rejects(
      () => provider.synthesizeToPcm48k("這句壞掉"),
      (err: unknown) =>
        err instanceof Error && /<path>/.test(err.message) && !err.message.includes("secret"),
    );
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("buildGptSovitsWorkerArgs 與 parseReadyInfo：參數完整且保留顯存尖峰欄位", () => {
  assert.ok(buildGptSovitsWorkerArgs({ ...SAMPLE_GSV_CONFIG, pauseRepair: false }, "r", "w").includes("--no-pause-repair"));
  const tunedArgs = buildGptSovitsWorkerArgs(
    {
      ...SAMPLE_GSV_CONFIG,
      topK: 8,
      topP: 0.8,
      temperature: 0.7,
      repetitionPenalty: 1.25,
      clarityEq: 0.8,
      clarityEqProfile: "claude",
    },
    "r",
    "w",
  );
  for (const pair of [
    ["--top-k", "8"],
    ["--top-p", "0.8"],
    ["--temperature", "0.7"],
    ["--repetition-penalty", "1.25"],
    ["--clarity-eq", "0.8"],
    ["--clarity-eq-profile", "claude"],
  ]) {
    const idx = tunedArgs.indexOf(pair[0]!);
    assert.ok(idx >= 0 && tunedArgs[idx + 1] === pair[1], `應帶入 ${pair.join(" ")}`);
  }
  const args = buildGptSovitsWorkerArgs(
    { ...SAMPLE_GSV_CONFIG, speed: 1.2, targetRms: 0.08, refLang: "ja", device: "cpu", seed: 9 },
    "readings.json",
    "work",
  );
  assert.deepEqual(args, [
    "--repo",
    "gsv-repo",
    "--version",
    "v2ProPlus",
    "--ref-audio",
    "ref.wav",
    "--ref-text-file",
    "ref.txt",
    "--ref-lang",
    "ja",
    "--readings",
    "readings.json",
    "--work-dir",
    "work",
    "--device",
    "cpu",
    "--seed",
    "9",
    "--speed",
    "1.2",
    "--target-rms",
    "0.08",
  ]);

  assert.deepEqual(parseReadyInfo({ type: "ready", worker: "gpt-sovits", vramPeakMb: 3743.2 }), {
    worker: "gpt-sovits",
    vramPeakMb: 3743.2,
  });
  assert.deepEqual(parseReadyInfo({ type: "ready", vramPeakMb: "big" }), {});

  // 未設定 TTS_GSV_READINGS 時使用內建預設表
  assert.equal(
    resolveGsvReadingsPath(SAMPLE_GSV_CONFIG, "root"),
    path.join("root", DEFAULT_GSV_READINGS_RELATIVE_PATH),
  );
  assert.equal(
    resolveGsvReadingsPath({ ...SAMPLE_GSV_CONFIG, readingsPath: "mine.json" }, "root"),
    "mine.json",
  );
});

test("內建讀音表檔案：UTF-8、格式正確，且含已驗證的台灣讀音條目", async () => {
  const filePath = path.join(PROJECT_ROOT, DEFAULT_GSV_READINGS_RELATIVE_PATH);
  const raw = await readFile(filePath);
  assert.notEqual(raw[0], 0xef, "不應帶 BOM");
  assert.equal(Buffer.from(raw.toString("utf8"), "utf8").equals(raw), true, "必須是合法的 UTF-8");
  const json = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  assert.equal(json.format, "dafeiyu-gsv-readings");
  assert.ok(Array.isArray(json["說明"]) && (json["說明"] as unknown[]).length > 0, "檔案內要有使用說明");
  assert.match((json["說明"] as string[]).join("\n"), /--probe/, "說明要寫怎麼驗證");

  const readings = await loadGsvReadingsFile(filePath);
  assert.deepEqual(readings.words["垃圾"], ["le4", "se4"]);
  assert.equal(readings.chars["垃"], "le4");
  assert.equal(readings.chars["圾"], "se4");
  assert.equal(readings.chars["欸"], "ei4");
  // 「和」只在原本會念 he2 時才改成 han4，保留 和麵（huo2）、和了（hu2）等已判對的破音
  assert.deepEqual(readings.standalone["和"], { reading: ["han4"], onlyIf: ["he2"] });
  assert.ok(!("和" in readings.chars), "「和」只能是單獨成詞時才覆寫，不可放進 chars");
  // 應該念 he2 的詞固定在 words，避免被斷成「和／好」「和／牛」後誤套 han4
  assert.deepEqual(readings.words["和好"], ["he2", "hao3"]);
  assert.deepEqual(readings.words["和牛"], ["he2", "niu2"]);
  assert.deepEqual(readings.noNeutralTone, ["朋友"]);
  assert.equal(readings.rewriteCompounds, true);
  assert.equal(json.rewriteCompounds, true, "內建表要明寫 rewriteCompounds，讓使用者知道有這個開關");
  assert.match((json["說明"] as string[]).join("\n"), /rewriteCompounds/, "說明要寫怎麼關閉複合詞改寫");
  assert.match((json["說明"] as string[]).join("\n"), /多音詞/, "說明要提醒多音詞可能誤改複合詞");
});

test("parseGsvReadings／loadGsvReadingsFile：格式錯誤時明確報錯且不外洩完整路徑", async () => {
  const ok = parseGsvReadings({
    version: 1,
    words: { 垃圾: "le4  se4" },
    chars: { 欸: "ei4" },
    // standalone 三種寫法：拼音字串（一律改）、只有 reading 的物件、帶 onlyIf 條件的物件
    standalone: {
      和: { reading: "han4", onlyIf: "he2" },
      還有: "hai2 you3",
      還: { reading: "hai2" },
    },
    noNeutralTone: ["朋友"],
    rewriteCompounds: false,
  });
  assert.deepEqual(ok, {
    words: { 垃圾: ["le4", "se4"] },
    chars: { 欸: "ei4" },
    standalone: {
      和: { reading: ["han4"], onlyIf: ["he2"] },
      還有: { reading: ["hai2", "you3"] },
      還: { reading: ["hai2"] },
    },
    noNeutralTone: ["朋友"],
    rewriteCompounds: false,
  });
  // 各區塊都可省略；複合詞改寫預設開啟
  assert.deepEqual(parseGsvReadings({ version: 1 }), {
    words: {},
    chars: {},
    standalone: {},
    noNeutralTone: [],
    rewriteCompounds: true,
  });

  const bad: Array<[unknown, RegExp]> = [
    [[], /最外層必須是 JSON 物件/],
    [{ words: {} }, /version 必須是 1/],
    [{ version: 2 }, /version 必須是 1/],
    [{ version: 1, format: "other" }, /format 必須是/],
    [{ version: 1, word: {} }, /不認得的欄位：word/],
    [{ version: 1, words: [] }, /words 必須是物件/],
    [{ version: 1, words: { 垃: "le4" } }, /兩個字以上/],
    [{ version: 1, words: { 垃圾: "le4" } }, /有 2 個字，卻給了 1 個拼音/],
    [{ version: 1, words: { 垃圾: ["le4", "se4"] } }, /拼音字串/],
    [{ version: 1, words: { 垃圾: "le4 se" } }, /拼音「se」格式錯誤/],
    [{ version: 1, words: { 垃圾: "Le4 se4" } }, /拼音「Le4」格式錯誤/],
    [{ version: 1, words: { 垃圾: "le4 se6" } }, /拼音「se6」格式錯誤/],
    [{ version: 1, words: { "la ji": "le4 se4" } }, /兩個字以上的中文詞/],
    [{ version: 1, chars: { 垃圾: "le4" } }, /單一個中文字/],
    [{ version: 1, chars: { 欸: "ei4 ei4" } }, /有 1 個字，卻給了 2 個拼音/],
    [{ version: 1, standalone: { 和: "" } }, /拼音字串/],
    [{ version: 1, standalone: { a: "a1" } }, /必須是中文字詞/],
    [{ version: 1, standalone: { 和: {} } }, /standalone「和」 的讀音必須是/],
    [{ version: 1, standalone: { 和: { onlyIf: "he2" } } }, /standalone「和」 的讀音必須是/],
    [{ version: 1, standalone: { 和: { reading: "han4", onlyIf: "" } } }, /onlyIf 的讀音必須是/],
    [{ version: 1, standalone: { 和: { reading: "han4", onlyIf: "he" } } }, /拼音「he」格式錯誤/],
    [{ version: 1, standalone: { 和: { reading: "han4", onlyIf: "he2 he2" } } }, /onlyIf 有 1 個字，卻給了 2 個拼音/],
    [{ version: 1, standalone: { 和: { reading: "han4", when: "he2" } } }, /不認得的欄位：when/],
    [{ version: 1, standalone: { 和: ["han4"] } }, /拼音字串/],
    [{ version: 1, rewriteCompounds: "false" }, /rewriteCompounds 必須是 true 或 false/],
    [{ version: 1, rewriteCompounds: 0 }, /rewriteCompounds 必須是 true 或 false/],
    [{ version: "1" }, /version 必須是 1/],
    [{ version: true }, /version 必須是 1/],
    [{ version: 1, noNeutralTone: "朋友" }, /noNeutralTone 必須是陣列/],
    [{ version: 1, noNeutralTone: ["友"] }, /兩個字以上的中文詞/],
    [{ version: 1, noNeutralTone: [1] }, /兩個字以上的中文詞/],
  ];
  for (const [data, pattern] of bad) {
    assert.throws(() => parseGsvReadings(data), pattern, JSON.stringify(data));
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-gsv-readings-"));
  try {
    const broken = path.join(dir, "broken.json");
    await writeFile(broken, "{ not json", "utf8");
    const wrong = path.join(dir, "wrong.json");
    await writeFile(wrong, JSON.stringify({ version: 1, chars: { 和和: "he2" } }), "utf8");
    const withBom = path.join(dir, "bom.json");
    await writeFile(withBom, `\u{FEFF}${JSON.stringify({ version: 1, chars: { 欸: "ei2" } })}`, "utf8");

    const noPathLeak = (pattern: RegExp) => (err: unknown) =>
      err instanceof Error && pattern.test(err.message) && !err.message.includes(dir);
    await assert.rejects(() => loadGsvReadingsFile(broken), noPathLeak(/讀音表 broken\.json 不是有效的 JSON/));
    await assert.rejects(() => loadGsvReadingsFile(wrong), noPathLeak(/讀音表 wrong\.json 格式錯誤：chars/));
    await assert.rejects(
      () => loadGsvReadingsFile(path.join(dir, "missing.json")),
      noPathLeak(/讀音表 missing\.json 無法讀取/),
    );
    assert.equal((await loadGsvReadingsFile(withBom)).chars["欸"], "ei2");

    // 讀音表壞掉時，Provider 在啟動 worker 之前就明確失敗（不會啟動 Python）
    const provider = new GptSovitsTtsProvider({
      config: { ...SAMPLE_GSV_CONFIG, python: path.join(dir, "no-such-python"), readingsPath: wrong },
      timeoutMs: 1000,
      onLog: () => undefined,
    });
    await assert.rejects(() => provider.warmUp(), noPathLeak(/讀音表 wrong\.json 格式錯誤/));
    await assert.rejects(() => provider.synthesizeToPcm48k("你好"), noPathLeak(/讀音表 wrong\.json 格式錯誤/));
    await provider.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("VoiceChatPipeline 依 Provider 的 speechLangTags 旗標（而非名稱）決定是否要求語系標記", async () => {
  const runTurn = async (
    tts: TtsProvider,
  ): Promise<{ prompts: string[]; askedForTagged: boolean; played: number }> => {
    let prompts: string[] = [];
    let askedForTagged = false;
    let played = 0;
    const voice: VoiceController = {
      async join() {
        return { channelName: "房", testTonePlayed: false };
      },
      leave: () => true,
      stopPlayback: () => true,
      playTestTone: () => true,
      async playPcmAndWait(_g, _pcm, signal) {
        if (signal?.aborted) return false;
        played += 1;
        return true;
      },
      getStatus: () => null,
      getActiveSpeakerCount: () => 0,
      handleBotVoiceStateUpdate: () => undefined,
      destroyAll: () => undefined,
    };
    const pipeline = new VoiceChatPipeline({
      voice,
      replier: {
        async reply(_ch, _text, _speaker, opts) {
          prompts = [...(opts?.extraSystemPrompt ?? [])];
          askedForTagged = typeof opts?.onFormattedReply === "function";
          opts?.onFormattedReply?.(MIXED_ZH_JA);
          return "日文的早安是おはようございます喔。";
        },
        resetChannel: () => undefined,
      },
      asr: {
        name: "fake-asr",
        async transcribe() {
          return "日文的早安怎麼說";
        },
      },
      tts,
      onLog: () => undefined,
    });
    const segment: VoiceSegment = {
      guildId: "g1",
      channelId: "vc1",
      userId: "u1",
      speaker: "NICK",
      pcm48kStereo: generateTestTonePcm(300, 0.2),
      durationMs: 300,
      startedAt: 100,
      endedAt: 400,
    };
    await pipeline.handleSpeechSegment(segment);
    return { prompts, askedForTagged, played };
  };

  // gpt-sovits：附上語系標記指引，並把保留標記的回覆交給 Provider 分段
  const calls: Array<Record<string, unknown>> = [];
  const gsv = new GptSovitsTtsProvider({
    config: SAMPLE_GSV_CONFIG,
    timeoutMs: 10000,
    onLog: () => undefined,
    createWorker: async () => ({
      worker: {
        label: "gpt-sovits",
        async ensureReady() {
          return { worker: "gpt-sovits" };
        },
        async request(payload) {
          calls.push(payload);
          await writeFile(String(payload.outputPcm), generateTestTonePcm(80, 0.2));
          return { ok: true };
        },
        async close() {
          // noop
        },
      },
    }),
  });
  const withTags = await runTurn(gsv);
  assert.ok(withTags.prompts.includes(SPEECH_LANG_TAG_PROMPT_SECTION));
  assert.equal(withTags.askedForTagged, true);
  assert.equal(withTags.played, 1);
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text]),
    [
      ["zh", "日文的早安是"],
      ["ja", "おはようございます"],
      ["zh", "喔。"],
    ],
  );
  await gsv.close();

  // 沒有宣告旗標的 Provider（就算名稱剛好叫 fish-rvc）維持原行為：不附指引、收到的是乾淨文字
  const plainInputs: string[] = [];
  const plain: TtsProvider = {
    name: "fish-rvc",
    defaultVoice: "plain",
    async synthesizeToPcm48k(text) {
      plainInputs.push(text);
      return generateTestTonePcm(80, 0.2);
    },
  };
  const withoutTags = await runTurn(plain);
  assert.ok(!withoutTags.prompts.includes(SPEECH_LANG_TAG_PROMPT_SECTION));
  assert.equal(withoutTags.askedForTagged, false);
  assert.deepEqual(plainInputs, ["日文的早安是おはようございます喔。"]);
});

test("GptSovitsTtsProvider：worker 還在初始化時 close()，初始化完成後立刻關閉 worker 並清理，不留下行程", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let created = 0;
  let workerClosed = 0;
  let cleaned = 0;
  let readied = 0;
  const provider = new GptSovitsTtsProvider({
    config: SAMPLE_GSV_CONFIG,
    timeoutMs: 1000,
    onLog: () => undefined,
    createWorker: async () => {
      created += 1;
      await gate;
      return {
        worker: {
          label: "gpt-sovits",
          async ensureReady() {
            readied += 1;
            return { worker: "gpt-sovits" };
          },
          async request() {
            return { ok: true };
          },
          async close() {
            workerClosed += 1;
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
  assert.equal(workerClosed, 0);
  assert.equal(cleaned, 0);

  release();
  const [warmResult, synthResult] = await outcomes;
  assert.equal(warmResult.status, "rejected");
  assert.match(String((warmResult as PromiseRejectedResult).reason), /已關閉/);
  assert.equal(synthResult.status, "rejected");
  assert.equal(workerClosed, 1, "晚到的 worker 必須被關閉");
  assert.equal(cleaned, 1, "暫存目錄必須被清理");
  assert.equal(readied, 0, "已關閉後不得再使用晚到的 worker");

  // 關閉後不會再建立新的 worker
  await provider.warmUp();
  await assert.rejects(() => provider.synthesizeToPcm48k("你好"), /已關閉/);
  assert.equal(created, 1);
  assert.equal(workerClosed, 1);
});
