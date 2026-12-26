import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { lyricView } from "../src/activity/avatar-runtime.js";
import { SongError } from "../src/voice/song-error.js";
import { LYRICS_RETRY_MS, attachLyrics, lyricsAt, lyricsRecord, readLyricsRecord } from "../src/voice/song-lyrics.js";
import { GiantRvcRenderer } from "../src/voice/song-renderer.js";
import { lyricsLanguage, parseVtt, pickSubtitle, subtitleLyrics } from "../src/voice/song-subtitles.js";
import { SongYouTube } from "../src/voice/song-youtube.js";

const signal = new AbortController().signal;

test("解析字幕：去標籤、音符、音效與說話者標註，併行、去滾動重複、簡轉繁", () => {
  const vtt = [
    "WEBVTT", "Kind: captions", "",
    "NOTE 註解", "",
    "00:00:01.000 --> 00:00:02.000 align:start position:0%", "[♪♪♪]", "",
    "1", "00:00:03.000 --> 00:00:05.500", "<c.colorE5E5E5>♪ 故事的小黄花</c>", "从出生那年就飘着 ♪", "",
    "00:05.600 --> 00:07.000", "（周杰倫）：童年的荡秋千 (music)", "",
    "00:00:07.000 --> 00:00:08.000", "童年的荡秋千", "",
    "00:00:07.900 --> 00:00:09.000", "童年的荡秋千", "随记忆 &amp; 晃 (喔)", "",
    "00:00:10.000 --> 00:00:11.000", "字幕：某人", "作詞：某人", "",
    "00:00:12.000 --> 00:00:11.000", "時間顛倒",
  ].join("\r\n");
  assert.deepEqual(parseVtt(vtt), [
    { t: 3000, text: "故事的小黃花 從出生那年就飄著", d: 2500 },
    { t: 5600, text: "童年的盪鞦韆", d: 2400 },
    { t: 7900, text: "隨記憶 & 晃 (喔)", d: 1100 },
  ]);
  assert.deepEqual(parseVtt("WEBVTT\n\n00:01.000 --> 00:02.000\n会話の天気\n").map(l => l.text), ["会話の天気"]);
});

const formats = [{ ext: "json3" }, { ext: "vtt" }];
const subtitles = (...langs: string[]) => Object.fromEntries(langs.map(lang => [lang, formats]));

test("選原文字幕：假名、影片標示的語言、歌名文字依序判斷，猜不準就不用", () => {
  assert.equal(lyricsLanguage("夜に駆ける", "en"), "ja");
  assert.equal(lyricsLanguage("Idol", "ja"), "ja");
  assert.equal(lyricsLanguage("青花瓷", undefined), "zh");
  assert.equal(lyricsLanguage("青花瓷", "en"), undefined);
  assert.equal(lyricsLanguage("Lemon", undefined), "en");
  const pick = (title: string, language: string | undefined, ...langs: string[]) =>
    pickSubtitle({ language, subtitles: subtitles(...langs) }, title);
  assert.equal(pick("晴天", undefined, "en", "zh-Hans", "zh-TW", "ja", "live_chat"), "zh-TW");
  // 機器聽出的語言常錯；漢字歌名附中文字幕時不被它帶偏。
  assert.equal(pick("晴天", "vi", "zh-TW"), "zh-TW");
  assert.equal(pick("晴天", "en", "zh-TW"), "zh-TW");
  assert.equal(pick("晴天", "en", "zh-TW", "en"), undefined);
  // 說明欄是日文的影片：漢字或英文歌名也是日文歌，不拿中英翻譯代替。
  const japanese = (title: string, ...langs: string[]) =>
    pickSubtitle({ description: "歌詞とミュージックビデオを公開しました。".repeat(3), subtitles: subtitles(...langs) }, title);
  assert.equal(japanese("最低界隈", "zh-Hant", "ja"), "ja");
  assert.equal(japanese("Amore", "ja"), "ja");
  assert.equal(japanese("No title", "en", "ja"), undefined);
  assert.equal(pickSubtitle({ channel: "なとり", subtitles: subtitles("en") }, "Serenade"), undefined);
  assert.equal(pick("晴天", "zh-Hant", "zh-CN", "zh-Hant"), "zh-Hant");
  assert.equal(pick("Never Gonna", "en", "de-DE", "en-GB", "en"), "en");
  assert.equal(pick("アイドル", "ja", "en", "zh-TW"), undefined, "只有翻譯");
  assert.equal(pick("アイドル", "ja", "live_chat"), undefined);
  assert.equal(pickSubtitle({ automatic_captions: subtitles("ja") }, "アイドル"), undefined, "不用自動字幕");
  assert.equal(pickSubtitle({ subtitles: { ja: [{ ext: "json3" }] } }, "アイドル"), undefined);
  assert.equal(pickSubtitle(null, "アイドル"), undefined);
});

/** 樂句起點不規則的合成人聲，與 song-lyrics 測試同一套做法。 */
function vocals(seed: number) {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const levels = new Float32Array(20 * 200);
  const starts: number[] = [];
  let frame = 300;
  for (let i = 0; frame < levels.length - 500; i++) {
    const length = 30 + Math.floor(random() * 30);
    starts.push(frame * 50);
    levels.fill(0.2, frame, frame + length);
    frame += length + (i === 7 ? 400 : 8 + Math.floor(random() * 40));
  }
  return { levels, starts };
}

const clock = (ms: number) => `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${(ms % 60000 / 1000).toFixed(3).padStart(6, "0")}`;
const vttOf = (starts: number[], text = "第幾句歌詞") =>
  "WEBVTT\n\n" + starts.map((t, i) => `${clock(t)} --> ${clock(t + 1200)}\n${text}${i}`).join("\n\n");

test("字幕要和人聲對得上，只容許約 1.5 秒修正", () => {
  const { levels, starts } = vocals(7);
  const good = subtitleLyrics(vttOf(starts.map(t => t - 500)), "zh-TW", 200, levels);
  assert.equal(good?.offsetMs, 500);
  assert.deepEqual(good.lines.map(l => l.t), starts);
  assert.equal(good.lines[0]!.d, 1200);
  assert.equal(subtitleLyrics(vttOf(starts.map(t => t - 5000)), "zh-TW", 200, levels), undefined, "位移太大");
  assert.equal(subtitleLyrics(vttOf(vocals(99).starts), "zh-TW", 200, levels), undefined, "旁白或別的內容");
  assert.equal(subtitleLyrics(vttOf(starts, "translated line "), "zh-TW", 200, levels), undefined, "語言標籤不符");
  assert.equal(subtitleLyrics(vttOf(starts.slice(0, 7)), "zh-TW", 200, levels), undefined);
  assert.equal(subtitleLyrics(vttOf(starts), "zh-TW", 200)?.offsetMs, 0, "沒有音量軌時原樣採用");
  assert.equal(subtitleLyrics(vttOf(starts, "謝謝大家。第"), "zh-TW", 200), undefined, "帶句號的旁白");
});

test("沒有清楚樂句起點的連續唱，整段時間吻合仍採用字幕", () => {
  // 每段連唱 12 秒、段間休息長短不一；段內換句沒有停頓，句首對齊認不出來。
  const levels = new Float32Array(20 * 200);
  const starts: number[] = [];
  for (const [from, length] of [[10, 24], [44, 36], [96, 24], [126, 48]] as const) {
    levels.fill(0.2, from * 20, (from + length) * 20);
    for (let second = from; second < from + length; second += 2) starts.push(second * 1000);
  }
  const cues = (times: number[]) => "WEBVTT\n\n" +
    times.map((ms, i) => `${clock(ms)} --> ${clock(ms + 2000)}\n第幾句歌詞${i}`).join("\n\n");
  assert.equal(subtitleLyrics(cues(starts), "zh-TW", 200, levels)?.offsetMs, 0);
  assert.equal(subtitleLyrics(cues(starts.map(ms => ms + 8000)), "zh-TW", 200, levels), undefined, "整體錯開");
});

test("顯示長度隨切片帶著走，舞台有 d 用 d、沒有照字數估計", () => {
  const pcm = Buffer.alloc(192000);
  assert.equal(attachLyrics(pcm, [{ t: 0, text: "a", d: 0 }]), false);
  assert.equal(attachLyrics(pcm, [{ t: 0, text: "a", d: 1.5 }]), false);
  assert.ok(attachLyrics(pcm, [{ t: 1000, text: "a", d: 20000 }, { t: 40000, text: "b" }]));
  assert.deepEqual(lyricsAt(pcm, 15), [{ t: -14000, text: "a", d: 20000 }, { t: 25000, text: "b" }]);
  const lines = lyricsAt(pcm, 0)!;
  assert.equal(lyricView(lines, 20000).now, "a", "比字數估計的 5 秒久");
  assert.equal(lyricView(lines, 22000).now, "");
  assert.equal(lyricView([{ t: 1000, text: "a", d: 1000 }], 2500).now, "");
  assert.equal(lyricView([{ t: 1000, text: "a" }], 2500).now, "a");
});

async function fixture(t: TestContext, settings: Record<string, unknown> = { youtube: true },
  library: () => unknown = () => []) {
  const dir = await mkdtemp(path.join(tmpdir(), "song-sub-"));
  const config = path.join(dir, "config.json");
  for (const name of ["weights/dfyUV100.pth", "hubert_base/pytorch_model.bin", "rmvpe/rmvpe.pt"]) {
    const file = path.join(dir, "assets", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  }
  await writeFile(config, JSON.stringify({
    giantPython: dir, giantYaml: config, giantWeights: config, giantImports: [], rvcPython: dir,
    rvcRoot: dir, rvcIndex: config, songs: [], secondLeadDir: false, ...settings,
  }));
  const calls: string[] = [];
  const behavior = {
    manual: true,
    error: undefined as SongError | undefined,
  };
  const ytDlp = async (args: string[]) => {
    const output = args[args.indexOf("-o") + 1]!;
    const fetching = args.includes("--load-info-json");
    calls.push(fetching ? "subtitle" : "info");
    assert.ok(args.includes("--skip-download"));
    assert.equal(args.includes("--write-auto-subs"), false);
    if (behavior.error) throw behavior.error;
    if (fetching) await writeFile(output + ".zh-TW.vtt", vttOf(vocals(7).starts));
    else {
      await writeFile(output + ".info.json", JSON.stringify(
        { language: "zh", subtitles: behavior.manual ? subtitles("zh-TW") : {} }));
    }
    return "";
  };
  const renderer = new GiantRvcRenderer(config, ytDlp, undefined, async () => undefined, async () => {
    calls.push("lrclib");
    return Response.json(library());
  });
  t.after(async () => {
    renderer.close();
    await renderer["lyricsTail"];
    await Promise.all(renderer["lyricsJobs"].values());
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const cached = async (videoId = "UsjsYMo3O1Q") => {
    const song = { title: "歌名", videoId };
    const output = await renderer["cachePath"](song);
    const bytes = 200 * 192000;
    const wav = Buffer.alloc(44 + bytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + bytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes, 40);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, wav);
    await writeFile(output + ".rms", Buffer.from(vocals(7).levels.buffer));
    return { song, output };
  };
  const play = async (song: Parameters<GiantRvcRenderer["render"]>[0]) => {
    const pcm = await renderer.render(song, signal);
    await renderer["lyricsTail"];
    await Promise.all(renderer["lyricsJobs"].values());
    return lyricsAt(pcm, 0);
  };
  const record = async (output: string) => JSON.parse(await readFile(output + ".lyrics.json", "utf8"));
  return { dir, renderer, calls, behavior, cached, play, record };
}

test("先看字幕，合用就不查歌詞庫，之後直接用快取", async t => {
  const { calls, cached, play, record } = await fixture(t);
  const { song, output } = await cached();
  assert.equal(await play(song), undefined, "不拖慢開唱");
  assert.deepEqual(calls, ["info", "subtitle"]);
  const saved = await record(output);
  assert.equal(saved.source, "youtube");
  assert.equal((await play(song))?.[0]?.d, 1200);
  assert.equal(calls.length, 2);
});

const found = () => [{ id: 1, trackName: "歌名", artistName: "歌手", duration: 200,
  syncedLyrics: vocals(7).starts.map((ms, i) => `[${clock(ms)}]line ${i}`).join("\n") }];

test("歌詞關閉或不准連 YouTube 時不抓字幕", async t => {
  const offline = await fixture(t, { youtube: false, lyrics: true }, found);
  const first = await offline.cached();
  await offline.play(first.song);
  await offline.play(first.song);
  assert.deepEqual(offline.calls, ["lrclib"]);
  assert.equal((await offline.record(first.output)).source, "lrclib");
  const off = await fixture(t, { youtube: true, lyrics: false });
  await off.play((await off.cached()).song);
  assert.deepEqual(off.calls, []);
});

test("舊的歌詞庫紀錄補看一次字幕：有就換掉，沒有就保留且不再問", async t => {
  const offset = async (manual: boolean) => {
    const { calls, behavior, cached, play, record } = await fixture(t, { youtube: true }, found);
    behavior.manual = manual;
    const { song, output } = await cached();
    const lines = [{ t: 1000, text: "舊歌詞" }];
    await writeFile(output + ".lyrics.json", lyricsRecord({ offsetMs: 0, confidence: 1, lines }));
    assert.equal((await play(song))?.[0]?.text, "舊歌詞", "查詢期間照常顯示");
    await play(song);
    return { calls, saved: await record(output) };
  };
  const replaced = await offset(true);
  assert.deepEqual(replaced.calls, ["info", "subtitle"]);
  assert.equal(replaced.saved.source, "youtube");
  const kept = await offset(false);
  assert.deepEqual(kept.calls, ["info"]);
  assert.deepEqual([kept.saved.source, kept.saved.subtitlesChecked, kept.saved.lines[0].text], ["lrclib", true, "舊歌詞"]);
});

test("沒有人工字幕記下後期限內不重查", async t => {
  const { calls, behavior, cached, play, record } = await fixture(t);
  behavior.manual = false;
  const { song, output } = await cached();
  await play(song);
  await play(song);
  assert.deepEqual(calls, ["info", "lrclib"]);
  const saved = await record(output);
  assert.equal(saved.subtitlesChecked, true);
  assert.equal(readLyricsRecord(JSON.stringify(saved), saved.checkedAt + LYRICS_RETRY_MS), undefined);
});

test("冷卻中略過字幕，結束後只補字幕不重查歌詞庫", async t => {
  const { dir, calls, cached, play, record } = await fixture(t);
  const file = path.join(dir, "youtube.sqlite");
  const past = Date.now();
  const requests = new SongYouTube(file);
  await assert.rejects(requests.request("lookup", signal, async () => { throw new SongError("verification"); }));
  const { song, output } = await cached();
  await play(song);
  await play(song);
  assert.deepEqual(calls, ["lrclib"]);
  assert.equal((await record(output)).subtitlesChecked, undefined);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  db.prepare("UPDATE limits SET resume=?").run(past - 1);
  db.close();
  requests.close();
  await play(song);
  assert.deepEqual(calls, ["lrclib", "info", "subtitle"]);
});

test("字幕請求失敗不重試，本次執行不再請求", async t => {
  const { calls, behavior, cached, play, record } = await fixture(t);
  behavior.error = new SongError("network");
  const { song, output } = await cached();
  await play(song);
  await play(song);
  assert.deepEqual(calls, ["info", "lrclib"]);
  assert.equal((await record(output)).subtitlesChecked, undefined);
});
