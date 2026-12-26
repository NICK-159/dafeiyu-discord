import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { MessageFlags, type ButtonInteraction, type VoiceBasedChannel } from "discord.js";
import { handleSlashCommand } from "../src/discord/discord.js";
import { handlePlayerComponent, playerMessage, playerValue, privatePanel } from "../src/discord/song-player.js";
import type { OverlayUpdate } from "../src/live2d/overlay.js";
import { SongError } from "../src/voice/song-error.js";
import { SongYouTube } from "../src/voice/song-youtube.js";
import type { SongRenderer } from "../src/voice/song-renderer.js";
import { VoiceChatPipeline } from "../src/voice/voice-chat.js";
import type { SongPanel, SongView, PlayerCommand } from "../src/voice/song-queue.js";
import type { SongPlayback, VoiceController } from "../src/voice/voice.js";

function fixture(render?: SongRenderer["render"], overlay: Partial<ConstructorParameters<typeof VoiceChatPipeline>[0]> = {}) {
  const prepared: string[] = [];
  const plays: { guild: string; player: SongPlayback; finish: (ok: boolean) => void }[] = [];
  const messages = new Map<string, SongView[]>();
  const channels = new Map<string, string>();
  const voice: VoiceController = {
    getStatus: guildId => ({guildId, channelId: "vc", channelName: "房間", connected: true, listening: false, playing: false, daveEnabled: true}),
    async join() { throw Error(); }, leave: () => true, stopPlayback: () => true, playTestTone: () => false,
    handleBotVoiceStateUpdate() {}, destroyAll() {},
    playPcmAndWait(guild, _, signal, attach) {
      const player = {
        position: 12, paused: false, volume: 100,
        pause() { this.paused = true; return true; }, resume() { this.paused = false; return true; },
        seek(seconds: number) { this.position = seconds; }, setVolume(n: number) { this.volume = n; },
      };
      attach?.(player);
      return new Promise(resolve => {
        plays.push({ guild, player, finish: resolve });
        signal?.addEventListener("abort", () => resolve(false), { once: true });
      });
    },
  };
  const replier = { async reply() { throw Error("不應叫用 LLM"); }, resetChannel() {} };
  const pipeline = new VoiceChatPipeline({
    asr: null, tts: null, voice, replier, onLog() {}, ...overlay,
    singing: {
      local: () => undefined,
      async find(title) { return { title, file: title + ".wav" }; },
      render: render ?? (async (song, _, progress) => {
        prepared.push(song.title);
        progress?.("分軌中");
        if (song.title === "fail") throw new Error("PRIVATE");
        return Buffer.alloc(192000 * 30);
      }),
    },
  });
  function panel(key: string): SongPanel {
    const history: SongView[] = [];
    messages.set(key, history);
    return { key, async send(view) { history.push(view); } };
  }
  const last = (key: string) => messages.get(key)!.at(-1)!;
  const location = (user: string) => channels.get(user) ?? "vc";
  const controls = (user: string, command: Omit<PlayerCommand, "memberChannel">, guild = "g") =>
    pipeline.controlSong(guild, user, { ...command, memberChannel: async () => location(user) });
  const replies: string[] = [];
  const slash = (user: string, title: string, commandName = "sing", guildId = "g", key = title) =>
    handleSlashCommand({
      commandName, guildId, userId: user, channelId: "text",
      getStringOption: () => title,
      getMemberVoiceChannel: async () => ({ id: location(user) }) as VoiceBasedChannel,
      async deferReply(opts) { assert.equal(opts.flags, MessageFlags.Ephemeral); },
      async editReply(opts) { replies.push(opts.content); },
      async reply(opts) { assert.equal(opts.flags, MessageFlags.Ephemeral); replies.push(opts.content); },
      async confirmSong() { return "yes"; }, songPanel: panel(key),
    }, { mode: "whitelist", channels: new Set(["text"]) }, replier, { voice, voiceChat: pipeline });
  return { prepared, plays, channels, last, controls, slash, pipeline, panel, replies, messages };
}

test("三則 /sing 各自更新，依確認順序播放，預先轉唱後兩首並累計等待時間", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  const b = s.slash("v", "B");
  const c = s.slash("u", "C");
  await setImmediate();
  assert.deepEqual(s.prepared, ["A", "B", "C"]);
  assert.equal(s.plays.length, 1);
  assert.equal(s.last("A").phase, "playing");
  assert.equal(s.last("B").phase, "ready");
  assert.equal(s.last("B").waitSeconds, 18);
  assert.equal(s.last("C").ahead, 2);
  assert.equal(s.last("C").phase, "ready");
  assert.equal(s.last("C").waitSeconds, 48);
  await s.controls("u", { action: "pause" });
  assert.equal(s.last("C").waitSeconds, undefined);
  await s.controls("u", { action: "resume" });
  await s.controls("u", { action: "seek", value: 25 });
  assert.equal(s.last("B").waitSeconds, 5);
  assert.equal(s.last("C").waitSeconds, 35);
  await s.slash("u", "2", "player", "g", "reopen");
  assert.equal(s.last("reopen").id, s.last("C").id);
  await s.slash("v", "list", "queue");
  assert.match(s.replies[0]!, /A[\s\S]*B[\s\S]*C/);
  await s.slash("v", "stop", "stop");
  assert.match(s.replies[1]!, /其他人的歌/);
  assert.equal(s.last("A").phase, "playing");
  s.plays[0]!.finish(true);
  await a;
  await setImmediate();
  assert.equal(s.last("A").completed, true);
  assert.equal(s.last("B").phase, "playing");
  assert.equal(s.last("C").waitSeconds, 18);
  assert.equal(s.last("C").phase, "ready");
  assert.deepEqual(s.prepared, ["A", "B", "C"]);
  await s.slash("v", "skip", "skip");
  await b;
  await setImmediate();
  assert.match(s.last("B").status, /跳過/);
  assert.equal(s.last("reopen").phase, "playing");
  s.plays[2]!.finish(true);
  await c;
  assert.equal(s.last("reopen").completed, true);
  assert.equal(s.replies.length, 3);
});

test("前三首先後準備，播放推進、取消和預備失敗都會補位", async t => {
  const started: string[] = [];
  const gate = Promise.withResolvers<void>();
  const s = fixture(async song => {
    started.push(song.title);
    if (song.title === "B") await gate.promise;
    if (song.title === "E") throw new Error("fail");
    return Buffer.alloc(192000 * 30);
  });
  t.after(() => s.pipeline.cancelGuild("g"));
  const requests = Array.from("ABCDEFG", title => s.slash("u", title));
  await setImmediate();
  assert.deepEqual(started, ["A", "B"]);
  assert.equal(s.last("C").phase, "waiting");
  gate.resolve();
  await setImmediate();
  assert.deepEqual(started, ["A", "B", "C"]);
  assert.equal(s.last("D").phase, "waiting");
  await s.controls("u", { action: "skip" });
  await setImmediate();
  assert.equal(s.last("B").phase, "playing");
  assert.deepEqual(started, ["A", "B", "C", "D"]);
  await s.controls("u", { action: "cancel", id: s.last("C").id });
  await setImmediate();
  assert.deepEqual(started, ["A", "B", "C", "D", "E", "F"]);
  assert.equal(s.last("B").phase, "playing");
  assert.equal(s.last("D").phase, "ready");
  assert.match(s.last("E").status, /失敗/);
  assert.equal(s.last("F").phase, "ready");
  assert.equal(s.last("G").phase, "waiting");
  s.pipeline.cancelGuild("g");
  await Promise.all(requests);
});

test("控制限原點歌者、原伺服器和目前語音頻道，舊按鈕無法控制下一首", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  const id = s.last("A").id;
  const player = s.plays[0]!.player;
  assert.match((await s.controls("v", { action: "pause", id }))!, /自己/);
  assert.match((await s.controls("u", { action: "skip", id }, "other"))!, /結束/);
  s.channels.set("u", "elsewhere");
  assert.match((await s.controls("u", { action: "skip", id }))!, /語音頻道/);
  s.channels.delete("u");
  await s.controls("u", { action: "pause", id });
  assert.ok(player.paused);
  await s.controls("u", { action: "back", id });
  assert.equal(player.position, 2);
  await s.controls("u", { action: "forward", id });
  assert.equal(player.position, 12);
  await s.controls("u", { action: "seek", id, value: 24 });
  await s.controls("u", { action: "volume", id, value: 53 });
  await s.controls("u", { action: "resume", id });
  assert.equal(s.last("A").position, 24);
  assert.equal(s.last("A").volume, 53);
  assert.ok(!player.paused);
  assert.match((await s.controls("u", { action: "seek", id, value: 31 }))!, /範圍/);
  assert.match((await s.controls("u", { action: "volume", id, value: -1 }))!, /範圍/);
  await s.controls("u", { action: "restart", id });
  assert.equal(player.position, 0);
  s.plays[0]!.finish(true);
  await a;
  await s.controls("u", { action: "again", id, panel: s.panel("again") });
  await setImmediate();
  assert.notEqual(s.last("again").id, id);
  assert.match((await s.controls("u", { action: "skip", id }))!, /結束/);
  assert.equal(s.last("again").phase, "playing");
});

test("待播可以單獨取消，預先轉唱失敗不打斷當前歌曲，停止時清空整列", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  const b = s.slash("v", "B");
  const c = s.slash("v", "C");
  const d = s.slash("u", "fail");
  await setImmediate();
  await s.controls("v", { action: "cancel", id: s.last("B").id });
  await b;
  await setImmediate();
  assert.match(s.last("B").status, /取消/);
  assert.equal(s.last("C").phase, "ready");
  await s.controls("v", { action: "cancel", id: s.last("C").id });
  await Promise.all([c, d]);
  assert.match(s.last("fail").status, /失敗/);
  assert.doesNotMatch(s.last("fail").status, /PRIVATE/);
  assert.equal(s.last("A").phase, "playing");
  const next = s.slash("w", "E");
  await setImmediate();
  s.pipeline.cancelGuild("g");
  await Promise.all([a, next]);
  assert.equal(s.plays.length, 1);
  assert.match(s.last("E").status, /停止/);
  assert.match((await s.controls("w", { action: "queue" }))!, /沒有/);
});

test("不同伺服器獨立，限制每人十首、每個伺服器二十首", async t => {
  const s = fixture();
  t.after(() => { s.pipeline.cancelGuild("g"); s.pipeline.cancelGuild("h"); });
  const pending = Array.from({ length: 10 }, (_, i) => s.slash("0", String(i)));
  await setImmediate();
  await s.slash("0", "11th");
  await s.slash("0", "10", "player", "g", "tenth");
  assert.equal(s.last("tenth").id, s.last("9").id);
  pending.push(...Array.from({ length: 10 }, (_, i) => s.slash("1", String(i + 10))));
  await setImmediate();
  await s.slash("x", "full");
  assert.match(s.replies[0]!, /10 首/);
  assert.match(s.replies[1]!, /20 首/);
  const other = s.slash("u", "other", "sing", "h");
  await setImmediate();
  assert.equal(s.last("other").phase, "playing");
  s.pipeline.cancelGuild("g");
  await Promise.all(pending);
  assert.equal(s.last("other").phase, "playing");
  s.pipeline.cancelGuild("h");
  await other;
});

test("播放器按鈕、時間輸入、過期操作與重新整理", async () => {
  const id = "b03c06cb-7247-4350-b211-db148413dda2";
  const view: SongView = { id, title: "A", ahead: 0, status: "", phase: "playing", duration: 252, position: 92 };
  const payload = playerMessage(view);
  assert.match(payload.content, /1:32.*4:12/);
  assert.deepEqual(payload.allowedMentions.parse, []);
  assert.ok(payload.components.every(row => row.toJSON().components.length <= 5));
  assert.equal(playerValue("seek", "02:30"), 150);
  assert.equal(playerValue("seek", "100:05"), 6005);
  assert.equal(playerValue("seek", "1200"), 1200);
  assert.equal(playerValue("seek", "9999999999999999"), undefined);
  assert.equal(playerValue("seek", "02:60"), undefined);
  assert.equal(playerValue("volume", "95"), 95);
  assert.equal(playerValue("volume", "2:30"), undefined);
  let edits = 0;
  const edit = async () => { edits++; return { id: "message" }; };
  await privatePanel("message", Date.now() - 16 * 60000, edit).send(view);
  assert.equal(edits, 0);
  let ack = false;
  await handlePlayerComponent({
    customId: "player:refresh:" + id, user: { id: "u" },
    guild: { id: "g", voiceStates: { cache: new Map([["u", {channelId: "vc"}]]) } },
    message: { id: "message", flags: { has: (flag: number) => flag === MessageFlags.Ephemeral } },
    async deferUpdate() { ack = true; }, editReply: edit, createdTimestamp: Date.now(),
  } as unknown as ButtonInteraction, true, async (_, owner, cmd) => {
    assert.equal(owner, "u");
    assert.equal(await cmd.memberChannel(), "vc");
    assert.equal(cmd.id, id);
    await cmd.panel!.send(view);
    return undefined;
  });
  assert.ok(ack);
  assert.equal(edits, 1);
});

test("離開頻道會移除自己暫停和等待中的歌，繼續播放其他人的歌", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  await s.controls("u", { action: "pause", id: s.last("A").id });
  const b = s.slash("u", "B");
  const c = s.slash("v", "C");
  await setImmediate();
  s.pipeline.songMemberLeft("g", "u", "vc");
  await Promise.all([a, b]);
  await setImmediate();
  assert.match(s.last("A").status, /離開/);
  assert.match(s.last("B").status, /離開/);
  assert.equal(s.last("C").phase, "playing");
  s.plays[1]!.finish(true);
  await c;
});

test("私人訊息超過時限不影響播放，重新開啟後收到完播通知", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  const id = s.last("A").id;
  const edits: string[] = [];
  const panel = privatePanel("A", Date.now() - 16 * 60000, async payload => {
    edits.push(payload.content);
    return { id: "A" };
  });
  await s.controls("u", { id, action: "refresh", panel });
  await s.slash("u", "1", "player", "g", "recover");
  assert.equal(s.last("recover").id, id);
  assert.equal(s.plays.length, 1);
  assert.deepEqual(s.prepared, ["A"]);
  s.plays[0]!.finish(true);
  await a;
  assert.equal(s.last("recover").completed, true);
  assert.deepEqual(edits, []);
});

test("播放每五秒更新已播時間，暫停維持位置，結束停止更新", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const request = s.slash("u", "A");
  await setImmediate();
  const item = s.plays[0]!;
  item.player.seek(17);
  t.mock.timers.tick(5000);
  assert.equal(s.last("A").position, 17);
  await s.controls("u", { action: "pause", id: s.last("A").id });
  t.mock.timers.tick(10000);
  assert.equal(s.last("A").position, 17);
  assert.ok(s.last("A").paused);
  item.finish(true);
  await request;
  const count = s.messages.get("A")!.length;
  t.mock.timers.tick(20000);
  assert.equal(s.messages.get("A")!.length, count);
});

test("時間與音量按鈕只開啟對應的輸入視窗，沒有直接更動播放", async () => {
  for (const action of ["seek", "volume"]) {
    const id = "player:" + action + ":b03c06cb-7247-4350-b211-db148413dda2";
    let modal: {custom_id: string; components: unknown[]} | undefined;
    await handlePlayerComponent({
      customId: id, user: {id: "u"}, guild: {id: "g"},
      message: {id: "m", flags: {has: () => true}}, isButton: () => true,
      async showModal(builder: {toJSON: () => typeof modal}) { modal = builder.toJSON(); },
    } as unknown as ButtonInteraction, true, async () => assert.fail("不應直接更動播放"));
    assert.equal(modal?.custom_id, id);
    assert.equal(modal?.components.length, 1);
  }
});

test("同一則私人訊息慢速編輯也依序完成，不會以舊進度覆蓋完播", async () => {
  const hold = Promise.withResolvers<void>();
  const statuses: string[] = [];
  const panel = privatePanel("message", Date.now(), async payload => {
    if (!statuses.length) await hold.promise;
    statuses.push(payload.content);
    return {id:"message"};
  });
  const view: SongView = { id: "test", title: "A", phase: "preparing", status: "轉唱中", ahead: 0 };
  const progress = panel.send(view);
  const done = panel.send({...view, phase: "ended", status: "唱完了！", completed: true});
  hold.resolve();
  await Promise.all([progress, done]);
  assert.match(statuses[0]!, /轉唱中/);
  assert.match(statuses[1]!, /唱完了/);
});

test("舞台自動顯示當前點歌，私人訊息保留原控制，換歌時拒絕過期滑桿", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const act = s.pipeline.activityPlayer.bind(s.pipeline);
  assert.equal(act("g", "u", "vc"), undefined);
  const a = s.slash("u", "A");
  const b = s.slash("u", "B");
  await setImmediate();
  const songId = s.last("A").id;
  const buttons = JSON.stringify(playerMessage(s.last("A")));
  assert.match(buttons, /player:seek:/);
  assert.match(buttons, /player:volume:/);
  assert.doesNotMatch(buttons, /player:activity:/);
  const player = s.plays[0]!.player;
  const seek = { songId, action: "seek", value: 21.3 } as const;
  assert.equal(act("g", "u", "other", seek), undefined);
  assert.equal(act("other", "u", "vc", seek), undefined);
  assert.deepEqual(act("g", "v", "vc"), {
    title: "A", duration: 30, position: 12, paused: false, canControl: false,
  });
  assert.ok(act("g", "v", "vc", seek)?.error);
  assert.ok(act("g", "u", "vc", { ...seek, songId: s.last("B").id })?.error);
  assert.ok(act("g", "u", "vc", { ...seek, value: 30 })?.error);
  assert.ok(act("g", "u", "vc", { songId, action: "volume", value: -1 })?.error);
  assert.equal(player.position, 12);
  assert.equal(player.volume, 100);
  act("g", "u", "vc", seek);
  act("g", "u", "vc", { songId, action: "volume", value: 0 });
  await s.controls("u", { action: "pause", id: songId });
  assert.deepEqual(act("g", "u", "vc"), {
    title: "A", duration: 30, position: 21.3, paused: true, canControl: true, songId, volume: 0,
  });
  assert.equal(s.last("A").volume, 0);
  assert.equal(s.last("A").position, 21.3);
  s.plays[0]!.finish(true);
  await a;
  await setImmediate();
  assert.equal(act("g", "u", "vc")?.title, "B");
  assert.ok(act("g", "u", "vc", seek)?.error);
  assert.equal(s.plays[1]!.player.position, 12);
  s.plays[1]!.finish(true);
  await b;
  assert.equal(act("g", "u", "vc"), undefined);
});

test("私人 /sing 與 /player 依同一個重試期限倒數，取消後不再下載或編輯", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000000 });
  let calls = 0;
  const first = Promise.withResolvers<void>();
  const waits: number[] = [];
  const requests = new SongYouTube(":memory:", () => Date.now(), (ms, signal) => {
    waits.push(ms);
    if (waits.length === 1) return first.promise;
    return new Promise<void>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }, () => 0.5);
  const s = fixture((_song, signal, progress) => requests.request("download", signal, async () => {
    calls++;
    throw new SongError("network");
  }, progress));
  t.after(() => { s.pipeline.cancelGuild("g"); requests.close(); });
  const pending = s.slash("u", "A");
  await setImmediate();
  const id = s.last("A").id;
  assert.match(s.last("A").status, /11 秒後重試[\s\S]*重試 1\/3/);
  assert.match(JSON.stringify(playerMessage(s.last("A"))), /player:cancel:/);
  t.mock.timers.tick(3000);
  assert.match(s.last("A").status, /8 秒後重試/);
  await s.slash("u", "1", "player", "g", "reopened");
  assert.equal(s.last("reopened").status, s.last("A").status);
  t.mock.timers.tick(8000);
  first.resolve();
  await setImmediate();
  assert.deepEqual(waits, [11000, 33000]);
  assert.match(s.last("reopened").status, /33 秒後重試[\s\S]*重試 2\/3/);
  await s.controls("u", { action: "cancel", id });
  await pending;
  await setImmediate();
  assert.match(s.last("A").status, /已取消/);
  assert.equal(s.last("reopened").phase, "ended");
  const edits = s.messages.get("A")!.length;
  t.mock.timers.tick(120000);
  assert.equal(s.messages.get("A")!.length, edits);
  assert.equal(calls, 2);
});

test("佇列準備階段的舞台字幕顯示點歌者、歌名和步驟，開唱與停止後清掉", async t => {
  const events: OverlayUpdate[] = [];
  const gate = Promise.withResolvers<Buffer>();
  const s = fixture(async (song, _, progress) => {
    progress?.("⑤ 混合伴奏與歌聲");
    return song.title === "A" ? Buffer.alloc(192000 * 30) : gate.promise;
  }, {
    onOverlayEvent: event => events.push(event),
    resolveMemberName: (_, userId) => userId === "u" ? "小明" : undefined,
  });
  t.after(() => s.pipeline.cancelGuild("g"));
  const a = s.slash("u", "A");
  await setImmediate();
  const preparing = events.find(event => event.state === "thinking")!;
  assert.equal(preparing.speaker, "小明");
  assert.equal(preparing.userText, "點了《A》");
  assert.match(preparing.replyText!, /^準備中 5\/7 混合伴奏與歌聲｜/);
  const playing = events.find(event => event.state === "speaking")!;
  assert.deepEqual([playing.speaker, playing.userText, playing.replyText], ["", "", "♪ A"]);

  // 拿不到顯示名稱時只放歌名；停止時不能殘留。
  const b = s.slash("v", "B");
  s.plays[0]!.finish(true);
  await a;
  await setImmediate();
  s.pipeline.cancelGuild("g");
  await b;
  assert.deepEqual([events.at(-1)!.state, events.at(-1)!.speaker, events.at(-1)!.userText], ["idle", "", ""]);
});

test("舞台跳過僅限原點歌者與正確歌曲 ID，並前進至下一首", async t => {
  const s = fixture();
  t.after(() => s.pipeline.cancelGuild("g"));
  const act = s.pipeline.activityPlayer.bind(s.pipeline);
  const a = s.slash("u", "A");
  const b = s.slash("v", "B");
  await setImmediate();
  const idA = s.last("A").id;
  const idB = s.last("B").id;
  assert.ok(act("g", "v", "vc", { songId: idA, action: "skip" })?.error);
  assert.ok(act("g", "u", "vc", { songId: idB, action: "skip" })?.error);
  assert.equal(act("g", "u", "vc", { songId: idA, action: "skip" }), undefined);
  await a;
  await setImmediate();
  assert.match(s.last("A").status, /跳過/);
  assert.equal(act("g", "v", "vc")?.title, "B");
  s.plays[1]!.finish(true);
  await b;
});
