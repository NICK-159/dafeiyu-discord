import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import {
  ConfigError,
  loadAppConfig,
  parseGsvEmotions,
  type GptSovitsTtsConfig,
  type GsvEmotionConfig,
} from "../src/config.js";
import { ChatEngine } from "../src/core/chat.js";
import type { ChatMessage } from "../src/core/llm.js";
import {
  parseSpeechEmotionTags,
  scanSpeechEmotionTags,
  stripSpeechEmotionTags,
  stripSpeechLanguageTags,
} from "../src/core/text.js";
import { toTraditionalTaiwan } from "../src/core/traditional.js";
import { parseAndStripLivenessTags } from "../src/discord/liveness.js";
import { parseAndStripLive2dTags } from "../src/live2d/vts.js";
import type { PersistentWorkerClient, WorkerResponse } from "../src/voice/fish-rvc-tts.js";
import {
  GSV_EMOTIONS_FILE_NAME,
  GptSovitsTtsProvider,
  buildGptSovitsWorkerArgs,
  buildGsvEmotionsFile,
} from "../src/voice/gpt-sovits-tts.js";
import {
  SPEECH_LANG_TAG_PROMPT_SECTION,
  buildSpeechEmotionPromptSection,
  segmentMultilingualTts,
  firstSpeechBreak,
  splitTaggedSpeechSentences,
} from "../src/voice/multilingual-tts.js";
import {
  createTtsProvider,
  splitSpeechSentences,
  type TtsProvider,
  type TtsSynthesizeOptions,
} from "../src/voice/tts.js";
import { VoiceChatPipeline, unwrapSpeakerBrackets } from "../src/voice/voice-chat.js";
import { generateTestTonePcm, type VoiceController, type VoiceSegment } from "../src/voice/voice.js";

const EMOTIONS = ["害羞", "難過", "生氣", "驚訝"] as const;

// 測試夾具：暫存目錄裡的假參考音與逐字稿（設定解析只檢查檔案存在，不讀內容）
let fixtureDir = "";
const fx = (name: string): string => path.join(fixtureDir, name);

before(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), "dafeiyu-gsv-emotion-test-"));
  for (const base of ["shy", "sad", "angry", "surprised", "calm"]) {
    await writeFile(fx(base + ".wav"), "RIFF");
    await writeFile(fx(base + ".txt"), "逐字稿");
  }
  await writeFile(fx("no-text.wav"), "RIFF");
  await writeFile(fx("other-text.txt"), "另一份逐字稿");
});

after(async () => {
  await rm(fixtureDir, { recursive: true, force: true });
});

const gsvEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
  LLM_API_URL: "http://127.0.0.1:8081/v1/chat/completions",
  LLM_MODEL: "test-model",
  VOICE_ENABLED: "true",
  TTS_PROVIDER: "gpt-sovits",
  TTS_GSV_PYTHON: "vendor/gpt-sovits/.venv/Scripts/python.exe",
  TTS_GSV_REPO: "vendor/gpt-sovits/repo",
  TTS_GSV_REF_AUDIO: "vendor/voice/ref.wav",
  TTS_GSV_REF_TEXT: "vendor/voice/ref.txt",
  ...extra,
});

const configError = (pattern: RegExp) => (err: unknown): boolean =>
  err instanceof ConfigError && pattern.test(err.message);

const sampleConfig = (emotions: GsvEmotionConfig[]): GptSovitsTtsConfig => ({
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
  emotions,
  mixedLang: "segments",
  targetRms: 0.1,
  maxPending: 4,
  startupTimeoutMs: 60000,
  warmUpOnStart: false,
});

const sampleEmotions = (): GsvEmotionConfig[] => [
  { name: "害羞", refAudioPath: fx("shy.wav"), refTextPath: fx("shy.txt"), mode: "self", speed: 0.9 },
  { name: "難過", refAudioPath: fx("sad.wav"), refTextPath: fx("sad.txt"), mode: "anchor", speed: undefined },
  { name: "生氣", refAudioPath: fx("angry.wav"), refTextPath: fx("angry.txt"), mode: "blend", speed: undefined },
  { name: "驚訝", refAudioPath: fx("surprised.wav"), refTextPath: fx("surprised.txt"), mode: "self", speed: undefined },
];

/** 以模擬 worker 建立 Provider，並記錄每次送給 worker 的請求。 */
function makeProvider(emotions: GsvEmotionConfig[], logs: string[] = []): {
  provider: GptSovitsTtsProvider;
  calls: Array<Record<string, unknown>>;
} {
  const calls: Array<Record<string, unknown>> = [];
  const provider = new GptSovitsTtsProvider({
    config: { ...sampleConfig(emotions), speed: 1.1 },
    timeoutMs: 10000,
    onLog: (message) => logs.push(message),
    createWorker: async () => {
      const worker: PersistentWorkerClient = {
        label: "gpt-sovits",
        async ensureReady() {
          return { worker: "gpt-sovits" };
        },
        async request(payload) {
          calls.push(payload);
          await writeFile(String(payload.outputPcm), generateTestTonePcm(80, 0.2));
          return {
            ok: true,
            elapsedSeconds: 0.1,
            audioSeconds: 0.08,
            vramPeakMb: 1800,
            ...(typeof payload.emotion === "string" ? { emotion: payload.emotion } : {}),
          } as WorkerResponse;
        },
        async close() {
          // noop
        },
      };
      return { worker };
    },
  });
  return { provider, calls };
}

// ───────────────────────── 設定解析 ─────────────────────────

test("TTS_GSV_EMOTIONS 未設定：情緒清單為空，worker 參數與 Provider 行為和原本相同", async () => {
  for (const extra of [{}, { TTS_GSV_EMOTIONS: "" }, { TTS_GSV_EMOTIONS: "  ;  " }]) {
    const gsv = loadAppConfig(gsvEnv(extra)).voice.tts.gptSovits;
    assert.ok(gsv);
    assert.deepEqual(gsv.emotions, []);
    const args = buildGptSovitsWorkerArgs(gsv, "readings.json", "work");
    assert.ok(!args.includes("--emotions-file"));
    assert.equal(args.at(-2), "--target-rms");
  }

  const { provider, calls } = makeProvider([]);
  assert.deepEqual(provider.speechEmotions, []);
  // 沒有設定情緒時，就算呼叫端硬塞 emotion 也不會出現在請求裡，語速照舊
  await provider.synthesizeToPcm48k("你好。", { emotion: "害羞" });
  assert.deepEqual(Object.keys(calls[0]!).sort(), ["cmd", "lang", "outputPcm", "seed", "speed", "targetRms", "text"]);
  assert.equal(calls[0]!.speed, 1.1);
  await provider.close();

  // createTtsProvider 走設定檔的路徑也一樣
  const viaConfig = createTtsProvider(loadAppConfig(gsvEnv()).voice.tts);
  assert.ok(viaConfig instanceof GptSovitsTtsProvider);
  assert.deepEqual(viaConfig.speechEmotions, []);
  await viaConfig.close();
});

test("TTS_GSV_EMOTIONS 設定解析：名稱、路徑、逐字稿預設、模式與語速", () => {
  const raw = [
    "害羞=" + fx("shy.wav") + ",speed=0.9",
    " 難過 = " + fx("sad.wav") + " , mode=anchor ",
    "生氣=" + fx("angry.wav") + ",text=" + fx("other-text.txt") + ",mode=BLEND,speed=1.15",
    "驚訝=" + fx("surprised.wav"),
  ].join(" ; ");
  const gsv = loadAppConfig(gsvEnv({ TTS_GSV_EMOTIONS: raw })).voice.tts.gptSovits;
  assert.ok(gsv);
  assert.deepEqual(gsv.emotions, [
    { name: "害羞", refAudioPath: fx("shy.wav"), refTextPath: fx("shy.txt"), mode: "self", speed: 0.9 },
    { name: "難過", refAudioPath: fx("sad.wav"), refTextPath: fx("sad.txt"), mode: "anchor", speed: undefined },
    { name: "生氣", refAudioPath: fx("angry.wav"), refTextPath: fx("other-text.txt"), mode: "blend", speed: 1.15 },
    { name: "驚訝", refAudioPath: fx("surprised.wav"), refTextPath: fx("surprised.txt"), mode: "self", speed: undefined },
  ]);

  // TTS_GSV_EMOTION_MODE 是沒寫 mode= 的情緒的預設值；個別的 mode= 優先
  const anchored = loadAppConfig(
    gsvEnv({
      TTS_GSV_EMOTIONS: "害羞=" + fx("shy.wav") + "; 難過=" + fx("sad.wav") + ",mode=self",
      TTS_GSV_EMOTION_MODE: "Anchor",
    }),
  ).voice.tts.gptSovits;
  assert.deepEqual(anchored?.emotions.map((e) => [e.name, e.mode]), [
    ["害羞", "anchor"],
    ["難過", "self"],
  ]);

  // 之後要加「平靜」只需要多寫一筆設定；換行也可以當分隔
  const five = parseGsvEmotions("害羞=" + fx("shy.wav") + "\n平靜=" + fx("calm.wav"));
  assert.deepEqual(five.map((e) => e.name), ["害羞", "平靜"]);

  // 相對路徑以專案根目錄解析（這裡用自訂的解析函式確認有被呼叫）
  const resolved = parseGsvEmotions("害羞=shy.wav", "blend", (value) => fx(value));
  assert.equal(resolved[0]?.refAudioPath, fx("shy.wav"));
  assert.equal(resolved[0]?.mode, "blend");

  const provider = createTtsProvider(loadAppConfig(gsvEnv({ TTS_GSV_EMOTIONS: raw })).voice.tts);
  assert.ok(provider instanceof GptSovitsTtsProvider);
  assert.deepEqual(provider.speechEmotions, ["害羞", "難過", "生氣", "驚訝"]);
});

test("TTS_GSV_EMOTIONS 設定錯誤：訊息指出是哪一個情緒、哪裡錯", () => {
  const load = (emotions: string, extra: Record<string, string> = {}) => () =>
    loadAppConfig(gsvEnv({ TTS_GSV_EMOTIONS: emotions, ...extra }));
  const shy = fx("shy.wav");

  assert.throws(load("害羞=" + fx("missing.wav")), configError(/情緒「害羞」找不到參考音訊.*missing\.wav/));
  assert.throws(load("害羞=" + fx("no-text.wav")), configError(/情緒「害羞」找不到逐字稿.*no-text\.txt.*text=路徑/));
  assert.throws(load("害羞=" + shy + ",text=" + fx("nope.txt")), configError(/情緒「害羞」找不到逐字稿.*nope\.txt/));
  assert.throws(load("害羞"), configError(/「害羞」格式錯誤：每個情緒要寫成 名稱=參考音路徑/));
  assert.throws(load("=" + shy), configError(/格式錯誤/));
  assert.throws(load("害羞="), configError(/情緒「害羞」沒有寫參考音路徑/));
  assert.throws(load("害羞=mode=anchor"), configError(/情緒「害羞」的第一個欄位必須是參考音路徑/));
  assert.throws(load("害 羞=" + shy), configError(/情緒名稱「害 羞」格式錯誤/));
  assert.throws(load("a]b=" + shy), configError(/情緒名稱「a\]b」格式錯誤/));
  assert.throws(load("一二三四五六七八九十一二三四五六七=" + shy), configError(/格式錯誤/));
  for (const reserved of ["平常", "預設", "default", "Normal", "ｎｏｎｅ"]) {
    assert.throws(load(reserved + "=" + shy), configError(/保留名稱/), reserved);
  }
  assert.throws(load("害羞=" + shy + "; 害羞=" + fx("sad.wav")), configError(/情緒「害羞」重複設定/));
  assert.throws(load("Shy=" + shy + "; shy=" + fx("sad.wav")), configError(/情緒「shy」與「Shy」重複設定/));
  // 繁簡、全半形正規化後相同的名稱也算重複
  assert.throws(load("難過=" + shy + "; 难过=" + fx("sad.wav")), configError(/情緒「难过」與「難過」重複設定/));
  assert.throws(load("难过=" + shy + "; 難過=" + fx("sad.wav")), configError(/情緒「難過」與「难过」重複設定/));
  assert.throws(load("ｓｈｙ=" + shy + "; shy=" + fx("sad.wav")), configError(/情緒「shy」與「ｓｈｙ」重複設定/));
  assert.throws(load("默认=" + shy), configError(/保留名稱/));
  assert.throws(load("预设=" + shy), configError(/保留名稱/));
  assert.throws(load("害羞=" + shy + ",mode=mix"), configError(/情緒「害羞」的 mode 只支援 self、anchor、blend/));
  assert.throws(load("害羞=" + shy + ",speed=3"), configError(/情緒「害羞」的 speed 必須是介於 0\.5 與 2 之間的數字/));
  assert.throws(load("害羞=" + shy + ",speed=fast"), configError(/情緒「害羞」的 speed/));
  assert.throws(load("害羞=" + shy + ",pitch=2"), configError(/情緒「害羞」有不認得的選項「pitch」/));
  assert.throws(load("害羞=" + shy + ",anchor"), configError(/情緒「害羞」的選項「anchor」格式錯誤/));
  assert.throws(load("害羞=" + shy, { TTS_GSV_EMOTION_MODE: "mix" }), configError(/TTS_GSV_EMOTION_MODE 只支援/));
  assert.throws(
    load(Array.from({ length: 13 }, (_v, i) => "e" + i + "=" + shy).join(";")),
    configError(/最多只能設定 12 個情緒/),
  );

  // anchor／blend 需要把語氣與音色分開給，經聲碼器的版本做不到
  assert.throws(
    load("害羞=" + shy + ",mode=anchor", { TTS_GSV_VERSION: "v4" }),
    configError(/情緒「害羞」用了 mode=anchor，但 v4 只支援 mode=self/),
  );
  assert.throws(load("害羞=" + shy, { TTS_GSV_VERSION: "v3", TTS_GSV_EMOTION_MODE: "blend" }), configError(/mode=blend/));
  assert.doesNotThrow(load("害羞=" + shy, { TTS_GSV_VERSION: "v4" }));
});

// ───────────────────────── 標記解析與剝除 ─────────────────────────

test("語氣標記解析：標記之後到下一個標記為止，未知名稱與保留名稱回到預設", () => {
  assert.deepEqual(parseSpeechEmotionTags("", EMOTIONS), []);
  assert.deepEqual(parseSpeechEmotionTags("沒有標記的句子。", EMOTIONS), [{ emotion: null, text: "沒有標記的句子。" }]);
  assert.deepEqual(parseSpeechEmotionTags("先說一句。[tone:害羞]謝謝你啦。[tone:平常]好了走吧。", EMOTIONS), [
    { emotion: null, text: "先說一句。" },
    { emotion: "害羞", text: "謝謝你啦。" },
    { emotion: null, text: "好了走吧。" },
  ]);
  // 全形括號與冒號、大小寫、前後空白、中文鍵名
  assert.deepEqual(parseSpeechEmotionTags("［TONE：生氣］夠了喔！[ 語氣 : 難過 ]唉。[语气:驚訝]咦？", EMOTIONS), [
    { emotion: "生氣", text: "夠了喔！" },
    { emotion: "難過", text: "唉。" },
    { emotion: "驚訝", text: "咦？" },
  ]);
  // 未知名稱、空名稱、[/tone]、各種保留名稱都是回到預設
  for (const reset of ["[tone:得意]", "[tone:]", "[/tone]", "[tone:預設]", "[tone:default]", "[tone:NORMAL]", "［／tone］".replace("／", "/")]) {
    assert.deepEqual(
      parseSpeechEmotionTags("[tone:害羞]甲。" + reset + "乙。", EMOTIONS),
      [
        { emotion: "害羞", text: "甲。" },
        { emotion: null, text: "乙。" },
      ],
      reset,
    );
  }
  // 沒有設定任何情緒時，所有標記都只是被剝除
  assert.deepEqual(parseSpeechEmotionTags("[tone:害羞]甲。[tone:生氣]乙。", []), [{ emotion: null, text: "甲。乙。" }].flatMap((s) => [
    { emotion: null, text: "甲。" },
    { emotion: null, text: "乙。" },
  ]));
  // 英文名稱不分大小寫，回傳設定裡的原名
  assert.deepEqual(parseSpeechEmotionTags("[tone:SHY]hi", ["Shy"]), [{ emotion: "Shy", text: "hi" }]);
});

test("語氣標記剝除：不動語系標記、Live2D 標記與一般方括號；殘缺標記也清掉", () => {
  assert.equal(stripSpeechEmotionTags(""), "");
  assert.equal(stripSpeechEmotionTags("一般文字 [備註] 不受影響"), "一般文字 [備註] 不受影響");
  assert.equal(stripSpeechEmotionTags("[tone:害羞]謝謝[/tone]你"), "謝謝你");
  assert.equal(stripSpeechEmotionTags("［tone：害羞］謝謝"), "謝謝");
  // 與 [ja]／[en]／[live2d:] 混用：只拿掉語氣標記
  const mixed = "[live2d:臉紅][tone:害羞][ja]ありがとう[/ja]啦。[tone:平常][en]Nice to meet you![/en]";
  assert.equal(stripSpeechEmotionTags(mixed), "[live2d:臉紅][ja]ありがとう[/ja]啦。[en]Nice to meet you![/en]");
  assert.equal(stripSpeechLanguageTags(stripSpeechEmotionTags(mixed)), "[live2d:臉紅]ありがとう啦。Nice to meet you!");
  // Live2D 與 liveness 的解析不會吃掉語氣標記，語氣標記也不會被當成 Live2D 指令
  const live2d = parseAndStripLive2dTags(mixed);
  assert.deepEqual(live2d.directives, ["臉紅"]);
  assert.match(live2d.text, /\[tone:害羞\]/);
  assert.match(parseAndStripLivenessTags("[mood:害羞][tone:害羞]嗯。").text, /\[tone:害羞\]嗯。/);
  // 不像語氣標記的 tone 字樣不動
  assert.equal(stripSpeechEmotionTags("[tone] 與 [toner:黑] 與 tone:害羞"), "[tone] 與 [toner:黑] 與 tone:害羞");

  // 殘缺：沒有右括號。只拿掉「[tone:」這個開頭，不套用情緒；有沒有情緒清單，剝出來的文字都相同
  assert.deepEqual(scanSpeechEmotionTags("[tone:害羞謝謝你啦。", EMOTIONS), { text: "害羞謝謝你啦。", marks: [] });
  assert.equal(stripSpeechEmotionTags("[tone:害羞謝謝你啦。"), "害羞謝謝你啦。");
  assert.equal(stripSpeechEmotionTags("好啊。[tone:害羞 謝謝"), "好啊。害羞 謝謝");
  assert.equal(scanSpeechEmotionTags("好啊。[tone:害羞 謝謝", EMOTIONS).text, "好啊。害羞 謝謝");
  // 輸出被截斷在標記中間：整段丟掉
  assert.equal(stripSpeechEmotionTags("好啊，那就這樣。[tone:害"), "好啊，那就這樣。");
  assert.equal(stripSpeechEmotionTags("好啊，那就這樣。[tone:"), "好啊，那就這樣。");
  assert.equal(stripSpeechEmotionTags("好啊，那就這樣。［語氣："), "好啊，那就這樣。");
  // 完整標記與殘缺標記混在一起，位置仍然正確
  const both = scanSpeechEmotionTags("[tone:生氣]甲。[tone:害羞乙。[tone:難過]丙。", EMOTIONS);
  assert.equal(both.text, "甲。害羞乙。丙。");
  assert.deepEqual(both.marks, [
    { index: 0, emotion: "生氣" },
    { index: 6, emotion: "難過" },
  ]);
  // 名稱過長但有右括號（同一行）：整段移除，視為不認得的名稱
  assert.deepEqual(scanSpeechEmotionTags("[tone:" + "很".repeat(40) + "]好。", EMOTIONS), {
    text: "好。",
    marks: [{ index: 0, emotion: null }],
  });
});

test("語氣標記的寬鬆寫法：全形英數、【】〔〕、等號與空白分隔都認得，相似的字樣不誤傷", () => {
  const scan = (text: string) => scanSpeechEmotionTags(text, EMOTIONS);
  const shyAtStart = [{ index: 0, emotion: "害羞" }];
  for (const tag of [
    "【tone:害羞】",
    "［ｔｏｎｅ：害羞］",
    "[tone=害羞]",
    "[tone 害羞]",
    "〔tone:害羞〕",
    "[ＴＯＮＥ＝害羞]",
    "[ tone : 害羞 ]",
    "[tone　害羞]",
    "【語氣：害羞】",
    "【语气 害羞】",
  ]) {
    assert.deepEqual(scan(tag + "你好。"), { text: "你好。", marks: shyAtStart }, tag);
    assert.equal(stripSpeechEmotionTags(tag + "你好。"), "你好。", tag);
    assert.deepEqual(
      splitTaggedSpeechSentences(tag + "你好。", 45, EMOTIONS).map((s) => [s.emotion, s.ttsInput]),
      [["害羞", "你好。"]],
      tag,
    );
  }
  assert.equal(stripSpeechEmotionTags("嗯。【/tone】好。〔／ｔｏｎｅ〕"), "嗯。好。");
  assert.equal(stripSpeechEmotionTags("【tone:】好。[tone=]好。"), "好。好。");

  // 不是語氣標記的一律原樣保留
  for (const text of [
    "[mood:害羞]嗯。",
    "[live2d:臉紅]嗯。",
    "[ja]こんにちは[/ja]",
    "arr[tone] = 1",
    "[stone:abc]",
    "monotone: 平平的",
    "[tone]",
    "[toner:黑]",
    "[tone害羞]",
    "[tones 害羞]",
    "[tone 害羞 一點]",
    "【備註】tone:害羞",
    "(tone:害羞)嗯。",
    "<tone:害羞>嗯。",
    "[tone\n害羞]",
    "[\ntone:害羞]",
  ]) {
    assert.deepEqual(scan(text), { text, marks: [] }, text);
  }
});

test("情緒名稱繁簡正規化：設定與模型輸出各寫哪一種都對得上", () => {
  // 設定寫繁體，模型輸出簡體
  assert.deepEqual(scanSpeechEmotionTags("[tone:难过]我好难过。", EMOTIONS), {
    text: "我好难过。",
    marks: [{ index: 0, emotion: "難過" }],
  });
  assert.deepEqual(
    splitTaggedSpeechSentences("[tone:难过]我好难过。[tone:惊讶]咦？", 45, EMOTIONS).map((s) => s.emotion),
    ["難過", "驚訝"],
  );
  // 設定寫簡體，模型輸出繁體或簡體（回傳的一律是設定裡的原名）
  for (const tag of ["[tone:難過]", "[tone:难过]", "【ｔｏｎｅ＝难过】"]) {
    assert.deepEqual(scanSpeechEmotionTags(tag + "唉。", ["难过"]).marks, [{ index: 0, emotion: "难过" }], tag);
  }
  // 保留名稱同樣不分繁簡
  for (const reset of ["平常", "預設", "预设", "默认", "默認", "Default"]) {
    assert.deepEqual(
      splitTaggedSpeechSentences("[tone:生氣]哼。[tone:" + reset + "]好啦。", 45, EMOTIONS).map((s) => s.emotion),
      ["生氣", undefined],
      reset,
    );
  }
});

test("殘缺的語氣標記：只有最後一個標記才可能視為截斷，其餘只拿掉開頭，不吃後面的內容與標記", () => {
  const scan = (text: string) => scanSpeechEmotionTags(text, EMOTIONS);
  // 最後一個標記、後面有標點：是正常內容，只拿掉開頭
  assert.deepEqual(scan("[tone:害羞你好嗎？"), { text: "害羞你好嗎？", marks: [] });
  // 最後一個標記、後面只剩一小段沒有標點的文字就結束：視為輸出被截斷，連殘餘一起移除
  assert.deepEqual(scan("[tone:開心你好嗎"), { text: "", marks: [] });
  assert.deepEqual(scan("好。[tone:害"), { text: "好。", marks: [] });
  assert.deepEqual(scan("好。【tone＝"), { text: "好。", marks: [] });
  // 超過名稱長度上限的殘餘不是半個名稱
  const longTail = "這".repeat(17);
  assert.deepEqual(scan("[tone:" + longTail), { text: longTail, marks: [] });
  // 殘缺標記後面還有別的標記：只拿掉開頭，後面的內容與合法標記都照常
  assert.deepEqual(scan("a[tone:害羞]b[tone:c[tone:難過]d[tone:生氣]e"), {
    text: "abcde",
    marks: [
      { index: 1, emotion: "害羞" },
      { index: 3, emotion: "難過" },
      { index: 4, emotion: "生氣" },
    ],
  });
  assert.deepEqual(scan("[tone:害[tone:難過]唉。"), { text: "害唉。", marks: [{ index: 1, emotion: "難過" }] });
  // 殘缺標記不改變目前的語氣
  assert.deepEqual(
    splitTaggedSpeechSentences("[tone:生氣]夠了！[tone:你再說一次？[tone:難過]算了。", 45, EMOTIONS).map((s) => [
      s.emotion,
      s.ttsInput,
    ]),
    [
      ["生氣", "夠了！"],
      ["生氣", "你再說一次？"],
      ["難過", "算了。"],
    ],
  );

  // 對話引擎（不知道有哪些情緒）與語音路徑（知道）剝出來的文字必須相同
  for (const text of [
    "【tone:害羞】你好。",
    "［ｔｏｎｅ：害羞］你好。",
    "[tone=害羞]你好。",
    "[tone 害羞]你好。",
    "[tone:难过]我好难过。",
    "[tone:開心你好嗎",
    "a[tone:害羞]b[tone:c[tone:難過]d[tone:生氣]e",
    "[tone:害羞你好嗎？",
    "[tone:" + "很".repeat(40) + "]好。",
    "[tone:害羞謝謝你啦。[tone:",
    "好啊。[tone:害羞 謝謝",
  ]) {
    const stripped = stripSpeechEmotionTags(text);
    assert.equal(scan(text).text, stripped, text);
    assert.equal(scanSpeechEmotionTags(text, ["难过", "開心", "c"]).text, stripped, text);
    assert.ok(!/tone|ｔｏｎｅ/i.test(stripped), text);
    assert.equal(
      splitTaggedSpeechSentences(text, 45, EMOTIONS)
        .map((s) => s.displayText)
        .join("")
        .replace(/\s+/g, ""),
      stripped.replace(/\s+/g, ""),
      text,
    );
  }
});

test("超長名稱的語氣標記：有右括號且在同一行就整段移除", () => {
  const long25 = "很".repeat(25);
  assert.equal(stripSpeechEmotionTags("[tone:" + long25 + "]好。"), "好。");
  assert.equal(stripSpeechEmotionTags("甲。【tone=" + "x".repeat(64) + "】乙。"), "甲。乙。");
  assert.deepEqual(
    splitTaggedSpeechSentences("[tone:生氣]哼。[tone:" + long25 + "]好。", 45, EMOTIONS).map((s) => [s.emotion, s.ttsInput]),
    [
      ["生氣", "哼。"],
      [undefined, "好。"],
    ],
  );
  // 超過比對上限（64 字）的不當成一個標記：只拿掉開頭，內容留著
  const long65 = "很".repeat(65);
  assert.equal(stripSpeechEmotionTags("[tone:" + long65 + "]好。"), long65 + "]好。");
  // 右括號在下一行：不是同一個標記
  assert.equal(stripSpeechEmotionTags("[tone:害羞\n]好。"), "害羞\n]好。");
});

test("繁體轉換不會破壞語氣標記；簡體寫法的名稱轉換後仍對得上", () => {
  const formatted = toTraditionalTaiwan("[tone:惊讶]真的假的！[tone:害羞][ja]ありがとう[/ja]啦。");
  assert.deepEqual(
    splitTaggedSpeechSentences(formatted, 45, EMOTIONS).map((s) => [s.emotion, s.displayText]),
    [
      ["驚訝", "真的假的！"],
      ["害羞", "ありがとう啦。"],
    ],
  );
});

// ───────────────────────── 分句與每句情緒 ─────────────────────────

test("splitTaggedSpeechSentences：每句帶到正確情緒，標記不進字幕也不進 TTS 輸入", () => {
  const pick = (text: string, emotions: readonly string[] = EMOTIONS, max = 45) =>
    splitTaggedSpeechSentences(text, max, emotions).map((s) => [s.emotion ?? null, s.displayText, s.ttsInput]);

  // 標記延續到下一個標記；[tone:平常] 回到預設
  assert.deepEqual(pick("你好啊。[tone:驚訝]真的假的！你中獎了？[tone:平常]那要請客喔。"), [
    [null, "你好啊。", "你好啊。"],
    ["驚訝", "真的假的！", "真的假的！"],
    ["驚訝", "你中獎了？", "你中獎了？"],
    [null, "那要請客喔。", "那要請客喔。"],
  ]);
  // 預設語氣的句子沒有 emotion 欄位（不是 undefined 值）
  assert.ok(!("emotion" in splitTaggedSpeechSentences("你好啊。", 45, EMOTIONS)[0]!));

  // 標記寫在句子中間：整句都用它，不把句子切成零碎片段
  assert.deepEqual(pick("你喔，[tone:生氣]真的很過分！好啦不氣了。"), [
    ["生氣", "你喔，真的很過分！", "你喔，真的很過分！"],
    ["生氣", "好啦不氣了。", "好啦不氣了。"],
  ]);
  // 一句有兩個標記：這句用第一個，往後延續最後一個
  assert.deepEqual(pick("[tone:害羞]謝謝你啦[tone:平常]。好了走吧。"), [
    ["害羞", "謝謝你啦。", "謝謝你啦。"],
    [null, "好了走吧。", "好了走吧。"],
  ]);
  // 未知名稱＝回到預設；[/tone] 也是
  assert.deepEqual(pick("[tone:生氣]夠了喔！[tone:得意]哼哼。[tone:難過]唉。[/tone]好吧。"), [
    ["生氣", "夠了喔！", "夠了喔！"],
    [null, "哼哼。", "哼哼。"],
    ["難過", "唉。", "唉。"],
    [null, "好吧。", "好吧。"],
  ]);

  // 與 [ja]／[en] 共存：同一句同時有語系與情緒，語系標記照舊保留給 TTS
  assert.deepEqual(pick("[tone:害羞]日文的謝謝是[ja]ありがとう[/ja]啦。[tone:平常][en]Nice to meet you![/en]"), [
    ["害羞", "日文的謝謝是ありがとう啦。", "日文的謝謝是[ja]ありがとう[/ja]啦。"],
    [null, "Nice to meet you!", "[en]Nice to meet you![/en]"],
  ]);
  // 語氣標記寫在語系標記裡面、或夾在兩句日文中間
  assert.deepEqual(pick("[ja][tone:驚訝]本当ですか！[tone:平常]よかったです。[/ja]"), [
    ["驚訝", "本当ですか！", "[ja]本当ですか！[/ja]"],
    [null, "よかったです。", "[ja]よかったです。[/ja]"],
  ]);

  // 過長的句子依逗號再切，切出來的每一段都是同一個情緒
  const long = "[tone:難過]" + "我真的沒想到會這樣，".repeat(6) + "對不起。[tone:平常]下次會注意。";
  const longParts = splitTaggedSpeechSentences(long, 45, EMOTIONS);
  assert.ok(longParts.length >= 3);
  assert.deepEqual(longParts.slice(0, -1).map((s) => s.emotion), longParts.slice(0, -1).map(() => "難過"));
  assert.equal(longParts.at(-1)?.emotion, undefined);

  // 只有標記、標記在最尾端、連續標記、空字串
  assert.deepEqual(pick("[tone:害羞]"), []);
  assert.deepEqual(pick(""), []);
  assert.deepEqual(pick("好啊。[tone:害羞]"), [[null, "好啊。", "好啊。"]]);
  assert.deepEqual(pick("[tone:害羞][tone:生氣]哼。"), [["害羞", "哼。", "哼。"]]);
  // 標記緊貼網址：網址照舊不念，情緒不受影響
  assert.deepEqual(pick("看這個 https://example.com/a[tone:驚訝]哇！"), [["驚訝", "看這個 哇！", "看這個 哇！"]]);
  // 殘缺標記
  assert.deepEqual(pick("[tone:害羞謝謝你啦。"), [[null, "害羞謝謝你啦。", "害羞謝謝你啦。"]]);
  assert.deepEqual(pick("好啊，那就這樣。[tone:害"), [[null, "好啊，那就這樣。", "好啊，那就這樣。"]]);
  // 模型輸出裡若混進分句用的暫時記號字元，不會影響結果
  assert.deepEqual(pick("\u{E000}0\u{E001}你好。"), [[null, "0你好。", "0你好。"]]);

  // 沒有情緒清單（fish-rvc、未設定情緒的 gpt-sovits）：標記全部剝除，沒有任何一句帶 emotion
  const none = splitTaggedSpeechSentences("[tone:生氣]夠了喔！[ja]だめ[/ja]啦。[tone:害羞]嗯。");
  assert.deepEqual(none.map((s) => [s.emotion, s.displayText, s.ttsInput]), [
    [undefined, "夠了喔！", "夠了喔！"],
    [undefined, "だめ啦。", "[ja]だめ[/ja]啦。"],
    [undefined, "嗯。", "嗯。"],
  ]);
  // 原本沒有語氣標記的輸入，結果與加入這個功能前相同
  assert.deepEqual(splitTaggedSpeechSentences("日文的早安是[ja]おはようございます[/ja]喔。", 45), [
    { displayText: "日文的早安是おはようございます喔。", ttsInput: "日文的早安是[ja]おはようございます[/ja]喔。" },
  ]);
});

test("不支援情緒的合成路徑：語氣標記不會被念出來", () => {
  // edge／openai 用的一般分句
  assert.deepEqual(splitSpeechSentences("[tone:生氣]夠了喔！[tone:平常]好啦。"), ["夠了喔！", "好啦。"]);
  // fish-rvc／gpt-sovits 的分段：就算整段原文直接丟進來也不會留下標記文字
  const segments = segmentMultilingualTts("[tone:害羞]日文的謝謝是[ja]ありがとう[/ja]啦。", { zh: 0, en: 0, ja: 0 }, undefined, {
    simplifyChinese: false,
  });
  assert.deepEqual(segments.map((s) => [s.lang, s.ttsText]), [
    ["zh", "日文的謝謝是"],
    ["ja", "ありがとう"],
    ["zh", "啦。"],
  ]);
  assert.ok(segments.every((s) => !/tone|害羞/.test(s.ttsText)));
});

test("unwrapSpeakerBrackets 不會把語氣標記當成發話者括號", () => {
  const names = ["NICK", "害羞", "tone"];
  assert.equal(unwrapSpeakerBrackets("[tone:害羞] 嗨", names), "[tone:害羞] 嗨");
  assert.equal(unwrapSpeakerBrackets("[/tone]嗨", names), "[/tone]嗨");
  assert.equal(unwrapSpeakerBrackets("[語氣:害羞]嗨", names), "[語氣:害羞]嗨");
});

// ───────────────────────── 提示段落 ─────────────────────────

test("語氣標記提示段落：只列出有設定的情緒，文字固定，沒有情緒時不產生", () => {
  assert.equal(buildSpeechEmotionPromptSection([]), undefined);
  assert.equal(buildSpeechEmotionPromptSection(["  "]), undefined);

  const section = buildSpeechEmotionPromptSection(EMOTIONS);
  assert.ok(section);
  assert.match(section, /\[tone:害羞\]、\[tone:難過\]、\[tone:生氣\]、\[tone:驚訝\]/);
  assert.match(section, /不加標記時用的是你的預設語氣。/);
  // 不寫死預設參考音的語氣（預設參考音換掉時提示仍然成立）
  assert.ok(!/開心|俏皮/.test(section));
  assert.match(section, /沒有明顯情緒的句子.*都不要加語氣標記/);
  assert.match(section, /不要整段回覆都用同一種強烈語氣（例如每句都生氣）/);
  assert.match(section, /\[tone:平常\]/);
  // 同一份清單永遠產生同一段文字（system prompt 的固定段落不可隨輪次變動）
  assert.equal(buildSpeechEmotionPromptSection([...EMOTIONS]), section);

  const two = buildSpeechEmotionPromptSection(["害羞", "平靜"]);
  assert.ok(two);
  assert.match(two, /\[tone:害羞\]、\[tone:平靜\]。/);
  assert.ok(!/難過|生氣|驚訝/.test(two.replace("（例如每句都生氣）", "")));
});

// ───────────────────────── Provider 與 worker 請求欄位 ─────────────────────────

test("GptSovitsTtsProvider：每段請求帶情緒名與該情緒的語速；預設與未知情緒不帶 emotion", async () => {
  const logs: string[] = [];
  const { provider, calls } = makeProvider(sampleEmotions(), logs);
  assert.deepEqual(provider.speechEmotions, ["害羞", "難過", "生氣", "驚訝"]);
  assert.equal(provider.speechLangTags, true);

  // 有自訂語速的情緒：emotion＋該情緒的 speed；一句裡的每個語言段都帶同一個情緒
  await provider.synthesizeToPcm48k("日文的謝謝是[ja]ありがとう[/ja]啦。", { emotion: "害羞" });
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text, c.emotion, c.speed]),
    [
      ["zh", "日文的謝謝是", "害羞", 0.9],
      ["ja", "ありがとう", "害羞", 0.9],
      ["zh", "啦。", "害羞", 0.9],
    ],
  );
  assert.equal(calls[0]!.cmd, "synthesize");
  assert.equal(calls[0]!.seed, 42);
  assert.equal(calls[0]!.targetRms, 0.1);
  assert.equal(logs.filter((line) => line.startsWith("分段[")).length, 3);
  assert.match(logs.find((line) => line.startsWith("分段[1]"))!, /^分段\[1\]\[zh\]\[害羞\] 合成=/);

  // 沒有自訂語速的情緒沿用 TTS_GSV_SPEED；名稱比對不分全半形與大小寫
  calls.length = 0;
  await provider.synthesizeToPcm48k("唉。", { emotion: " 難過 " });
  assert.deepEqual([calls[0]!.emotion, calls[0]!.speed], ["難過", 1.1]);

  // 預設語氣：請求欄位與加入這個功能前相同，日誌標「預設」
  calls.length = 0;
  logs.length = 0;
  await provider.synthesizeToPcm48k("你好。");
  assert.deepEqual(Object.keys(calls[0]!).sort(), ["cmd", "lang", "outputPcm", "seed", "speed", "targetRms", "text"]);
  assert.equal(calls[0]!.speed, 1.1);
  assert.match(logs.find((line) => line.startsWith("分段[1]"))!, /^分段\[1\]\[zh\]\[預設\] 合成=/);

  // 未知情緒：不失敗、退回預設、只警告一次
  calls.length = 0;
  logs.length = 0;
  const pcm = await provider.synthesizeToPcm48k("哼。", { emotion: "得意" });
  await provider.synthesizeToPcm48k("哼哼。", { emotion: "得意" });
  assert.ok(pcm.length > 0);
  assert.ok(calls.every((c) => !("emotion" in c) && c.speed === 1.1));
  assert.equal(logs.filter((line) => /不認得的情緒「得意」，改用預設語氣/.test(line)).length, 1);
  await provider.close();

  // 沒有設定情緒時，分段日誌維持原本的格式
  const plainLogs: string[] = [];
  const plain = makeProvider([], plainLogs);
  await plain.provider.synthesizeToPcm48k("你好。");
  assert.match(plainLogs.find((line) => line.startsWith("分段[1]"))!, /^分段\[1\]\[zh\] 合成=/);
  await plain.provider.close();
});

test("交給 worker 的情緒清單檔與命令列參數", async () => {
  const emotions = sampleEmotions();
  assert.deepEqual(buildGsvEmotionsFile(emotions), {
    version: 1,
    emotions: [
      { name: "害羞", refAudio: fx("shy.wav"), refText: fx("shy.txt"), mode: "self" },
      { name: "難過", refAudio: fx("sad.wav"), refText: fx("sad.txt"), mode: "anchor" },
      { name: "生氣", refAudio: fx("angry.wav"), refText: fx("angry.txt"), mode: "blend" },
      { name: "驚訝", refAudio: fx("surprised.wav"), refText: fx("surprised.txt"), mode: "self" },
    ],
  });
  const file = path.join(fixtureDir, GSV_EMOTIONS_FILE_NAME);
  const args = buildGptSovitsWorkerArgs(sampleConfig(emotions), "readings.json", fixtureDir, file);
  assert.deepEqual(args.slice(-2), ["--emotions-file", file]);
  // 不含情緒的部分與原本的參數完全相同
  assert.deepEqual(args.slice(0, -2), buildGptSovitsWorkerArgs(sampleConfig([]), "readings.json", fixtureDir));

  // worker 端的 argparse 認得這個參數，且請求處理會讀 emotion 欄位
  const workerSource = await readFile(new URL("../scripts/tts/gpt_sovits_worker.py", import.meta.url), "utf8");
  assert.match(workerSource, /add_argument\("--emotions-file"/);
  assert.match(workerSource, /req\.get\("emotion"\)/);
  for (const field of ["refAudio", "refText", "mode", "name"]) {
    assert.ok(workerSource.includes('item.get("' + field + '")'), field);
  }
});

// ───────────────────────── 語音聊天整合 ─────────────────────────

interface TurnResult {
  prompts: string[];
  askedForTagged: boolean;
  overlayTexts: string[];
  logs: string[];
}

async function runVoiceTurn(tts: TtsProvider, formatted: string, cleanAnswer: string, previews: string[] = [], interrupt = false): Promise<TurnResult> {
  let started!: () => void;
  const playing = new Promise<void>(resolve => { started = resolve; });
  const result: TurnResult = { prompts: [], askedForTagged: false, overlayTexts: [], logs: [] };
  const voice: VoiceController = {
    async join() {
      return { channelName: "房", testTonePlayed: false };
    },
    leave: () => true,
    stopPlayback: () => true,
    playTestTone: () => true,
    async playPcmAndWait(_g, _pcm, signal) {
      started();
      return !signal?.aborted;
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
        result.prompts = [...(opts?.extraSystemPrompt ?? [])];
        result.askedForTagged = typeof opts?.onFormattedReply === "function";
        for (const prefix of previews) opts?.stream?.preview(prefix);
        if (previews.length) {
          await playing;
          if (interrupt) pipeline.cancelGuild("g1");
          assert.equal(result.overlayTexts.length, 1, "全段完成前已播第一句");
        }
        opts?.onFormattedReply?.(formatted);
        return cleanAnswer;
      },
      resetChannel: () => undefined,
    },
    asr: {
      name: "fake-asr",
      async transcribe() {
        return "大肥魚你在幹嘛";
      },
    },
    tts,
    onLog: (message) => result.logs.push(message),
    onOverlayEvent: (event) => {
      if (event.replyText) result.overlayTexts.push(event.replyText);
    },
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
  return result;
}

test("首段只選自然停頓，略過短開場及語系標記內的逗號", () => {
  for (const [head, tail] of [
    ["我正在深海裡泡著看大家打遊戲聊天啊，", "放鬆中～你有什麼想跟我聊的嗎？"],
    ["我的話，現在就泡在水裡發呆、搖尾巴，", "偶爾點個頭聽你們聊天這樣～要我表演點別的嗎？"],
    ["好呀，那我先歪個頭再點個頭～", "這樣夠有誠意了吧？"],
    ["嗨嗨，又見面啦～", ""],
    ["今天想一起玩遊戲", "[tone:害羞]可以嗎？"],
    ["[ja]こんにちは、今日はいい天気ですね，そうですね[/ja]。", "嗯。"],
    ["今天在深海裡面游泳，", "看看大家今天在遊戲裡面做了什麼事情。"],
  ]) assert.equal(firstSpeechBreak(head + tail), head.length);
  assert.equal(firstSpeechBreak("[tone:生氣]我的話，"), 0);
});

test("逗號首播後保留後半段、情緒延續與切換", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  const head = "[tone:生氣]我正在深海裡泡著看大家打遊戲聊天啊，";
  const text = head + "放鬆中～你想聊什麼？[tone:害羞]說吧。";
  await runVoiceTurn(provider, text, text.replace(/\[.*?\]/g, ""), [head, text]);
  assert.deepEqual(calls.map(c => [c.text, c.emotion]), [
    ["我正在深海裡泡著看大家打遊戲聊天啊，", "生氣"],
    ["放鬆中～你想聊什麼？", "生氣"], ["說吧。", "害羞"],
  ]);
  await provider.close();
});

test("首句開播時插話會丟棄後續的語氣與內容", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  await runVoiceTurn(provider, "[tone:生氣]哼！[tone:害羞]好啦。", "哼！好啦。", ["[tone:生氣]哼！"], true);
  assert.deepEqual(calls.map(c => c.text), ["哼！"]);
});

test("語音串流提前播首句，跨批標記、延續及重設都不重播", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  const text = "[tone:生氣]哼！不理你了。[tone:害羞][ja]ありがとう[/ja]啦。[/tone]好吧。";
  const result = await runVoiceTurn(provider, text, "哼！不理你了。ありがとう啦。好吧。",
    ["[tone:", "[tone:生氣]哼！", "[tone:生氣]哼！不理你了。[to"]);
  assert.deepEqual(calls.map(c => [c.text, c.emotion ?? null]), [
    ["哼！", "生氣"], ["不理你了。", "生氣"], ["ありがとう", "害羞"], ["啦。", "害羞"], ["好吧。", null],
  ]);
  assert.equal(result.overlayTexts.filter(t => t === "哼！").length, 1);
});

const TAGGED_REPLY = "才沒有啦。[tone:害羞]日文的謝謝是[ja]ありがとう[/ja]啦。[tone:平常]好了不說了。";
const CLEAN_REPLY = "才沒有啦。日文的謝謝是ありがとう啦。好了不說了。";

test("VoiceChatPipeline：依 Provider 的 speechEmotions 決定是否要求語氣標記，並把每句的情緒傳給合成", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  const turn = await runVoiceTurn(provider, TAGGED_REPLY, CLEAN_REPLY);
  const section = buildSpeechEmotionPromptSection(provider.speechEmotions);
  assert.ok(section);
  // 提示段落緊接在語系標記規則之後，都在 system 的固定段落
  const langIndex = turn.prompts.indexOf(SPEECH_LANG_TAG_PROMPT_SECTION);
  assert.ok(langIndex >= 0);
  assert.equal(turn.prompts[langIndex + 1], section);
  assert.equal(turn.askedForTagged, true);
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text, c.emotion ?? null, c.speed]),
    [
      ["zh", "才沒有啦。", null, 1.1],
      ["zh", "日文的謝謝是", "害羞", 0.9],
      ["ja", "ありがとう", "害羞", 0.9],
      ["zh", "啦。", "害羞", 0.9],
      ["zh", "好了不說了。", null, 1.1],
    ],
  );
  // 字幕與日誌都看不到標記
  assert.ok(turn.overlayTexts.length >= 3);
  for (const text of [...turn.overlayTexts, ...turn.logs]) assert.ok(!/tone|\[ja\]/.test(text), text);
  assert.ok(turn.overlayTexts.includes("日文的謝謝是ありがとう啦。"));

  // 第二輪的提示段落與第一輪逐字相同（不隨輪次變動）
  const again = await runVoiceTurn(provider, "好喔。", "好喔。");
  assert.deepEqual(again.prompts, turn.prompts);
  await provider.close();
});

test("VoiceChatPipeline：回覆超過念出句數上限時，念出來的每一句仍帶正確（含延續）的情緒", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  // 上限是 5 句：第 6、7 句不念，後面的標記也不影響前面
  const tagged = "[tone:難過]第一句。第二句。第三句。[tone:生氣]第四句。第五句。第六句。[tone:害羞]第七句。";
  const clean = "第一句。第二句。第三句。第四句。第五句。第六句。第七句。";
  const turn = await runVoiceTurn(provider, tagged, clean);
  assert.deepEqual(
    calls.map((c) => [c.text, c.emotion ?? null]),
    [
      ["第一句。", "難過"],
      ["第二句。", "難過"],
      ["第三句。", "難過"],
      ["第四句。", "生氣"],
      ["第五句。", "生氣"],
    ],
  );
  for (const text of [...turn.overlayTexts, ...turn.logs]) assert.ok(!/tone/.test(text), text);
  await provider.close();
});

test("語音停用時不檢查情緒參考音檔案是否存在，但寫法錯誤照樣報錯", () => {
  const missing = "害羞=" + fx("missing.wav") + ",text=" + fx("nope.txt");
  const off = (emotions: string) => () =>
    loadAppConfig(gsvEnv({ VOICE_ENABLED: "false", TTS_GSV_EMOTIONS: emotions }));
  assert.doesNotThrow(off(missing));
  assert.throws(off("害羞"), configError(/格式錯誤/));
  assert.throws(off("害羞=" + fx("missing.wav") + ",mode=mix"), configError(/mode 只支援/));
  assert.throws(off("難過=" + fx("a.wav") + ";难过=" + fx("b.wav")), configError(/重複設定/));
  // 語音啟用時同一份設定會指出缺檔
  assert.throws(
    () => loadAppConfig(gsvEnv({ TTS_GSV_EMOTIONS: missing })),
    configError(/情緒「害羞」找不到參考音訊.*missing\.wav/),
  );
  // parseGsvEmotions 直接呼叫時預設仍會檢查
  assert.throws(() => parseGsvEmotions(missing), configError(/找不到參考音訊/));
  assert.equal(parseGsvEmotions(missing, "self", undefined, { checkFiles: false }).length, 1);
});

test("VoiceChatPipeline：沒有設定情緒的 Provider 不附語氣指引，模型誤輸出的標記也不會念出來", async () => {
  // gpt-sovits 沒設定情緒：只附語系標記指引；誤輸出的語氣標記被剝除，請求不帶 emotion
  const { provider, calls } = makeProvider([]);
  const turn = await runVoiceTurn(provider, TAGGED_REPLY, CLEAN_REPLY);
  assert.ok(turn.prompts.includes(SPEECH_LANG_TAG_PROMPT_SECTION));
  assert.ok(turn.prompts.every((p) => !p.includes("[tone:")));
  assert.deepEqual(
    calls.map((c) => [c.lang, c.text, "emotion" in c]),
    [
      ["zh", "才沒有啦。", false],
      ["zh", "日文的謝謝是", false],
      ["ja", "ありがとう", false],
      ["zh", "啦。", false],
      ["zh", "好了不說了。", false],
    ],
  );
  await provider.close();

  // 只宣告語系標記的 Provider（fish-rvc 的情形）：拿到的文字保留語系標記、沒有語氣標記，也沒有 emotion
  const fishInputs: Array<[string, TtsSynthesizeOptions]> = [];
  const fishLike: TtsProvider = {
    name: "fish-like",
    defaultVoice: "x",
    speechLangTags: true,
    async synthesizeToPcm48k(text, options = {}) {
      fishInputs.push([text, options]);
      return generateTestTonePcm(80, 0.2);
    },
  };
  const fishTurn = await runVoiceTurn(fishLike, TAGGED_REPLY, CLEAN_REPLY);
  assert.ok(fishTurn.prompts.every((p) => !p.includes("[tone:")));
  assert.deepEqual(fishInputs.map(([text]) => text), ["才沒有啦。", "日文的謝謝是[ja]ありがとう[/ja]啦。", "好了不說了。"]);
  assert.ok(fishInputs.every(([, options]) => !("emotion" in options)));

  // 沒有任何旗標的 Provider（edge、openai 的情形）：不要求帶標記的回覆，念的是剝除後的文字
  const plainInputs: string[] = [];
  const plain: TtsProvider = {
    name: "plain",
    defaultVoice: "x",
    async synthesizeToPcm48k(text) {
      plainInputs.push(text);
      return generateTestTonePcm(80, 0.2);
    },
  };
  const plainTurn = await runVoiceTurn(plain, TAGGED_REPLY, CLEAN_REPLY);
  assert.equal(plainTurn.askedForTagged, false);
  assert.equal(plainTurn.prompts.length, 1);
  assert.equal(plainInputs.join(""), CLEAN_REPLY);
  // 即使回覆端沒剝乾淨（防禦）：一般分句仍會把語氣標記拿掉
  const dirty: string[] = [];
  const dirtyTurn = await runVoiceTurn(
    { ...plain, synthesizeToPcm48k: async (text) => (dirty.push(text), generateTestTonePcm(80, 0.2)) },
    TAGGED_REPLY,
    "[tone:生氣]夠了喔！",
  );
  assert.equal(dirtyTurn.askedForTagged, false);
  assert.deepEqual(dirty, ["夠了喔！"]);
});

test("只宣告情緒、沒有宣告語系標記的 Provider 也拿得到每句的情緒", async () => {
  const inputs: Array<[string, string | undefined]> = [];
  const emotionOnly: TtsProvider = {
    name: "emotion-only",
    defaultVoice: "x",
    speechEmotions: ["害羞"],
    async synthesizeToPcm48k(text, options = {}) {
      inputs.push([text, options.emotion]);
      return generateTestTonePcm(80, 0.2);
    },
  };
  const turn = await runVoiceTurn(emotionOnly, "[tone:害羞]謝謝你啦。[tone:生氣]哼。", "謝謝你啦。哼。");
  assert.equal(turn.askedForTagged, true);
  assert.ok(!turn.prompts.includes(SPEECH_LANG_TAG_PROMPT_SECTION));
  assert.ok(turn.prompts.some((p) => p.includes("[tone:害羞]")));
  assert.deepEqual(inputs, [
    ["謝謝你啦。", "害羞"],
    ["哼。", undefined],
  ]);
});

// ───────────────────────── 對話引擎：回傳值、歷史與逐字稿 ─────────────────────────

class FakeCompleter {
  calls: ChatMessage[][] = [];
  constructor(private readonly handler: (n: number) => string) {}
  async complete(messages: ChatMessage[]): Promise<string> {
    this.calls.push(structuredClone(messages));
    return this.handler(this.calls.length);
  }
}

test("語音修正跳脫的 /lang 標記，字幕與歷史保留原文，合成保留語系和情緒", async () => {
  const raw = "[tone:害羞]好啦～/lang=ja\\\\[らぶって 言えず]\\……啊不是這首。";
  const completer = new FakeCompleter(() => raw);
  const engine = new ChatEngine({
    persona: "大肥魚", completer, contextTokens: 4000, maxOutputTokens: 200,
    historyMaxMessages: 20, queueMaxPending: 5, promptCacheLayout: true,
  });
  let tagged = "";
  const clean = await engine.reply("voice:1", "唱歌", "NICK", {onFormattedReply: text => { tagged = text; }});
  assert.equal(clean, "好啦～らぶって 言えず……啊不是這首。");
  const [speech] = splitTaggedSpeechSentences(tagged, 45, ["害羞"]);
  assert.equal(speech?.emotion, "害羞");
  assert.equal(speech?.displayText, clean);
  assert.equal(speech?.ttsInput, "好啦～[ja]らぶって 言えず[/ja]……啊不是這首。");
  await engine.reply("voice:1", "再一次");
  assert.ok(completer.calls[1]?.some(m => m.role === "assistant" && m.content === clean));
});

test("ChatEngine：語氣標記只經 onFormattedReply 交給語音，回傳值、歷史與下一輪 prompt 都沒有", async () => {
  for (const promptCacheLayout of [true, false]) {
    const completer = new FakeCompleter((n) =>
      n === 1 ? "[tone:害羞]日文的謝謝是[ja]ありがとう[/ja]啦。[tone:平常]好了。" : "[tone:生氣]夠了喔！[tone:害",
    );
    const engine = new ChatEngine({
      persona: "你是大肥魚",
      completer,
      contextTokens: 4000,
      maxOutputTokens: 200,
      historyMaxMessages: 20,
      queueMaxPending: 5,
      promptCacheLayout,
    });
    let formatted = "";
    const first = await engine.reply("voice:1", "謝謝怎麼說", "NICK", {
      onFormattedReply: (text) => {
        formatted = text;
      },
    });
    assert.equal(first, "日文的謝謝是ありがとう啦。好了。");
    assert.match(formatted, /^\[tone:害羞\]日文的謝謝是\[ja\]ありがとう\[\/ja\]啦。\[tone:平常\]好了。$/);

    // 文字頻道（沒有 onFormattedReply）同樣拿到剝除後的文字，殘缺標記也清掉
    const second = await engine.reply("voice:1", "再一次");
    assert.equal(second, "夠了喔！");
    await engine.reply("voice:1", "第三輪");
    for (const call of completer.calls) {
      for (const message of call) {
        const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
        assert.ok(!/\[tone|\[ja\]/.test(content), content);
      }
    }
    const lastCall = completer.calls.at(-1)!;
    assert.ok(lastCall.some((m) => m.role === "assistant" && m.content === "日文的謝謝是ありがとう啦。好了。"));
    assert.ok(lastCall.some((m) => m.role === "assistant" && m.content === "夠了喔！"));
  }
});

test("生氣回嗆時心情標記不阻塞語音首句，聲線照用生氣", async () => {
  const { provider, calls } = makeProvider(sampleEmotions());
  await runVoiceTurn(provider, "[tone:生氣]有完沒完啊？", "有完沒完啊？",
    ["[mood:火", "[mood:火大][tone:生氣]有完沒完啊？"]);
  assert.deepEqual(calls.map(c => [c.text, c.emotion]), [["有完沒完啊？", "生氣"]]);
});
