import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ConfigError, PROJECT_ROOT, loadAppConfig, type GptSovitsTtsConfig, type GsvEmotionConfig } from "../src/config.js";
import type { PersistentWorkerClient, WorkerResponse } from "../src/voice/fish-rvc-tts.js";
import { GptSovitsTtsProvider, buildGsvSpans } from "../src/voice/gpt-sovits-tts.js";
import {
  concatPcmSegmentsTrimmed,
  concatPcmSegmentsWithGap,
  segmentMultilingualTts,
  trimPcmSilence,
} from "../src/voice/multilingual-tts.js";
import { PCM_BYTES_PER_SECOND } from "../src/voice/voice.js";

const GSV_ENV = {
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
  VOICE_ENABLED: "true",
  TTS_PROVIDER: "gpt-sovits",
  TTS_GSV_PYTHON: "vendor/gpt-sovits/.venv/Scripts/python.exe",
  TTS_GSV_REPO: "vendor/gpt-sovits/repo",
  TTS_GSV_REF_AUDIO: "vendor/voice/ref.wav",
  TTS_GSV_REF_TEXT: "vendor/voice/ref.txt",
};

const config = (extra: Partial<GptSovitsTtsConfig> = {}): GptSovitsTtsConfig => ({
  python: "python",
  repo: "gsv-repo",
  version: "v2ProPlus",
  refAudioPath: "ref.wav",
  refTextPath: "ref.txt",
  refLang: "zh",
  readingsPath: undefined,
  device: "cuda",
  seed: 7,
  speed: 1.1,
  emotions: [],
  mixedLang: "single",
  targetRms: 0.08,
  maxPending: 4,
  startupTimeoutMs: 60000,
  warmUpOnStart: false,
  ...extra,
});

const SHY: GsvEmotionConfig = { name: "害羞", refAudioPath: "shy.wav", refTextPath: "shy.txt", mode: "self", speed: 0.9 };

const bytesOf = (ms: number): number => Math.floor((ms / 1000) * PCM_BYTES_PER_SECOND) & ~3;
const silence = (ms: number): Buffer => Buffer.alloc(bytesOf(ms));
/** 固定振幅的方波（48kHz stereo 16-bit）：每個音框的均方根振幅就是 amplitude。 */
function tone(ms: number, amplitude: number = 0.2): Buffer {
  const buf = Buffer.alloc(bytesOf(ms));
  const value = Math.round(amplitude * 32767);
  for (let i = 0; i < buf.length; i += 4) {
    const sample = Math.floor(i / 4 / 48) % 2 === 0 ? value : -value;
    buf.writeInt16LE(sample, i);
    buf.writeInt16LE(sample, i + 2);
  }
  return buf;
}
/** 模擬 worker 的一段輸出：開頭 80ms 靜音＋有聲＋結尾 300ms 靜音（官方補在每段後面的固定空白）。 */
const segmentPcm = (voicedMs: number): Buffer => Buffer.concat([silence(80), tone(voicedMs), silence(300)]);
const ms = (buf: Buffer): number => Math.round((buf.length / PCM_BYTES_PER_SECOND) * 1000);

type Call = Record<string, unknown>;
/** 模擬 worker 的回應：可覆寫回應欄位；pcm 有給時改寫出這份 PCM（預設是 segmentPcm(200)）。 */
type RespondResult = (Partial<WorkerResponse> & { pcm?: Buffer }) | void;
type Respond = (payload: Call, signal?: AbortSignal) => Promise<RespondResult> | RespondResult;

function makeProvider(
  cfg: GptSovitsTtsConfig,
  respond: Respond = () => undefined,
): { provider: GptSovitsTtsProvider; calls: Call[]; logs: string[] } {
  const calls: Call[] = [];
  const logs: string[] = [];
  const provider = new GptSovitsTtsProvider({
    config: cfg,
    timeoutMs: 10000,
    onLog: (message) => logs.push(message),
    createWorker: async () => {
      const worker: PersistentWorkerClient = {
        label: "gpt-sovits",
        async ensureReady() {
          return { worker: "gpt-sovits" };
        },
        async request(payload, _timeoutMs, signal) {
          calls.push(payload);
          const { pcm, ...override } = (await respond(payload, signal)) ?? {};
          await writeFile(String(payload.outputPcm), pcm ?? segmentPcm(200));
          return {
            ok: true,
            elapsedSeconds: 0.1,
            audioSeconds: 0.58,
            vramPeakMb: 1800,
            ...(typeof payload.emotion === "string" ? { emotion: payload.emotion } : {}),
            ...(Array.isArray(payload.spans) ? { spanCount: payload.spans.length, sentenceCount: 1, phoneCount: 50 } : {}),
            ...override,
          } as WorkerResponse;
        },
        async close() {
          // noop
        },
      };
      return { worker };
    },
  });
  return { provider, calls, logs };
}

const MIXED_JA = "日文的謝謝是[ja]ありがとうございます[/ja]啦，你不要笑我喔。";

test("TTS_GSV_MIXED_LANG 設定解析：預設 single，可切到 segments，其他值報錯", () => {
  assert.equal(loadAppConfig(GSV_ENV).voice.tts.gptSovits?.mixedLang, "single");
  assert.equal(loadAppConfig({ ...GSV_ENV, TTS_GSV_MIXED_LANG: " Segments " }).voice.tts.gptSovits?.mixedLang, "segments");
  assert.equal(loadAppConfig({ ...GSV_ENV, TTS_GSV_MIXED_LANG: "single" }).voice.tts.gptSovits?.mixedLang, "single");
  assert.throws(
    () => loadAppConfig({ ...GSV_ENV, TTS_GSV_MIXED_LANG: "auto" }),
    (err: unknown) => err instanceof ConfigError && /TTS_GSV_MIXED_LANG/.test(err.message),
  );
});

test("buildGsvSpans：分段清單帶明確語言，中文維持繁體原文，相鄰同語言併成一段", () => {
  const seg = (text: string) => segmentMultilingualTts(text, { zh: 0, en: 0, ja: 0 }, undefined, { simplifyChinese: false });
  assert.deepEqual(buildGsvSpans(seg(MIXED_JA)), [
    { text: "日文的謝謝是", lang: "zh" },
    { text: "ありがとうございます", lang: "ja" },
    { text: "啦，你不要笑我喔。", lang: "zh" },
  ]);
  assert.deepEqual(
    buildGsvSpans(seg("[ja]こんにちは[/ja]，我是大肥魚，[en]Nice to meet you![/en]")).map((s) => s.lang),
    ["ja", "zh", "en"],
  );
  // 單一語言的句子只有一段（不會走一次推論的多語路徑）
  assert.deepEqual(buildGsvSpans(seg("今天天氣真好。")), [{ text: "今天天氣真好。", lang: "zh" }]);
  assert.equal(buildGsvSpans(seg("這個要用 API 接 Discord，RTX 4070 Ti 就跑得動。")).length, 1);
  // 相鄰同語言（分段上限切開的）併回一段；英文之間補空白，其他語言直接相接
  const piece = (lang: "zh" | "en" | "ja", ttsText: string) => ({ lang, ttsText, originalText: ttsText, pitchSemitones: 0 });
  assert.deepEqual(
    buildGsvSpans([piece("en", "Nice to meet"), piece("en", "you!"), piece("zh", "很高興"), piece("zh", "認識你。"), piece("zh", " ")]),
    [
      { text: "Nice to meet you!", lang: "en" },
      { text: "很高興認識你。", lang: "zh" },
    ],
  );
});

test("一次念完（single）：多語句子只送一個請求，帶分段清單；單一語言句子的請求與原本相同", async () => {
  const { provider, calls, logs } = makeProvider(config());
  const pcm = await provider.synthesizeToPcm48k(MIXED_JA);
  assert.equal(calls.length, 1);
  const call = calls[0]!;
  assert.deepEqual(call.spans, [
    { text: "日文的謝謝是", lang: "zh" },
    { text: "ありがとうございます", lang: "ja" },
    { text: "啦，你不要笑我喔。", lang: "zh" },
  ]);
  assert.equal(call.cmd, "synthesize");
  assert.equal(call.text, "日文的謝謝是ありがとうございます啦，你不要笑我喔。");
  assert.equal(call.lang, "zh");
  assert.equal(call.seed, 7);
  assert.equal(call.speed, 1.1);
  assert.equal(call.targetRms, 0.08);
  assert.match(String(call.outputPcm), /mixed_out\.pcm$/);
  assert.ok(!("emotion" in call));
  // 一次推論的輸出原樣使用（頭尾靜音不動，句與句之間的停頓與單語句相同）
  assert.equal(pcm.length, segmentPcm(200).length);
  assert.match(logs.at(-1)!, /^一次念完\[zh\+ja\+zh\] 合成=0\.1s｜音長=0\.58s｜顯存尖峰=1800 MB｜音素=50$/);

  // 三語混合：語言順序照原句
  calls.length = 0;
  await provider.synthesizeToPcm48k("[ja]こんにちは[/ja]，我是大肥魚，[en]Nice to meet you![/en]");
  assert.equal(calls.length, 1);
  assert.deepEqual((calls[0]!.spans as Array<{ lang: string }>).map((s) => s.lang), ["ja", "zh", "en"]);
  assert.equal(calls[0]!.lang, "ja");

  // 單一語言：不帶 spans，欄位與加入這個功能前完全相同；輸出長度也不變
  for (const text of ["今天天氣真好。", "[ja]おはようございます。[/ja]", "這個要用 API 接 Discord，RTX 4070 Ti 就跑得動。"]) {
    calls.length = 0;
    const single = await provider.synthesizeToPcm48k(text);
    assert.equal(calls.length, 1, text);
    assert.deepEqual(Object.keys(calls[0]!).sort(), ["cmd", "lang", "outputPcm", "seed", "speed", "targetRms", "text"], text);
    assert.match(String(calls[0]!.outputPcm), /seg_0_out\.pcm$/);
    assert.equal(single.length, segmentPcm(200).length);
    assert.match(logs.at(-1)!, /^分段\[1\]\[(zh|ja)\] 合成=/);
  }
  await provider.close();
});

test("一次念完＋情緒：同一個請求帶情緒名與該情緒的語速", async () => {
  const { provider, calls, logs } = makeProvider(config({ emotions: [SHY] }), () => ({ refSwitchMs: 0.02, refCacheHit: true }));
  await provider.synthesizeToPcm48k(MIXED_JA, { emotion: "害羞" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.emotion, "害羞");
  assert.equal(calls[0]!.speed, 0.9);
  assert.equal((calls[0]!.spans as unknown[]).length, 3);
  assert.match(logs.at(-1)!, /^一次念完\[zh\+ja\+zh\]\[害羞\] 合成=.*｜音素=50｜換語氣=0\.02ms$/);

  // 預設語氣的多語句子：不帶 emotion，語速用 TTS_GSV_SPEED
  calls.length = 0;
  await provider.synthesizeToPcm48k(MIXED_JA);
  assert.ok(!("emotion" in calls[0]!));
  assert.equal(calls[0]!.speed, 1.1);
  assert.match(logs.at(-1)!, /^一次念完\[zh\+ja\+zh\]\[預設\] /);
  await provider.close();
});

test("一次念完失敗時自動退回分段合成；取消與逾時不退回", async () => {
  let mode: "fail" | "timeout" | "abort" = "fail";
  const ac = new AbortController();
  const { provider, calls, logs } = makeProvider(config({ emotions: [SHY] }), (payload) => {
    if (!Array.isArray(payload.spans)) return;
    if (mode === "fail") throw new Error("gpt-sovits 執行失敗：boom");
    if (mode === "timeout") throw new DOMException("gpt-sovits 推論逾時", "TimeoutError");
    ac.abort();
    throw new DOMException("aborted", "AbortError");
  });

  // worker 回報失敗：同一句改成逐段送，情緒與語速照帶，結果照常回傳
  const pcm = await provider.synthesizeToPcm48k(MIXED_JA, { emotion: "害羞" });
  assert.ok(pcm.length > 0);
  assert.deepEqual(
    calls.map((c) => [Array.isArray(c.spans), c.lang, c.text, c.emotion, c.speed]),
    [
      [true, "zh", "日文的謝謝是ありがとうございます啦，你不要笑我喔。", "害羞", 0.9],
      [false, "zh", "日文的謝謝是", "害羞", 0.9],
      [false, "ja", "ありがとうございます", "害羞", 0.9],
      [false, "zh", "啦，你不要笑我喔。", "害羞", 0.9],
    ],
  );
  assert.equal(logs.filter((line) => /一次念完失敗，這一句改用分段合成：.*boom/.test(line)).length, 1);
  assert.equal(logs.filter((line) => line.startsWith("分段[")).length, 3);

  // 逾時（worker 已被重設）：直接往外拋，不再多送三個請求
  mode = "timeout";
  calls.length = 0;
  await assert.rejects(
    () => provider.synthesizeToPcm48k(MIXED_JA),
    (err: unknown) => err instanceof Error && err.name === "TimeoutError",
  );
  assert.equal(calls.length, 1);

  // 取消：拋 AbortError，不退回
  mode = "abort";
  calls.length = 0;
  await assert.rejects(
    () => provider.synthesizeToPcm48k(MIXED_JA, { signal: ac.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  assert.equal(calls.length, 1);

  // 之後的請求照常
  mode = "fail";
  calls.length = 0;
  assert.ok((await provider.synthesizeToPcm48k("你好。")).length > 0);
  assert.equal(calls.length, 1);
  await provider.close();
});

test("分段合成（segments）：逐段送、不帶 spans，接縫的空白修掉只留短間隔", async () => {
  const { provider, calls } = makeProvider(config({ mixedLang: "segments" }));
  const trimmed = await provider.synthesizeToPcm48k(MIXED_JA);
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text, "spans" in c]),
    [
      ["zh", "日文的謝謝是", false],
      ["ja", "ありがとうございます", false],
      ["zh", "啦，你不要笑我喔。", false],
    ],
  );
  await provider.close();

  // 對照：修正前的接法（不修靜音、110ms 間隔）
  const untrimmed = concatPcmSegmentsWithGap([segmentPcm(200), segmentPcm(200), segmentPcm(200)], 110);

  // 修正前：三段原樣（各 80＋200＋300ms）＋兩個 110ms 間隔
  assert.equal(ms(untrimmed), 3 * 580 + 2 * 110);
  // 修正後：第一段留開頭靜音、最後一段留結尾靜音，接縫兩側各只留 15ms，加 40ms 間隔
  assert.equal(ms(trimmed), 80 + 200 + 15 + 40 + 15 + 200 + 15 + 40 + 15 + 200 + 300);
  // 每個接縫的空白：修正前 300＋110＋80＝490ms，修正後 15＋40＋15＝70ms
  assert.equal(ms(untrimmed) - ms(trimmed), 2 * (490 - 70));
});

test("單一語言但超過長度上限被切成多段：兩種設定都逐段送、不帶 spans，110ms 間隔、不修靜音", async () => {
  // 超過分段上限（90 字）的純中文：分段程式切成兩段，但語言沒有切換
  const LONG_ZH =
    "今天早上起床的時候發現外面下著好大的雨，所以我決定待在家裡把之前買了一直沒有時間看的那幾本小說拿出來慢慢看。" +
    "順便泡一壺熱茶配上昨天朋友送來的手工餅乾，結果看到一半就不小心在沙發上睡著了，醒來的時候天都已經黑了。";
  const segments = segmentMultilingualTts(LONG_ZH, { zh: 0, en: 0, ja: 0 }, undefined, { simplifyChinese: false });
  assert.ok(segments.length >= 2, "測試句應被切成多段");
  assert.ok(segments.every((s) => s.lang === "zh"));
  assert.equal(buildGsvSpans(segments).length, 1);
  const parts = segments.map(() => segmentPcm(200));
  const expected = concatPcmSegmentsWithGap(parts, 110);
  // 不修靜音：每段原樣（80＋200＋300ms）加 110ms 間隔
  assert.equal(ms(expected), segments.length * 580 + (segments.length - 1) * 110);
  assert.notEqual(expected.length, concatPcmSegmentsTrimmed(parts, 40).length);

  for (const mixedLang of ["single", "segments"] as const) {
    const { provider, calls, logs } = makeProvider(config({ mixedLang }));
    const pcm = await provider.synthesizeToPcm48k(LONG_ZH);
    assert.equal(calls.length, segments.length, mixedLang);
    assert.deepEqual(
      calls.map((c) => [c.lang, c.text, "spans" in c]),
      segments.map((s) => ["zh", s.ttsText, false]),
      mixedLang,
    );
    assert.ok(pcm.equals(expected), `${mixedLang}：接合結果應與原本的做法位元相同`);
    assert.ok(logs.every((line) => !line.startsWith("一次念完")));
    await provider.close();
  }
});

test("一次念完回傳空的 PCM 時退回分段合成", async () => {
  const { provider, calls, logs } = makeProvider(config(), (payload) =>
    Array.isArray(payload.spans) ? { pcm: Buffer.alloc(0) } : undefined,
  );
  const pcm = await provider.synthesizeToPcm48k(MIXED_JA);
  assert.deepEqual(
    calls.map((c) => [Array.isArray(c.spans), c.lang, c.text]),
    [
      [true, "zh", "日文的謝謝是ありがとうございます啦，你不要笑我喔。"],
      [false, "zh", "日文的謝謝是"],
      [false, "ja", "ありがとうございます"],
      [false, "zh", "啦，你不要笑我喔。"],
    ],
  );
  // 退回後的結果就是分段合成（修接縫靜音）的結果
  assert.ok(pcm.equals(concatPcmSegmentsTrimmed([segmentPcm(200), segmentPcm(200), segmentPcm(200)], 40)));
  assert.equal(logs.filter((line) => /一次念完失敗，這一句改用分段合成：.*未產出有效 PCM/.test(line)).length, 1);
  assert.ok(logs.every((line) => !line.startsWith("一次念完[")), "空的結果不應記成合成完成");
  await provider.close();
});

test("一次念完進行中被取消：不退回分段、不再送任何請求，之後的句子照常", async () => {
  let release: (() => void) | undefined;
  // 等推論真的開始才取消；固定等幾毫秒在 CPU 忙碌時，請求可能還沒送到 worker
  const started = Promise.withResolvers<void>();
  const { provider, calls, logs } = makeProvider(config(), async (payload, signal) => {
    if (!Array.isArray(payload.spans)) return;
    // 模擬推論進行中：等到被取消才結束（與真實 worker 相同，取消後以 AbortError 結束）
    await new Promise<void>((resolve, reject) => {
      release = resolve;
      started.resolve();
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    });
  });
  const ac = new AbortController();
  const pending = provider.synthesizeToPcm48k(MIXED_JA, { signal: ac.signal });
  await started.promise;
  assert.equal(calls.length, 1);
  ac.abort();
  await assert.rejects(pending, (err: unknown) => err instanceof Error && err.name === "AbortError");
  release?.();
  assert.equal(calls.length, 1, "取消後不應退回分段再送請求");
  assert.ok(logs.every((line) => !line.includes("改用分段合成")));

  calls.length = 0;
  assert.ok((await provider.synthesizeToPcm48k("你好。")).length > 0);
  assert.equal(calls.length, 1);
  await provider.close();
});

// 以下測試需要本機的 GPT-SoVITS 環境（只用文字前端，不載入語音模型、不用 GPU）。
// 用環境變數 GSV_TEST_PYTHON（GPT-SoVITS 的 Python）與 GSV_TEST_REPO（GPT-SoVITS 原始碼目錄）指定；沒設定就跳過。
const GSV_TEST_PYTHON = process.env.GSV_TEST_PYTHON?.trim();
const GSV_TEST_REPO = process.env.GSV_TEST_REPO?.trim();

test(
  "worker --probe-spans：多語句子的切句、分段與音素（與一次推論共用同一組函式）",
  { skip: GSV_TEST_PYTHON && GSV_TEST_REPO ? false : "未設定 GSV_TEST_PYTHON／GSV_TEST_REPO" },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-gsv-probe-test-"));
    try {
      const cases: Array<Array<{ text: string; lang: string }>> = [
        // 讀音表（垃圾、和、朋友、欸）在多語句子裡照常生效；各段語言照指定
        [
          { text: "垃圾和朋友都在，", lang: "zh" },
          { text: "ありがとう", lang: "ja" },
          { text: "欸。", lang: "zh" },
        ],
        // 整句音素不到 6 個：官方的做法是在最前面補一個「.」重算一次
        [
          { text: "啊", lang: "zh" },
          { text: "あ", lang: "ja" },
        ],
        // 開頭子句太短時官方補句首句號；句尾補的標點落在英文段時用半形
        [
          { text: "好", lang: "zh" },
          { text: "OK", lang: "en" },
        ],
      ];
      const args: string[] = [];
      for (const [i, spans] of cases.entries()) {
        const file = path.join(dir, `spans${i}.json`);
        await writeFile(file, JSON.stringify(spans), "utf8");
        args.push("--probe-spans", `@${file}`);
      }
      const { stdout } = await promisify(execFile)(
        GSV_TEST_PYTHON!,
        [
          "-B",
          path.join(PROJECT_ROOT, "scripts", "tts", "gpt_sovits_worker.py"),
          "--repo",
          GSV_TEST_REPO!,
          "--readings",
          path.join(PROJECT_ROOT, "scripts", "tts", "gsv-readings.zh-tw.json"),
          ...args,
        ],
        { encoding: "utf8", timeout: 240000, env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" } },
      );
      const outputs = stdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith('{"spans"'))
        .map((line) => JSON.parse(line) as { spans: unknown; sentences: Array<Array<{ lang: string; text: string; norm: string; phones: string[] }>> });
      assert.equal(outputs.length, cases.length);
      outputs.forEach((output, i) => assert.deepEqual(output.spans, cases[i]));
      const flat = (i: number) => outputs[i]!.sentences.map((s) => s.map((p) => [p.lang, p.text, p.phones.join(" ")]));
      assert.deepEqual(flat(0), [
        [
          ["zh", "垃圾和朋友都在，", "l e4 s e4 h an4 p eng2 y ou3 d ou1 z ai4 ,"],
          ["ja", "ありがとう", "a [ r i ] g a t o o"],
          ["zh", "欸。", "EE ei4 ."],
        ],
      ]);
      assert.deepEqual(flat(1), [
        [
          ["zh", ".。啊", ". AA a5"],
          ["ja", "あ。", "a ."],
        ],
      ]);
      assert.deepEqual(flat(2), [
        [
          ["zh", "。好", ". h ao3"],
          ["en", "OK.", "OW1 K EY1 ."],
        ],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("trimPcmSilence／concatPcmSegmentsTrimmed：只修指定的一側，保留有聲部分與少量前後緣", () => {
  const pcm = Buffer.concat([silence(120), tone(200), silence(300)]);
  assert.equal(ms(trimPcmSilence(pcm)), 15 + 200 + 15);
  assert.equal(ms(trimPcmSilence(pcm, { head: false })), 120 + 200 + 15);
  assert.equal(ms(trimPcmSilence(pcm, { tail: false })), 15 + 200 + 300);
  assert.equal(ms(trimPcmSilence(pcm, { keepMs: 0 })), 200);
  // 有聲部分一個位元組都沒少
  const cut = trimPcmSilence(pcm, { keepMs: 0 });
  assert.ok(cut.equals(tone(200)));
  // 很小聲的底噪（低於門檻）視為靜音；高於門檻的小聲尾音保留
  const noisy = Buffer.concat([tone(100, 0.002), tone(200), tone(100, 0.01), tone(100, 0.002)]);
  assert.equal(ms(trimPcmSilence(noisy, { keepMs: 0 })), 300);
  // 整段靜音、沒有靜音可修、太短：原樣回傳
  assert.equal(trimPcmSilence(silence(200)).length, silence(200).length);
  assert.equal(trimPcmSilence(tone(200)).length, tone(200).length);
  assert.equal(trimPcmSilence(Buffer.alloc(8)).length, 8);
  // 中間的停頓不動
  const withPause = Buffer.concat([silence(50), tone(100), silence(200), tone(100), silence(50)]);
  assert.equal(ms(trimPcmSilence(withPause, { keepMs: 0 })), 400);

  // 接合：單段原樣（只做極短淡入淡出，長度不變）；多段只修朝向接縫的一側
  assert.equal(concatPcmSegmentsTrimmed([pcm]).length, pcm.length);
  assert.equal(concatPcmSegmentsTrimmed([]).length, 0);
  const joined = concatPcmSegmentsTrimmed([pcm, pcm], 40);
  assert.equal(ms(joined), 120 + 200 + 15 + 40 + 15 + 200 + 300);
  assert.equal(ms(concatPcmSegmentsWithGap([pcm, pcm], 110)), 2 * 620 + 110);
});
