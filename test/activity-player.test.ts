import assert from "node:assert/strict";
import { on, type EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { ActivityServer } from "../src/activity/activity-server.js";
import { playbackCommand, SongActivity } from "../src/activity/song-activity.js";
import { ActivityStageHub } from "../src/activity/stage-hub.js";

const room = {
  guildId: "100000000000000001", channelId: "200000000000000001",
  userId: "300000000000000001", songId: "request-A",
};
const text = "200000000000000002";
const clientId = "500000000000000001";
const origin = "https://" + clientId + ".discordsays.com";
const state = { title: "A", duration: 120, position: 20, paused: false, volume: 80 };
const WsClient = createRequire(import.meta.url)("ws") as new (
  url: string, options: { origin: string; headers: Record<string, string> },
) => EventEmitter & { send(data: string): void; close(): void };

test("播放器僅接受指定操作及有效數值，不能由客戶端選擇控制對象", () => {
  for (const raw of ["", "null", "[]", "1", '{"action":"volume","value":1e999}']) {
    assert.equal(playbackCommand(raw), undefined);
  }
  for (const input of [
    { action: "seek", value: "20" }, { action: "seek", value: 361 },
    { action: "volume", value: 101 }, { action: "volume", value: -1 },
    { action: "pause", songId: "another" }, { action: "skip" }, { action: "queue" },
  ]) assert.equal(playbackCommand(JSON.stringify(input)), undefined);
  for (const input of [{ action: "seek", value: 0 }, { action: "volume", value: 100 }, { action: "pause" }]) {
    assert.deepEqual(playbackCommand(JSON.stringify(input)), input);
  }
});

test("iframe 提早驗證時等待啟動回應，拒絕過期的啟動請求及語音狀態不明的使用者", async () => {
  let member: boolean | undefined = true;
  const songs = new SongActivity(() => state, () => member);
  const pending = Promise.withResolvers<string>();
  const launching = songs.launch(room, text, () => pending.promise);
  const early = songs.match(room.guildId, room.userId, text, "first");
  assert.ok(await songs.launch(room, text, async () => "second"));
  pending.resolve("first");
  await launching;
  assert.equal(await early, undefined);
  assert.ok(await songs.match(room.guildId, room.userId, room.channelId, "second"));
  member = undefined;
  assert.equal(await songs.match(room.guildId, room.userId, text, "second"), undefined);
  assert.equal(await songs.launch(room, text, async () => "third"), false);
});

test("私人播放器驗證 OAuth、啟動實例及歌曲，單獨傳送狀態，離開語音後不能再控制", { timeout: 10000 }, async t => {
  let member = true;
  let current = room.songId;
  const actions: string[] = [];
  const snapshot = { ...state };
  const hub = new ActivityStageHub();
  const server = new ActivityServer({
    host: "127.0.0.1", port: 0, fadeMs: 5000, clientId, clientSecret: "fixture", hub,
    strictVoiceCheck: false, onLog() {},
    exchangeOAuthCode: async code => ({
      userId: code === "owner" ? room.userId : "300000000000000002", accessToken: "fixture",
    }),
    authorizeMember: (guild, channel, user, voice) => ({
      allowed: guild === room.guildId && channel === text && user === room.userId && voice === room.channelId,
    }),
    isMemberInVoiceChannel: (guild, channel, user) =>
      member && guild === room.guildId && channel === room.channelId && user === room.userId,
    player(guild, user, channel, songId, command) {
      if (guild !== room.guildId || channel !== room.channelId || user !== room.userId || songId !== current) return;
      if (command) actions.push(command.action);
      if (command?.action === "seek") snapshot.position = command.value!;
      if (command?.action === "volume") snapshot.volume = command.value!;
      return snapshot;
    },
  });
  await server.start();
  t.after(async () => { await server.stop(); hub.dispose(); });
  const auth = (extra: object = {}) => fetch(server.url + "/api/activity/auth", {
    method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ guildId: room.guildId, channelId: text, instanceId: "instance", code: "owner", ...extra }),
  });
  assert.equal((await auth()).status, 403);
  assert.ok(await server.songs!.launch(room, text, async () => "instance"));
  for (const invalid of [
    { code: "other", userId: room.userId }, { instanceId: "other" }, { channelId: "200000000000000003" },
    { playerOnly: true, playerSongId: "other" },
  ]) assert.equal((await auth(invalid)).status, 403);
  const res = await auth();
  assert.equal(res.status, 200);
  assert.equal(res.headers.has("set-cookie"), false);
  const { playerOnly, playerSongId, wsToken } = await res.json();
  assert.equal(playerOnly, true);
  assert.equal(playerSongId, room.songId);
  assert.equal((await auth({ playerOnly, playerSongId, channelId: room.channelId })).status, 200);
  const headers = { Authorization: "Bearer " + wsToken };
  assert.equal((await fetch(server.url + "/assets/model/example.png", { headers })).status, 401);
  const ws = new WsClient("ws://127.0.0.1:" + server.port + "/ws", { origin, headers });
  t.after(() => ws.close());
  const inbox = on(ws, "message", { close: ["close"] });
  async function receive(type: string, volume?: number) {
    for (;;) {
      const next = await inbox.next();
      assert.ok(!next.done);
      const message = JSON.parse(String(next.value[0]));
      if (message.type === type && (volume === undefined || message.volume === volume)) return message;
    }
  }
  assert.deepEqual(await receive("player"), { type: "player", ...state });
  assert.equal(hub.getSubscriberCount(room.guildId), 0);
  ws.send(JSON.stringify({ action: "pause", userId: "other" }));
  await receive("player_error");
  assert.deepEqual(actions, []);
  ws.send(JSON.stringify({ action: "seek", value: 54.6 }));
  ws.send(JSON.stringify({ action: "volume", value: 35 }));
  assert.equal((await receive("player", 35)).position, 54.6);
  assert.equal(snapshot.position, 54.6);
  assert.deepEqual(actions, ["seek", "volume"]);

  member = false;
  ws.send(JSON.stringify({ action: "resume" }));
  await receive("player_end");
  assert.deepEqual(actions, ["seek", "volume"]);
  member = true;
  current = "request-B";
  assert.ok(await server.songs!.launch({ ...room, songId: current }, text, async () => "instance"));
  assert.equal((await auth({ playerOnly, playerSongId })).status, 403);
});
