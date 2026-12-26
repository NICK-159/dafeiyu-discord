import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { MessageFlags, type VoiceBasedChannel, type Message } from "discord.js";
import { handleSlashCommand, type SlashCommandInteraction } from "../src/discord/discord.js";
import { confirmSong, mentionedSong, songInputError } from "../src/discord/song-request.js";
import { VoiceChatPipeline } from "../src/voice/voice-chat.js";
import { SongEstimate, SongTimings, remainingTime, preparingText, songRequest, songStep } from "../src/voice/song-eta.js";
import { GiantRvcRenderer, workerProgress, youtubeVideoId, type SongRenderer } from "../src/voice/song-renderer.js";
import { FadeablePcmStream, type VoiceController } from "../src/voice/voice.js";

const link = "https://youtu.be/UsjsYMo3O1Q?si=abc";
const song = { title: "ブレインロット", videoId: "UsjsYMo3O1Q" };
const policy = { mode: "whitelist" as const, channels: new Set(["text"]) };
const replier = { async reply() { throw Error("不應呼叫 LLM"); }, resetChannel() {} };

function setup(renderer?: SongRenderer) {
  const played: Buffer[] = [];
  const replies: string[] = [];
  const events: string[] = [];
  let member = "vc";
  const voice: VoiceController = {
    async join() { throw Error("不應自動加入"); },
    leave: () => true, stopPlayback: () => true, playTestTone: () => false,
    getStatus: guildId => ({ guildId, channelId: "vc", channelName: "房", connected: true,
      listening: false, playing: false, daveEnabled: true }),
    handleBotVoiceStateUpdate() {}, destroyAll() {},
    async playPcmAndWait(_guild, pcm, signal) {
      if (signal?.aborted) return false;
      events.push("play");
      played.push(pcm);
      return true;
    },
  };
  const voiceChat = new VoiceChatPipeline({
    voice, asr: null, tts: null, replier, onLog() {},
    singing: renderer ?? {
      local: () => undefined,
      async find(query) { events.push(query); return song; },
      async render(selected) { events.push("render:" + selected.title); return Buffer.from("music"); },
    },
  });
  const interaction: SlashCommandInteraction = {
    guildId: "g", userId: "u", channelId: "text", commandName: "sing",
    getStringOption: () => link,
    getMemberVoiceChannel: async () => member ? { id: member } as VoiceBasedChannel : null,
    async deferReply(opts) { assert.equal(opts.flags, MessageFlags.Ephemeral); events.push("defer"); },
    async editReply(opts) { replies.push(opts.content); },
    async reply(opts) { assert.equal(opts.flags, MessageFlags.Ephemeral); replies.push(opts.content); },
    async confirmSong(title) { events.push("confirm:" + title); return "yes"; },
  };
  const run = (override: Partial<SlashCommandInteraction> = {}) =>
    handleSlashCommand({ ...interaction, ...override }, policy, replier, { voice, voiceChat });
  return { run, events, played, replies, move: (channel: string) => { member = channel; } };
}

test("文字 /sing 先顯示曲名再轉唱，關閉 ASR 與 TTS 仍可點歌", async () => {
  const s = setup();
  await s.run();
  assert.deepEqual(s.events, ["defer", link, "confirm:" + song.title, "render:" + song.title, "play"]);
  assert.match(s.replies.at(-1)!, /唱完/);
  await s.run({ getStringOption: () => "星座になれたら" });
  assert.ok(s.events.includes("星座になれたら"));
});

test("未授權頻道、私訊、非同一語音頻道與無效網址都不搜尋", async () => {
  const s = setup();
  await s.run({ channelId: "blocked" });
  await s.run({ guildId: null });
  await s.run({ getStringOption: () => "https://example.com/a" });
  s.move("other");
  await s.run();
  assert.deepEqual(s.events, ["defer"]);
  assert.equal(s.played.length, 0);
});

test("確認逾時、取消、換頻道或中途 /stop 都不能在稍後開唱", async () => {
  const s = setup();
  await s.run({ confirmSong: async () => "expired" });
  assert.match(s.replies.at(-1)!, /逾時/);
  await s.run({ confirmSong: async () => "no" });
  assert.match(s.replies.at(-1)!, /取消/);
  await s.run({ confirmSong: async () => { s.move("other"); return "yes"; } });
  assert.match(s.replies.at(-1)!, /同一個/);
  s.move("vc");
  await s.run({ confirmSong: async () => { await s.run({ commandName: "stop" }); return "yes"; } });
  assert.match(s.replies.at(-1)!, /停止/);
  assert.ok(!s.events.some(e => e.startsWith("render")));
});

test("文字轉唱時不重複開工，處理途中離開頻道不播音", async () => {
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<Buffer>();
  const s = setup({ local: () => undefined, async find() { return song; },
    render() { start.resolve(); return finish.promise; } });
  const job = s.run();
  await start.promise;
  await s.run();
  assert.match(s.replies.at(-1)!, /稍後再試/);
  s.move("");
  finish.resolve(Buffer.from("music"));
  await job;
  assert.equal(s.played.length, 0);
});

test("YouTube 只取影片 ID，拒絕純清單、仿冒網域及非影片路徑", () => {
  const id = song.videoId;
  for (const url of [link, "<" + link + ">", "https://www.youtube.com/watch?v=" + id + "&list=RD" + id,
    "music.youtube.com/watch?v=" + id, "https://m.youtube.com/shorts/" + id]) {
    assert.equal(youtubeVideoId(url), id);
    assert.equal(songInputError(url), undefined);
    assert.equal(mentionedSong(url), url);
  }
  for (const invalid of ["https://youtube.com.example.com/watch?v=" + id,
    "https://youtube.com@elsewhere.invalid/watch?v=" + id, "https://youtube.com/playlist?list=" + id,
    "https://youtu.be/bad", "https://youtu.be/" + id + "/extra", "file:///tmp/song",
    "https://youtube.com/watch?v=" + id + "&v=" + id]) {
    assert.equal(youtubeVideoId(invalid), undefined);
    assert.ok(songInputError(invalid));
  }
  assert.equal(mentionedSong("點歌 晚餐歌"), "晚餐歌");
  assert.equal(mentionedSong("覺得這首歌如何 " + link), undefined);
});

test("文字確認按鈕只接受原點歌者，且只收一次", async () => {
  const collector = new EventEmitter();
  let acknowledged = false;
  const prompt = {
    createMessageComponentCollector(opts: { max: number; time: number; filter: (button: object) => boolean }) {
      assert.equal(opts.max, 1);
      assert.equal(opts.time, 90000);
      const button = { user: { id: "u" }, customId: "sing:yes", async deferUpdate() { acknowledged = true; } };
      assert.ok(opts.filter(button));
      assert.ok(!opts.filter({ ...button, user: { id: "other" } }));
      queueMicrotask(() => collector.emit("end", { first: () => button }));
      return collector;
    },
  } as unknown as Message;
  const answer = await confirmSong("u", song.title, new AbortController().signal, async opts => {
    assert.match(opts.content, /ブレインロット/);
    assert.deepEqual(opts.allowedMentions.parse, []);
    return prompt;
  });
  assert.equal(answer, "yes");
  assert.equal(acknowledged, true);
});

test("只將分軌實際完成段數轉成比例，不轉送子程序的其他輸出", () => {
  assert.match(workerProgress("DFY:split:4:10")!, /40%（4\/10 段）/);
  assert.equal(workerProgress("DFY:split:9:0"), undefined);
  assert.match(workerProgress("DFY:refine")!, /二次分離/);
  assert.match(workerProgress("DFY:refine:2:8")!, /二次分離 25%（2\/8 段）/);
  for (const line of ["DFY:refine:0:5", "DFY:refine:3:2", "DFY:refine:1:4:extra"]) {
    assert.equal(workerProgress(line), undefined);
  }
  assert.equal(workerProgress("DFY:unexpected"), undefined);
  assert.match(workerProgress("DFY:activity")!, /人聲活動/);
  assert.match(workerProgress("DFY:lead")!, /比對主唱與合軌音高/);
  assert.match(workerProgress("DFY:convert")!, /換聲/);
  assert.match(workerProgress("DFY:mix")!, /伴奏/);
});

test("二次分離進度可更新預估，不改變下一首一般歌曲的速度", () => {
  const history = new SongTimings();
  const job = new SongEstimate(history, 100, 0);
  job.block(1, 10, 8000);
  job.beginRvc(36000);
  job.beginRefine();
  assert.equal(job.refineBlock(1, 10, 46000), 70000);
  assert.equal(job.refineBlock(5, 10, 48000), 66000);
  assert.equal(job.refineBlock(10, 10, 50000), job.resumeRvc(50000));
  job.finish(100000);
  assert.equal(new SongEstimate(history, 100, 0).initial(), 41000);
});

test("剩餘時間包含換聲，依分軌速度修正，成功後校正下一首", () => {
  const history = new SongTimings();
  const job = new SongEstimate(history, 100, 0);
  assert.equal(job.initial(), 41000);
  assert.ok(job.block(1, 10, 8000) > 8000 + 15000);
  assert.ok(job.block(5, 10, 22000) > 41000);
  assert.equal(job.block(10, 10, 35000), 50000);
  assert.equal(job.beginRvc(36000), 51000);
  job.finish(60000);
  assert.ok(new SongEstimate(history, 100, 0).initial() > 41000);
  assert.equal(remainingTime(65000, 0), "預估還要 1 分 5 秒");
  assert.match(remainingTime(500, 1000), /超過預估/);
  assert.match(remainingTime(undefined), /估算/);
});

test("準備步驟顯示成幾分之幾，舞台聽到行帶點歌者和歌名", () => {
  assert.equal(songStep("① 轉換原曲音訊格式"), "1/7 轉換原曲音訊格式");
  assert.equal(songStep("⑦ 查詢歌詞"), "7/7 查詢歌詞");
  assert.equal(songStep("讀取已轉唱的快取"), "讀取已轉唱的快取");
  assert.equal(preparingText("⑤ 混合伴奏與歌聲", 3000, undefined, 0), "準備中 5/7 混合伴奏與歌聲｜預估還要 3 秒");
  assert.deepEqual(songRequest("曲名", "小明"), { speaker: "小明", userText: "點了《曲名》" });
  assert.deepEqual(songRequest("曲名"), { speaker: "", userText: "《曲名》" });
});

test("合成中只編輯最新進度，失敗時指出步驟，結束後停止更新", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = setup({ local: () => undefined, async find() { return song; },
    async render(_, __, report) {
      report!("② Giant 三軌分離 40%");
      report!("② Giant 三軌分離 50%", Date.now() + 30000);
      t.mock.timers.tick(3000);
      report!("④ RVC C 換聲");
      throw Error("internal");
    },
  });
  await s.run();
  assert.match(s.replies[1]!, /預估還要 .*秒.*已用.*\n2\/7 Giant 三軌分離 50%/);
  assert.match(s.replies.at(-1)!, /換聲.*失敗/);
  const count = s.replies.length;
  t.mock.timers.tick(6000);
  assert.equal(s.replies.length, count);
});

test("本機 /sing 貼上 YouTube 短連結後沿用原曲，輸出整首 PCM", {
  skip: !process.env.TEST_TEXT_SONG_CONFIG,
}, async () => {
  const renderer = new GiantRvcRenderer(process.env.TEST_TEXT_SONG_CONFIG!);
  const local = renderer.local(song.title);
  assert.ok(local);
  assert.equal(await renderer.find(link, new AbortController().signal), local);
  const s = setup(renderer);
  await s.run();
  assert.ok(s.events.includes("confirm:" + song.title));
  assert.ok(s.replies.some(text => /轉唱完成|已讀取快取/.test(text)));
  if (s.replies.some(text => text.includes("轉唱完成"))) {
    assert.ok(s.replies.some(text => text.includes("預估還要")));
    assert.ok(s.replies.some(text => text.includes("三軌分離")));
  }
  const pcm = s.played[0]!;
  assert.equal(pcm.length, 125 * 192000);
  let bytes = 0;
  for await (const block of new FadeablePcmStream(pcm)) bytes += block.length;
  assert.equal(bytes, pcm.length + 3 * 3840);
});

test("文字點歌收到驗證限制時顯示原因，不洩漏子程序內容", async () => {
  const { processFailure } = await import("../src/voice/song-error.js");
  const s = setup({ local: () => undefined,
    async find() { throw processFailure("yt-dlp", {}, "Sign in to confirm PRIVATE_DATA"); },
    async render() { throw Error("不應轉唱"); },
  });
  await s.run();
  assert.match(s.replies.join(""), /登入或驗證/);
  assert.doesNotMatch(s.replies.join(""), /PRIVATE_DATA/);
  assert.equal(s.played.length, 0);
});
