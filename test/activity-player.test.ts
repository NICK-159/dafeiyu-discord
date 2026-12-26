import assert from "node:assert/strict";
import { on, type EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createSongThumbnailLoader } from "../src/voice/song-thumbnail.js";
import { createRequire } from "node:module";
import { test } from "node:test";
import { ActivityServer } from "../src/activity/activity-server.js";
import { playbackCommand, subscribeStagePlayer } from "../src/activity/song-activity.js";
import { ActivityStageHub } from "../src/activity/stage-hub.js";

const room = {
  guildId: "100000000000000001", channelId: "200000000000000001",
  userId: "300000000000000001", songId: "request-A",
};
const listener = "300000000000000002";
const clientId = "500000000000000001";
const origin = "https://" + clientId + ".discordsays.com";
const state = { title: "A", duration: 120, position: 20, paused: false, volume: 80 };
const WsClient = createRequire(import.meta.url)("ws") as new (
  url: string, options: { origin: string; headers: Record<string, string> },
) => EventEmitter & { send(data: string): void; close(): void };

test("播放器僅接受指定操作及有效數值，不能由客戶端選擇控制對象", () => {
  for (const raw of ["", "null", "[]", "1", '{"action":"volume","songId":"request-A","value":1e999}',
    '{"action":"seek","songId":"request-A","value":1e999}']) {
    assert.equal(playbackCommand(raw), undefined);
  }
  for (const input of [
    { action: "seek", value: "20" }, { action: "seek", value: -1 },
    { action: "volume", value: 101 }, { action: "volume", value: -1 },
    { action: "pause", userId: "another" }, { action: "skip", value: 1 }, { action: "queue" },
  ]) assert.equal(playbackCommand(JSON.stringify({ ...input, songId: room.songId })), undefined);
  for (const input of [
    { action: "seek", value: 0 }, { action: "seek", value: 361.5 },
    { action: "volume", value: 100 }, { action: "pause" }, { action: "restart" }, { action: "skip" },
  ]) {
    assert.equal(playbackCommand(JSON.stringify(input)), undefined);
    const command = { ...input, songId: room.songId };
    assert.deepEqual(playbackCommand(JSON.stringify(command)), command);
  }
});

test("快取無法確認成員身分、訂閱停止或憑證過期時不執行操作", () => {
  const session = { ...room, exp: Date.now() + 60000 };
  const raw = JSON.stringify({ action: "pause", songId: room.songId });
  let calls = 0;
  let member: boolean | undefined;
  const songs = subscribeStagePlayer(session, () => { calls++; return; }, () => member, () => {});
  songs.command(raw);
  songs.stop();
  member = true;
  songs.command(raw);
  const expired = subscribeStagePlayer({ ...session, exp: 0 }, () => { calls++; return; }, () => true, () => {});
  expired.command(raw);
  expired.stop();
  assert.equal(calls, 0);
});

test("同一條舞台連線在點歌前後持續接收字幕和嘴型，只有點歌者收到控制權", { timeout: 12000 }, async t => {
  let member = true;
  let current: string | undefined;
  const actions: string[] = [];
  const snapshot = { ...state };
  const hub = new ActivityStageHub();
  const server = new ActivityServer({
    host: "127.0.0.1", port: 0, fadeMs: 5000, clientId, clientSecret: "fixture", hub,
    strictVoiceCheck: false, onLog() {},
    exchangeOAuthCode: async code => ({ userId: code === "owner" ? room.userId : listener, accessToken: "fixture" }),
    authorizeMember: (guild, channel) => ({ allowed: guild === room.guildId && channel === room.channelId }),
    isMemberInVoiceChannel: (guild, channel, user) =>
      (user === listener || member) && guild === room.guildId && channel === room.channelId,
    player(guild, user, channel, command) {
      if (!current || guild !== room.guildId || channel !== room.channelId) return;
      const canControl = user === room.userId;
      if (command) {
        if (!canControl || command.songId !== current) return { error: "已拒絕" };
        actions.push(command.action);
        if (command.action === "seek") snapshot.position = command.value!;
        if (command.action === "volume") snapshot.volume = command.value!;
      }
      const { volume, ...view } = snapshot;
      return canControl ? { ...snapshot, canControl, songId: current } : { ...view, canControl };
    },
  });
  await server.start();
  t.after(async () => { await server.stop(); hub.dispose(); });
  async function open(code: string) {
    const res = await fetch(server.url + "/api/activity/auth", {
      method: "POST", headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({ guildId: room.guildId, channelId: room.channelId, code, userId: room.userId }),
    });
    assert.equal(res.status, 200);
    assert.ok(res.headers.has("set-cookie"));
    const { wsToken, model } = await res.json();
    assert.ok(model);
    const headers = { Authorization: "Bearer " + wsToken };
    const ws = new WsClient("ws://127.0.0.1:" + server.port + "/ws", { origin, headers });
    t.after(() => ws.close());
    const inbox = on(ws, "message", { close: ["close"] });
    async function receive(type: string, match: Record<string, unknown> = {}) {
      for (;;) {
        const next = await inbox.next();
        assert.ok(!next.done);
        const message = JSON.parse(String(next.value[0]));
        if (message.type === type && Object.entries(match).every(([k, v]) => message[k] === v)) return message;
      }
    }
    await receive("snapshot");
    return { receive, send: (input: object) => ws.send(JSON.stringify({ songId: room.songId, ...input })) };
  }
  const owner = await open("owner");
  current = room.songId;
  assert.deepEqual(await owner.receive("player"), { type: "player", ...state, canControl: true, songId: current });
  const guest = await open("guest");
  assert.equal(hub.getSubscriberCount(room.guildId), 2);
  const view = await guest.receive("player");
  assert.equal(view.canControl, false);
  assert.equal(view.songId, undefined);
  assert.equal(view.volume, undefined);
  guest.send({ action: "pause" });
  await guest.receive("player_error");
  guest.send({ action: "pause", userId: room.userId });
  await guest.receive("player_error");
  assert.deepEqual(actions, []);

  owner.send({ action: "seek", value: 54.6 });
  owner.send({ action: "volume", value: 35 });
  assert.equal((await owner.receive("player", { volume: 35 })).position, 54.6);
  hub.updateVoiceOverlay(room.guildId, room.channelId, { state: "speaking", replyText: "舞台字幕" });
  assert.equal((await owner.receive("stage_update")).room.replyText, "舞台字幕");
  hub.startLipSync(room.guildId, Buffer.alloc(19200, 5));
  assert.ok((await owner.receive("lipsync_start")).lipSync.values.length);
  member = false;
  owner.send({ action: "resume" });
  await owner.receive("player_end");
  assert.deepEqual(actions, ["seek", "volume"]);
  current = undefined;
  await guest.receive("player_end");
  hub.stopLipSync(room.guildId);
  await owner.receive("lipsync_stop");
  member = true;
  current = "request-B";
  await owner.receive("player", { songId: current });
  owner.send({ action: "pause" });
  await owner.receive("player_error");
  assert.deepEqual(actions, ["seek", "volume"]);
  assert.equal(hub.getSubscriberCount(room.guildId), 2);
});

test("舞台封面限定公開縮圖、多人共用同一請求且離線可重用", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage-cover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = "h5XQqKuek5A";
  const jpeg = Buffer.from([255, 216, 255, 224, 255, 217]);
  let requests = 0;
  const request: typeof fetch = async (url, options) => {
    requests++;
    assert.equal(url, "https://i.ytimg.com/vi/" + id + "/mqdefault.jpg");
    assert.equal(options?.credentials, "omit");
    assert.equal(options?.redirect, "error");
    assert.equal(options?.headers, undefined);
    return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  };
  const online = createSongThumbnailLoader(dir, true, request);
  const offline = createSongThumbnailLoader(dir, false, request);
  assert.equal(await online("../bad-path"), undefined);
  assert.equal(await offline(id), undefined);
  assert.equal(requests, 0);
  const covers = await Promise.all([online(id), online(id), online(id)]);
  assert.deepEqual(covers, Array(3).fill(jpeg.toString("base64")));
  assert.equal(await offline(id), covers[0]);
  assert.equal(requests, 1);
});

test("封面逾時、非 JPEG 或超出大小限制時使用預設圖", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "stage-cover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const invalid: (typeof fetch)[] = [
    async () => { throw new Error("timeout"); },
    async () => new Response("not found", { status: 404 }),
    async () => new Response("<html>", { headers: { "content-type": "image/jpeg" } }),
    async () => new Response(Buffer.alloc(128 * 1024 + 1, 255), { headers: { "content-type": "image/jpeg" } }),
  ];
  for (const request of invalid) {
    assert.equal(await createSongThumbnailLoader(dir, true, request)("h5XQqKuek5A"), undefined);
  }
});

test("舞台先顯示進度，換曲時丟棄遲到的封面，新封面只送一次", async t => {
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const sent: object[] = [];
  const lookups: string[] = [];
  let videoId = "h5XQqKuek5A";
  const subscription = subscribeStagePlayer({ ...room, exp: Date.now() + 60000 },
    () => ({ ...state, videoId, canControl: true, songId: room.songId }),
    () => true, message => sent.push(message), id => {
      lookups.push(id);
      return lookups.length === 1 ? first.promise : second.promise;
    });
  t.after(() => subscription.stop());
  const refresh = () => subscription.command(JSON.stringify({ action: "pause", songId: room.songId }));
  assert.equal(sent.length, 1);
  assert.ok(!("cover" in sent[0]!));
  videoId = "2oRbf2rBGzI";
  refresh();
  first.resolve("old");
  await setImmediate();
  second.resolve("new");
  await setImmediate();
  refresh();
  assert.deepEqual(lookups, ["h5XQqKuek5A", "2oRbf2rBGzI"]);
  assert.deepEqual(sent.filter(msg => "cover" in msg), [
    { type: "player", ...state, videoId, canControl: true, songId: room.songId, cover: "new" },
  ]);
});

test("應援經 WebSocket 驗證與限流後廣播，不影響播放操作", { timeout: 12000 }, async t => {
  const hub = new ActivityStageHub();
  const server = new ActivityServer({
    host: "127.0.0.1", port: 0, fadeMs: 5000, clientId, clientSecret: "fixture", hub,
    strictVoiceCheck: false, onLog() {},
    exchangeOAuthCode: async () => ({ userId: room.userId, accessToken: "fixture" }),
    authorizeMember: () => ({ allowed: true }),
    isMemberInVoiceChannel: () => true,
    player: () => undefined,
  });
  await server.start();
  t.after(async () => { await server.stop(); hub.dispose(); });
  async function open(channelId: string) {
    const res = await fetch(server.url + "/api/activity/auth", {
      method: "POST", headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({ guildId: room.guildId, channelId, code: "x", userId: room.userId }),
    });
    const { wsToken } = await res.json();
    const ws = new WsClient("ws://127.0.0.1:" + server.port + "/ws",
      { origin, headers: { Authorization: "Bearer " + wsToken } });
    t.after(() => ws.close());
    const inbox = on(ws, "message", { close: ["close"] });
    async function receive() {
      const next = await inbox.next();
      assert.ok(!next.done);
      return JSON.parse(String(next.value[0]));
    }
    assert.equal((await receive()).type, "snapshot");
    return { receive, send: (input: unknown) => ws.send(typeof input === "string" ? input : JSON.stringify(input)) };
  }
  const sender = await open(room.channelId);
  const peer = await open(room.channelId);
  const elsewhere = await open("223456789012345678");
  const cheer = (x: unknown, y: unknown = 0.5, extra = {}) => ({ type: "cheer", x, y, ...extra });
  for (const bad of [cheer(-0.1), cheer(1.1), cheer("0.5"), cheer(null), { type: "cheer", x: 0.5 },
    cheer(0.5, 0.5, { userId: room.userId }), '{"type":"cheer","x":1e999,"y":0}']) sender.send(bad);
  for (let i = 0; i < 6; i++) sender.send(cheer(i / 10, 1));
  for (let i = 0; i < 3; i++) {
    for (const client of [sender, peer]) {
      const { id, at, serverNow, ...rest } = await client.receive();
      assert.ok(Number.isInteger(id) && at > 0 && serverNow > 0);
      assert.deepEqual(rest, { type: "cheer", x: i / 10, y: 1 });
    }
  }
  // 下一則收到的是之後的訊號，代表超量與無效的應援都沒有轉發，也沒有回錯誤。
  await new Promise(resolve => setTimeout(resolve, 100));
  elsewhere.send(cheer(0, 0));
  assert.deepEqual((({ x, y }) => ({ x, y }))(await elsewhere.receive()), { x: 0, y: 0 });
  hub.applyDirectives(room.guildId, ["開心"]);
  hub.updateVoiceOverlay(room.guildId, room.channelId, { state: "speaking", replyText: "結束" });
  for (const client of [sender, peer]) {
    let message = await client.receive();
    while (message.type === "live2d_update") message = await client.receive();
    assert.notEqual(message.type, "cheer");
    assert.notEqual(message.type, "player_error");
  }
});
