import assert from "node:assert/strict";
import { test } from "node:test";import type { OverlayUpdate } from "../src/live2d/overlay.js";
import { VoiceChatPipeline } from "../src/voice/voice-chat.js";
import { FadeablePcmStream, type VoiceController } from "../src/voice/voice.js";
import { GiantRvcRenderer, parseSearchResult, type SongRenderer } from "../src/voice/song-renderer.js";

const song = { title: "ブレインロット", file: "test.wav" };

function setup(renderer?: SongRenderer, wakeWords = ["大肥魚"], stage = false, events: OverlayUpdate[] = []) {
  const played: Buffer[] = [];
  const lookups: string[] = [];
  let now = 1000;
  let renders = 0;
  const voice: VoiceController = {
    async join() { return { channelName: "房", testTonePlayed: false }; },
    leave: () => true, stopPlayback: () => true, playTestTone: () => true,
    getStatus: () => null, handleBotVoiceStateUpdate() {}, destroyAll() {},
    async playPcmAndWait(_guild, pcm, signal) {
      if (signal?.aborted) return false;
      played.push(pcm);
      return true;
    },
  };
  const pipeline = new VoiceChatPipeline({
    voice, wakeWords, stagePlayerEnabled: stage, now: () => now, onLog() {},
    onOverlayEvent: event => events.push(event),
    asr: { name: "mock", async transcribe() { return ""; } },
    tts: { name: "mock", speechLangTags: true, defaultVoice: "mock", async synthesizeToPcm48k(text) { return Buffer.from(text); } },
    replier: { async reply() { return "一般回覆。"; }, resetChannel() {} },
    singing: renderer ?? {
      local: title => title === song.title ? song : undefined,
      async find(title) { lookups.push(title); return title === "未知" ? undefined : song; },
      async render() { renders++; return Buffer.from("music"); },
    },
  });
  function speak(text: string, userId = "u", channelId = "c", guildId = "g") {
    return pipeline.handleSpeechSegment({ userId, channelId, guildId, speaker: userId,
      liveTranscript: Promise.resolve(text), pcm48kStereo: Buffer.alloc(0),
      durationMs: 600, startedAt: now - 600, endedAt: now });
  }
  return { speak, played, lookups, pipeline, voice, renders: () => renders, expire: () => { now += 91000; } };
}

test("點歌先問歌名，確認限定在原頻道的本人，單字確認只生效一次", async () => {
  const s = setup();
  await s.speak("大肥魚，你可以唱一首歌嗎？");
  assert.match(String(s.played[0]), /歌名/);
  await s.speak(song.title);
  assert.deepEqual(s.lookups, [song.title]);
  assert.match(String(s.played[1]), /ブレインロット/);
  await s.speak("好", "b");
  await s.speak("好", "u", "elsewhere");
  await s.speak("好", "u", "c", "g2");
  assert.equal(s.renders(), 0);
  await s.speak("好。");
  await s.speak("好。");
  assert.equal(s.renders(), 1);
  assert.equal(String(s.played.at(-1)), "music");
});

test("已知歌名能直接點歌。取消、過期和清除語音上下文都撤銷確認", async () => {
  const s = setup();
  for (const end of [() => s.speak("取消"), s.expire, () => s.pipeline.clearGuildContext("g"),
    () => s.pipeline.cancelGuild("g")]) {
    await s.speak("大肥魚，ブレインロット");
    await end();
    await s.speak("對");
  }
  assert.equal(s.lookups.length, 4);
  assert.equal(s.renders(), 0);
});

test("一般聊天不觸發點歌，找不到歌時不轉唱", async () => {
  const s = setup(undefined, []);
  await s.speak("我在唱歌");
  await s.speak("唱歌的部分怎麼樣");
  assert.equal(String(s.played[0]), "一般回覆。");
  await s.speak("點歌，未知");
  assert.deepEqual(s.lookups, ["未知"]);
  assert.match(String(s.played.at(-1)), /沒找到/);
  assert.equal(s.renders(), 0);
});

test("轉唱時閒聊不打斷，停止後即使推論延遲完成也不播放", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const done = Promise.withResolvers<Buffer>();
  const s = setup({ local: () => undefined, async find() { return song; },
    render(_, signal) { started.resolve(signal); return done.promise; } }, []);
  await s.speak("請唱 Brainrot");
  const running = s.speak("確認");
  const signal = await started.promise;
  await s.speak("好期待啊");
  assert.equal(signal.aborted, false);
  await s.speak("大肥魚，停一下");
  assert.equal(signal.aborted, true);
  done.resolve(Buffer.from("music"));
  await running;
  assert.equal(s.played.length, 2);
});

test("確認前只搜尋，確認後才使用原候選影片，失敗時不播放原唱或洩漏錯誤內容", async () => {
  const hit = { title: "候選曲", videoId: "UsjsYMo3O1Q" };
  let finds = 0;
  let selected;
  const s = setup({ local: () => undefined,
    async find() { finds++; return hit; },
    async render(candidate) { selected = candidate; throw new Error("PRIVATE"); },
  });
  await s.speak("大肥魚，點歌 某首新歌");
  assert.match(String(s.played[0]), /候選曲/);
  assert.equal(selected, undefined);
  await s.speak("就是這首");
  assert.equal(selected, hit);
  assert.equal(finds, 1);
  assert.equal(s.played.length, 3);
  assert.match(String(s.played[2]), /沒辦法/);
  assert.doesNotMatch(String(s.played[2]), /PRIVATE/);
});

test("接受不同曲長的單一影片，排除直播、待首播影片及無效路徑", () => {
  const hit = { title: "My Song", id: "UsjsYMo3O1Q", duration: 125 };
  for (const duration of [0.5, 125, 361, 7200, undefined]) {
    assert.deepEqual(parseSearchResult(JSON.stringify({ ...hit, duration })), { title: hit.title, videoId: hit.id });
  }
  for (const patch of [{ live_status: "is_live" }, { live_status: "is_upcoming" }, { id: "../foo.mp3" }]) {
    assert.equal(parseSearchResult(JSON.stringify({ ...hit, ...patch })), undefined);
  }
  assert.equal(parseSearchResult(""), undefined);
});

test("本機③整首音訊經點歌和確認後交給 Discord 的 PCM 串流", {
  skip: !process.env.TEST_GIANT_RVC_CONFIG,
}, async () => {
  const r = new GiantRvcRenderer(process.env.TEST_GIANT_RVC_CONFIG!);
  assert.ok(r.local(song.title));
  const s = setup(r);
  await s.speak("大肥魚，唱ブレインロット");
  assert.equal(s.played.length, 1);
  assert.match(String(s.played[0]), /\[ja\]ブレインロット\[\/ja\]/);
  await s.speak("對");
  const pcm = s.played.at(-1)!;
  assert.equal(pcm.length, 125 * 192000);
  let bytes = 0;
  for await (const block of new FadeablePcmStream(pcm)) bytes += block.length;
  assert.equal(bytes, pcm.length + 3 * 3840);
});

test("語音點歌也會說明影片無法觀看的原因", async () => {
  const { processFailure } = await import("../src/voice/song-error.js");
  const s = setup({ local: () => undefined,
    async find() { throw processFailure("yt-dlp", {}, "Private video PRIVATE_DATA"); },
    async render() { throw Error("不應轉唱"); },
  });
  await s.speak("大肥魚，點歌 某首新歌");
  assert.match(String(s.played[0]), /私人影片/);
  assert.doesNotMatch(String(s.played[0]), /PRIVATE_DATA/);
});

test("語音點歌僅在正式唱歌時顯示舞台控制，點歌者離開後結束暫停中的歌曲並收起", async () => {
  const s = setup({
    local: () => song, async find() { return song; }, async render() { return Buffer.alloc(192000 * 6); },
  }, [], true);
  const act = s.pipeline.activityPlayer.bind(s.pipeline);
  s.voice.getStatus = () => ({ guildId: "g", channelId: "c", channelName: "房", connected: true,
    listening: false, playing: false, daveEnabled: true });
  const started = Promise.withResolvers<void>();
  const playback = {
    position: 1, paused: false, volume: 100,
    pause() { this.paused = true; return true; }, resume() { this.paused = false; return true; },
    seek(value: number) { this.position = value; }, setVolume(value: number) { this.volume = value; },
  };
  s.voice.playPcmAndWait = async (_guild, _pcm, signal, attach) => {
    if (!attach) return true;
    attach(playback);
    started.resolve();
    return new Promise(resolve => signal!.addEventListener("abort", () => resolve(false), { once: true }));
  };
  await s.speak("點歌，ブレインロット");
  assert.equal(act("g", "u", "c"), undefined);
  const songTask = s.speak("確認");
  await started.promise;
  const track = act("g", "u", "c");
  assert.ok(track?.canControl && track.songId);
  assert.equal(track.duration, 6);
  const pause = { action: "pause", songId: track.songId } as const;
  assert.ok(act("g", "v", "c", pause)?.error);
  assert.equal(playback.paused, false);
  assert.ok(act("g", "u", "c", pause)?.paused);
  s.pipeline.songMemberLeft("g", "u", "c");
  await songTask;
  assert.equal(act("g", "u", "c"), undefined);
});

test("語音點歌準備階段顯示點歌者和歌名，開唱與中途停止後清掉", async () => {
  for (const stop of [false, true]) {
    const events: OverlayUpdate[] = [];
    const s = setup({
      local: () => song, async find() { return song; },
      async render(_, signal, progress) {
        progress?.("⑤ 混合伴奏與歌聲");
        if (stop) {
          s.pipeline.cancelGuild("g");
          assert.ok(signal.aborted);
        }
        return Buffer.from("music");
      },
    }, [], true, events);
    s.voice.getStatus = () => ({ guildId: "g", channelId: "c", channelName: "房", connected: true,
      listening: false, playing: false, daveEnabled: true });
    await s.speak("點歌，ブレインロット");
    events.length = 0;
    const task = s.speak("確認");
    await task;
    const preparing = events.find(event => event.replyText?.startsWith("準備中 5/7 混合伴奏與歌聲｜"))!;
    assert.deepEqual([preparing.speaker, preparing.userText], ["u", "點了《ブレインロット》"]);
    if (!stop) {
      const playing = events.find(event => event.replyText === "♪ " + song.title)!;
      assert.deepEqual([playing.speaker, playing.userText], ["", ""]);
    } else {
      assert.deepEqual([events.at(-1)!.state, events.at(-1)!.userText], ["idle", ""]);
    }
  }
});
