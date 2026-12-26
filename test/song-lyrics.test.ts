import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ActivityStageHub, type ActivityStageMessage } from "../src/activity/stage-hub.js";
import {
  LYRICS_RETRY_MS, alignLyrics, alignPhrases, attachLyrics, findLyrics, lyricsAt, lyricsCandidates, lyricsQueries, lyricsRecord,
  parseLrc, readLyricsRecord, songMeta, type LyricLine,
} from "../src/voice/song-lyrics.js";
import { GiantRvcRenderer } from "../src/voice/song-renderer.js";

const SECOND = 192000;
const signal = () => new AbortController().signal;

test("LRC：多重時間標記、兩三位小數、偏移、製作資訊與空行", () => {
  const lines = parseLrc([
    "[ar:someone]", "[offset:+500]", "[00:10.50][01:00.123] hello <00:11.00>wo\u{7}rld <b>!</b>",
    "[00:12.5]", "[00:05.00] 作词 : someone", "[00:06.00]Music by: someone", "[00:20:25] colon", "[00:20.25] translation",
  ].join("\r\n"));
  assert.deepEqual(lines, [
    { t: 10000, text: "hello world !" }, { t: 19750, text: "colon" }, { t: 59623, text: "hello world !" },
  ]);
  assert.equal([...parseLrc("[00:01.00]" + "啊".repeat(300))[0]!.text].length, 200);
  assert.equal(parseLrc(Array.from({ length: 500 }, (_, i) => `[${Math.floor(i / 60)}:${i % 60}.00]la`).join("\n")).length, 400);
});

test("簡體歌詞轉臺灣繁體，含假名的日文歌整首不轉", () => {
  assert.deepEqual(parseLrc("[00:01.00]故事的小黄花").map(l => l.text), ["故事的小黃花"]);
  assert.deepEqual(parseLrc("[00:01.00]会話の天気\n[00:02.00]音楽").map(l => l.text), ["会話の天気", "音楽"]);
});

test("影片標題清成查詢", () => {
  assert.deepEqual(lyricsQueries("周杰倫 Jay Chou【青花瓷 Blue and White Porcelain】-Official Music Video")[0],
    { track: "青花瓷", artist: "周杰倫" });
  assert.deepEqual(lyricsQueries("MP魔幻力量【射手Marksman】MV官方完整版-三立偶像劇插曲")[0], { track: "射手", artist: "MP魔幻力量" });
  assert.deepEqual(lyricsQueries("YOASOBI「夜に駆ける」 Official Music Video")[0], { track: "夜に駆ける", artist: "YOASOBI" });
  assert.deepEqual(lyricsQueries("【MV】Lemon - 米津玄師 (Official Video)").slice(0, 2),
    [{ track: "米津玄師", artist: "Lemon" }, { track: "Lemon", artist: "米津玄師" }]);
  assert.deepEqual(lyricsQueries("Addiction / 角巻わため(Cover)").at(-1), { track: "Addiction" });
  assert.deepEqual(lyricsQueries("raindance (feat. KanataN)"), [{ q: "raindance" }]);
  assert.ok(lyricsQueries("a - b - c【d】「e」").length <= 8);
});

test("引號裡的摘句與作品名稱不當歌名", () => {
  const tracks = (title: string) => lyricsQueries(title).map(query => query.track);
  assert.deepEqual(lyricsQueries("十年 - 陳奕迅『懷抱既然不能逗留』【動態歌詞Lyrics】")[0], { track: "陳奕迅", artist: "十年" });
  assert.ok(!tracks("十年 - 陳奕迅『懷抱既然不能逗留』").includes("懷抱既然不能逗留"));
  assert.ok(!tracks("MC HotDog - MC來了「臺北下了雪你說那是保麗龍，耶誕夜的配色也不配黃綠紅」").some(t => t?.includes("保麗龍")));
  assert.deepEqual(lyricsQueries("アニメ『怪獣８号』ノンクレジットOP｜YUNGBLUD「Abyss」｜毎週土曜23時～放送")[0],
    { track: "Abyss", artist: "YUNGBLUD" });
  assert.deepEqual(lyricsQueries("【章魚哥】怪物")[0], { track: "怪物", artist: "章魚哥" });
  assert.deepEqual(lyricsQueries("任賢齊【對面的女孩看過來 Look over here, girl】")[0], { track: "對面的女孩看過來", artist: "任賢齊" });
});

test("清掉標題雜訊並換字形再查，請求數有上限", () => {
  assert.deepEqual(lyricsQueries("好樂團 GoodBand－他們說我是沒有用的年輕人 Live in Zepp New Taipei 2023")[0],
    { track: "他們說我是沒有用的年輕人", artist: "好樂團" });
  assert.deepEqual(lyricsQueries("MV Reol - '1LDK' Music Video")[0], { track: "1LDK", artist: "Reol" });
  assert.deepEqual(lyricsQueries("告五人 Accusefive  醜人多作怪 Mischief  Official Music Video")[0],
    { track: "醜人多作怪", artist: "告五人" });
  assert.deepEqual(lyricsQueries("🍄因為你別急哭🍄#mario #歌"), [{ q: "因為你別急哭" }, { q: "因为你别急哭" }]);
  assert.deepEqual(lyricsQueries("周杰倫 擱淺 歌詞（繁體中文）").filter(q => q.track), [
    { track: "擱淺", artist: "周杰倫" }, { track: "搁浅", artist: "周杰伦" },
  ]);
  assert.ok(lyricsQueries("揽佬 SKAI ISYOURGOD—八方来财·因果").some(q => q.track === "八方来财"));
  assert.ok(lyricsQueries("美秀集團 Amazing Show－愛情的大壞蛋 Bastards of Love").length <= 8);
});

test("影片資訊的歌名與歌手優先，沒有時用頻道名稱當歌手線索", () => {
  const meta = songMeta({ track: "Syrup", artist: "Reol, X", artists: ["Reol", "X"], channel: "Reol Official" });
  assert.deepEqual(meta, { track: "Syrup", artist: "Reol", channel: "Reol Official" });
  assert.deepEqual(lyricsQueries("Syrup", meta)[0], { track: "Syrup", artist: "Reol" });
  assert.deepEqual(lyricsQueries("サーチライト", songMeta({ channel: "CLAN QUEEN - Topic" }))[0],
    { track: "サーチライト", artist: "CLAN QUEEN" });
  assert.equal(songMeta({ title: "x", track: null }), undefined);
});

test("比對歌名：繁簡相同、英文要整個詞、頻道名稱不算歌名", () => {
  const ids = (title: string, trackName: string, channel?: string) =>
    lyricsCandidates([record({ trackName })], title, 200, 2, { channel }).length;
  assert.equal(ids("周杰倫 擱淺", "搁浅"), 1);
  assert.equal(ids("【ED】じょしらく", "Ed"), 0);
  assert.equal(ids("Bedtime", "Time"), 0);
  assert.equal(ids("Bling-Bang-Bang-Born", "Bling Bang Bang Born"), 1);
  assert.equal(ids("Syrup", "Reol", "Reol"), 0);
});

const record = (over: Record<string, unknown>) =>
  ({ id: 1, trackName: "晴天", artistName: "周杰倫", duration: 200, syncedLyrics: "[00:01.00]a", ...over });

test("候選要有同步歌詞、歌名在標題裡、長度接近，歌手相符者優先", () => {
  const found = lyricsCandidates([
    record({ id: 1, artistName: "someone" }), record({ id: 2, duration: 210 }), record({ id: 3, duration: 231 }),
    record({ id: 4, syncedLyrics: null }), record({ id: 5, trackName: "別首歌" }), record({ id: 6, instrumental: true }),
    record({ id: 7, trackName: "周杰倫 - 別首歌" }), null,
  ], "周杰伦 - 晴天 Official MV", 200, 30);
  assert.deepEqual(found.map(c => c.id), [2, 1]);
  assert.deepEqual(lyricsCandidates({ message: "x" }, "晴天", 200, 30), []);
});

/** 樂句起點不規則的合成人聲：每句唱 1.5 到 3 秒，段落間偶有長間奏。 */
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
    // 第八句之後是一段純音樂。
    frame += length + (i === 7 ? 400 : 8 + Math.floor(random() * 40));
  }
  return { levels, starts };
}

/**
 * 連續唱的合成人聲：句與句之間只換氣 200 ms（音量掉下去但 alignLyrics 認不出起點），
 * 每五句才停一次，中段有一段間奏。
 */
function continuous(seed: number) {
  let state = seed;
  const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
  const levels = new Float32Array(60 * 200);
  const lines: LyricLine[] = [];
  let frame = 300;
  for (let i = 0; frame < levels.length - 1500; i++) {
    const length = 40 + Math.floor(random() * 60);
    lines.push({ t: frame * 50, text: "啦".repeat(Math.ceil(length / 7)) });
    levels.fill(0.2, frame, frame + length);
    frame += length + (i === 11 ? 300 : i % 5 === 4 ? 12 : 4);
  }
  return { levels, lines };
}

const moved = (lines: LyricLine[], ms: number) => lines.map(line => ({ ...line, t: line.t + ms }));

test("連續唱：樂句起點對不上時改用換氣與顯示時段，只修正小幅位移", () => {
  const { levels, lines } = continuous(7);
  assert.equal(alignLyrics(lines.map(line => line.t), levels), undefined);
  for (const shift of [0, 2000, -2500]) {
    assert.equal(alignPhrases(moved(lines, -shift), levels)?.offsetMs, shift, "shift " + shift);
  }
  // 找得到但位移太大、別首歌、後半段版本不同、句數太少、沒有人聲。
  for (const shift of [8000, -15000]) assert.equal(alignPhrases(moved(lines, -shift), levels), undefined);
  for (const seed of [11, 23, 99, 1234]) assert.equal(alignPhrases(continuous(seed).lines, levels), undefined, "seed " + seed);
  const half = lines.length >> 1;
  for (const shift of [3000, 8000, 15000]) {
    assert.equal(alignPhrases([...lines.slice(0, half), ...moved(lines.slice(half), shift)], levels), undefined);
  }
  assert.equal(alignPhrases(lines.slice(0, 15), levels), undefined);
  assert.equal(alignPhrases(lines, new Float32Array(levels.length)), undefined);
});

test("查詢：備援對時只在沒有任何版本的樂句起點對得上時使用", async () => {
  const { levels, lines } = continuous(7);
  const body = (starts: LyricLine[]) => starts.map(line => stamp(line.t) + line.text).join("\n");
  const version = (id: number, syncedLyrics: string) =>
    ({ id, trackName: "歌名", artistName: "歌手", duration: 300, syncedLyrics });
  const calls: { url: URL; agent: string }[] = [];
  const found = await findLyrics("歌手 - 歌名", 300, levels, signal(),
    fakeFetch(() => [version(1, body(moved(lines, -2000)))], calls));
  assert.deepEqual([found?.id, found?.offsetMs], [1, 2000]);
  // 所有查詢都跑完才退回備援。
  assert.equal(calls.length, lyricsQueries("歌手 - 歌名").length);
  // 後面的查詢有版本通過原本的對時（只收停頓後起唱的句子），就用它。
  const clear = lines.filter((_, i) => i % 5 === 0 || i === 12);
  let asked = 0;
  const preferred = await findLyrics("歌手 - 歌名", 300, levels, signal(), fakeFetch(() =>
    [asked++ ? version(2, body(clear)) : version(1, body(moved(lines, -2000)))]));
  assert.equal(preferred?.id, 2);
});

test("對齊找回整體位移，含純音樂段落", () => {
  const { levels, starts } = vocals(7);
  for (const shift of [0, 3000, -8000, 15000]) {
    const delayed = alignLyrics(starts.map(t => t - shift), levels);
    assert.equal(delayed?.offsetMs, shift, "shift " + shift);
    assert.ok(delayed.confidence > 0.6);
  }
  // 超出搜尋範圍的位移找不到。
  assert.equal(alignLyrics(starts.map(t => t + 25000), levels), undefined);
});

test("抓錯歌、句數太少或沒有人聲時不採用", () => {
  const { levels, starts } = vocals(7);
  for (const seed of [11, 23, 99, 1234]) assert.equal(alignLyrics(vocals(seed).starts, levels), undefined, "seed " + seed);
  assert.equal(alignLyrics(starts.slice(0, 7), levels), undefined);
  assert.equal(alignLyrics(starts, new Float32Array(levels.length)), undefined);
  // 後半段是另一首歌。
  const half = starts.length >> 1;
  assert.equal(alignLyrics([...starts.slice(0, half), ...starts.slice(half).map((t, i) => t + 2500 + i * 700)], levels), undefined);
});

const stamp = (ms: number) => `[${Math.floor(ms / 60000)}:${(ms % 60000 / 1000).toFixed(2)}]`;
const lrc = (starts: number[]) => starts.map((t, i) => stamp(t) + "line " + i).join("\n");

function fakeFetch(body: (url: URL) => unknown, calls: { url: URL; agent: string }[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    calls.push({ url, agent: new Headers(init?.headers).get("user-agent")! });
    const result = body(url);
    return result instanceof Response ? result : Response.json(result);
  };
}

test("查詢：依音量軌校正時間，只送歌名與歌手", async () => {
  const { levels, starts } = vocals(7);
  const calls: { url: URL; agent: string }[] = [];
  const found = await findLyrics("歌手 - 歌名 (Official Video)", 200, levels, signal(), fakeFetch(() => [
    { id: 9, trackName: "歌名", artistName: "歌手", duration: 196, syncedLyrics: lrc(starts.map(t => t - 4000)) },
  ], calls));
  assert.equal(found?.offsetMs, 4000);
  assert.deepEqual(found.lines.map(l => l.t), starts);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url.origin + calls[0]!.url.pathname, "https://lrclib.net/api/search");
  assert.deepEqual([...calls[0]!.url.searchParams], [["track_name", "歌名"], ["artist_name", "歌手"]]);
  assert.equal(calls[0]!.agent, "SongLyricsClient/1.0");
});

test("查詢：位移遠超過版本長度差時不採用；沒有音量軌只收長度幾乎相同者", async () => {
  const { levels, starts } = vocals(7);
  const request = (duration: number, shift: number) => fakeFetch(() =>
    [{ id: 1, trackName: "歌名", artistName: "歌手", duration, syncedLyrics: lrc(starts.map(t => t - shift)) }]);
  assert.equal(await findLyrics("歌名", 200, levels, signal(), request(200, 9000)), undefined);
  assert.equal((await findLyrics("歌名", 200, undefined, signal(), request(201, 0)))?.offsetMs, 0);
  assert.equal(await findLyrics("歌名", 200, undefined, signal(), request(204, 0)), undefined);
  await assert.rejects(findLyrics("歌名", 200, levels, signal(), fakeFetch(() => new Response("", { status: 500 }))));
  await assert.rejects(findLyrics("歌名", 200, levels, signal(),
    fakeFetch(() => new Response("", { status: 429, headers: { "retry-after": "7" } }))), { retryMs: 7000 });
});

test("快取紀錄：查不到的期限內不重查，損壞的重查", () => {
  const miss = lyricsRecord(undefined, 1000);
  assert.deepEqual(readLyricsRecord(miss, 1000 + LYRICS_RETRY_MS - 1), { checkedAt: 1000, subtitlesChecked: false });
  assert.equal(readLyricsRecord(miss, 1000 + LYRICS_RETRY_MS), undefined);
  const lines = [{ t: 0, text: "a" }];
  assert.deepEqual(readLyricsRecord(lyricsRecord({ id: 1, offsetMs: 0, confidence: 1, lines }, 0), 1e15),
    { lines, checkedAt: 0, subtitlesChecked: false });
  for (const bad of ["", "{", "null", "{}", '{"version":1,"checkedAt":0,"lines":[]}']) {
    assert.equal(readLyricsRecord(bad, 1), undefined, bad);
  }
});

test("切片保留正在唱的那一句原本的起點（負值）", () => {
  const pcm = Buffer.alloc(SECOND);
  assert.equal(lyricsAt(pcm, 0), undefined);
  assert.equal(attachLyrics(pcm, []), false);
  assert.equal(attachLyrics(pcm, [{ t: 5, text: "a" }, { t: 5, text: "b" }]), false);
  assert.equal(attachLyrics(pcm, [{ t: 0, text: "" }]), false);
  const lines = [{ t: 1000, text: "a" }, { t: 5000, text: "b" }, { t: 30000, text: "c" }];
  assert.ok(attachLyrics(pcm, lines));
  assert.deepEqual(lyricsAt(pcm, 0), lines);
  assert.deepEqual(lyricsAt(pcm, 5), [{ t: 0, text: "b" }, { t: 25000, text: "c" }]);
  // 長間奏中續播：上一句的起點是負的，不會被當成剛開始。
  assert.deepEqual(lyricsAt(pcm, 20.03), [{ t: -15000, text: "b" }, { t: 10000, text: "c" }]);
  assert.deepEqual(lyricsAt(pcm, 99), [{ t: -69000, text: "c" }]);
  assert.ok(attachLyrics(pcm, lyricsAt(pcm, 20)!));
  lyricsAt(pcm, 0)![0]!.text = "x";
  assert.equal(lyricsAt(pcm, 0)![0]!.text, "b");
});

test("舞台嘴型包帶歌詞副本，一般狀態更新不重送，講話時沒有", () => {
  const hub = new ActivityStageHub({ now: () => 1000 });
  const messages: ActivityStageMessage[] = [];
  hub.setGuildChannel("g", "c");
  hub.subscribe("g", message => messages.push(message), "c");
  messages.length = 0;
  const pcm = Buffer.alloc(SECOND);
  const lines: LyricLine[] = [{ t: -100, text: "a", d: 400 }, { t: 500, text: "b" }];
  hub.startLipSync("g", pcm, new Float32Array(20), undefined, lines);
  const [start] = messages;
  assert.ok(start?.type === "lipsync_start");
  assert.deepEqual(start.lipSync.lyrics, lines);
  start.lipSync.lyrics![0]!.text = "x";
  assert.equal(hub.getSnapshot("g").lipSync!.lyrics![0]!.text, "a");
  messages.length = 0;
  hub.updateVoiceOverlay("g", "c", { state: "speaking", replyText: "唱歌中" });
  assert.ok(messages[0]?.type === "stage_update");
  assert.equal("lyrics" in messages[0].room.lipSync!, false);
  messages.length = 0;
  hub.startLipSync("g", pcm, undefined, undefined, lines);
  assert.ok(messages[0]?.type === "lipsync_start");
  assert.equal("lyrics" in messages[0].lipSync, false);
  hub.dispose();
});

/** 字幕先於歌詞庫，只等歌詞庫的佇列會太早。 */
const settled = async (renderer: GiantRvcRenderer) => { await Promise.all(renderer["lyricsJobs"].values()); };

async function fixture(t: { after(fn: () => Promise<void>): void }, settings: Record<string, unknown>, request: typeof fetch) {
  const dir = await mkdtemp(path.join(tmpdir(), "song-lyrics-"));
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
  // 影片一律沒有字幕，也不會呼叫到真的 yt-dlp。
  const ytDlp = async (args: string[]) => {
    await writeFile(args[args.indexOf("-o") + 1]! + ".info.json", "{}");
    return "";
  };
  const renderer = new GiantRvcRenderer(config, ytDlp, undefined, async () => undefined, request);
  t.after(async () => {
    renderer.close();
    await settled(renderer);
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const cached = async (videoId: string, title = "歌手 - 歌名") => {
    const song = { title, videoId };
    const output = await renderer["cachePath"](song);
    const pcmBytes = 200 * SECOND;
    const wav = Buffer.alloc(44 + pcmBytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + pcmBytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(SECOND, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(pcmBytes, 40);
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, wav);
    await writeFile(output + ".rms", Buffer.from(vocals(7).levels.buffer));
    return { song, output };
  };
  return { renderer, cached };
}

const hit = () => [{ id: 1, trackName: "歌名", artistName: "歌手", duration: 200, syncedLyrics: lrc(vocals(7).starts) }];

test("快取缺歌詞時不擋開唱，背景查到後下次播放才有", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const { renderer, cached } = await fixture(t, { youtube: true }, async () => {
    calls++;
    await gate;
    return Response.json(hit());
  });
  const { song, output } = await cached("UsjsYMo3O1Q");
  assert.equal(lyricsAt(await renderer.render(song, signal()), 0), undefined);
  assert.equal(lyricsAt(await renderer.render(song, signal()), 0), undefined);
  release();
  await settled(renderer);
  assert.equal(calls, 1, "同一首不重複查");
  assert.equal(JSON.parse(await readFile(output + ".lyrics.json", "utf8")).source, "lrclib");
  assert.equal(lyricsAt(await renderer.render(song, signal()), 0)?.length, vocals(7).starts.length);
  assert.equal(calls, 1);
});

test("保存的影片欄位會用在查詢上", async t => {
  const calls: { url: URL; agent: string }[] = [];
  const { renderer, cached } = await fixture(t, { lyrics: true }, fakeFetch(() => [], calls));
  const { song } = await cached("UsjsYMo3O1Q", "歌名");
  renderer["youtube"].describe("UsjsYMo3O1Q", { track: "歌名", artist: "歌手" });
  await renderer.render(song, signal());
  await settled(renderer);
  assert.deepEqual([...calls[0]!.url.searchParams], [["track_name", "歌名"], ["artist_name", "歌手"]]);
});

test("開關：未填沿用 youtube；查不到會記下且不重查", async t => {
  for (const [settings, expected] of [[{}, 0], [{ youtube: true, lyrics: false }, 0], [{ lyrics: true }, 1]] as const) {
    let calls = 0;
    const { renderer, cached } = await fixture(t, settings, async () => { calls++; return Response.json([]); });
    const { song, output } = await cached("UsjsYMo3O1Q", "歌名");
    await renderer.render(song, signal());
    await settled(renderer);
    await renderer.render(song, signal());
    await settled(renderer);
    assert.equal(calls, expected, JSON.stringify(settings));
    assert.equal(existsSync(output + ".lyrics.json"), expected > 0);
  }
  await assert.rejects(fixture(t, { lyrics: "yes" }, fetch));
});

test("查詢失敗不留紀錄、本次執行不再試；限流期間不發請求", async t => {
  let calls = 0, status = 500;
  const { renderer, cached } = await fixture(t, { lyrics: true }, async () => {
    calls++;
    return new Response("", { status });
  });
  const first = await cached("UsjsYMo3O1Q"), second = await cached("dQw4w9WgXcQ");
  for (let i = 0; i < 2; i++) {
    await renderer.render(first.song, signal());
    await settled(renderer);
  }
  assert.equal(calls, 1);
  assert.equal(existsSync(first.output + ".lyrics.json"), false);
  status = 429;
  await renderer.render(second.song, signal());
  await settled(renderer);
  await renderer.render(second.song, signal());
  await settled(renderer);
  assert.equal(calls, 2);
});

test("剛轉唱完會等查詢讓第一次播放就有歌詞，超過安全上限才不等", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let slow = false;
  const { renderer, cached } = await fixture(t, { lyrics: true }, async () => {
    if (slow) await gate;
    return Response.json(hit());
  });
  const load = async (videoId: string, waitMs: number) => {
    const { song, output } = await cached(videoId);
    const pcm = Buffer.alloc(200 * SECOND);
    // 正式流程在音量軌掛好後呼叫。
    const { attachVocalEnvelope } = await import("../src/voice/vocal-envelope.js");
    attachVocalEnvelope(pcm, await readFile(output + ".rms"));
    await renderer["firstLyrics"](output, song, pcm, signal(), waitMs);
    return lyricsAt(pcm, 0);
  };
  assert.ok(await load("UsjsYMo3O1Q", 10000));
  slow = true;
  assert.equal(await load("dQw4w9WgXcQ", 20), undefined);
  release();
});

test("查詢超過 10 秒仍會等到歌詞，等待時回報進度", async t => {
  let release!: () => void, asked!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { asked = resolve; });
  const { renderer, cached } = await fixture(t, { lyrics: true }, async () => {
    asked();
    await gate;
    return Response.json(hit());
  });
  const { song, output } = await cached("UsjsYMo3O1Q");
  const pcm = Buffer.alloc(200 * SECOND);
  const { attachVocalEnvelope } = await import("../src/voice/vocal-envelope.js");
  attachVocalEnvelope(pcm, await readFile(output + ".rms"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // renderer 用具名匯入的 sleep，要同步內建模組的匯出才會吃到假時鐘。
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  const stages: string[] = [];
  let returned = false;
  const waiting = renderer["firstLyrics"](output, song, pcm, signal(), undefined, undefined,
    stage => { stages.push(stage); }).then(() => { returned = true; });
  await requested;
  t.mock.timers.tick(60000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false);
  assert.deepEqual(stages, ["⑦ 查詢歌詞"]);
  release();
  await waiting;
  assert.equal(lyricsAt(pcm, 0)?.length, vocals(7).starts.length);
});
