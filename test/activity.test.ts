import assert from "node:assert/strict";
import test from "node:test";
import { ActivityType, GatewayIntentBits } from "discord.js";
import { activityIntents, formatActivityContext, getChannelActivityContext } from "../src/discord/activity.js";
import type { Guild } from "discord.js";

test("活動感知：關閉時不要求特權 intent；開啟時接收遊戲與語音分享狀態", () => {
  assert.deepEqual(activityIntents(false), []);
  assert.deepEqual(activityIntents(true), [GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildVoiceStates]);
});

test("活動感知：區分遊戲名稱與螢幕分享，排除 bot、隱藏串流網址並限制外部文字", () => {
  const prompt = formatActivityContext([
    { name: "魚友\n測試", bot: false, streaming: true, camera: false,
      activities: [{ type: ActivityType.Playing, name: "Minecraft", details: "a".repeat(300) }] },
    { name: "別的 bot", bot: true, streaming: true, camera: true, activities: [] },
    { name: "朋友", bot: false, streaming: false, camera: false,
      activities: [{ type: ActivityType.Custom, name: "秘密狀態" }] },
  ]);
  assert.match(prompt, /Minecraft/);
  assert.match(prompt, /"screenShare":true/);
  assert.match(prompt, /沒有收到直播影像/);
  assert.doesNotMatch(prompt, /別的 bot|秘密狀態|a{101}/);
  assert.match(prompt, /魚友 測試/);
});

test("活動感知：只讀指定語音房快取，離開後不殘留成員狀態", () => {
  const members = new Map([['u', {
    displayName: "同房朋友", user: { bot: false },
    presence: { activities: [{ type: ActivityType.Playing, name: "遊戲 A" }] },
    voice: { streaming: true, selfVideo: false },
  }]]);
  const guild = { channels: { cache: new Map([
    ['voice', { members, isThread: () => false }],
    ['other', { members: new Map(), isThread: () => false }],
  ]) } } as unknown as Guild;
  assert.match(getChannelActivityContext(guild, 'voice')!, /遊戲 A/);
  assert.doesNotMatch(getChannelActivityContext(guild, 'other')!, /遊戲 A/);
  members.clear();
  assert.doesNotMatch(getChannelActivityContext(guild, 'voice')!, /遊戲 A/);
  assert.equal(getChannelActivityContext(guild, 'missing'), undefined);
});

test("活動感知：無資料不推斷沒有遊戲，大量資料限制為十二位", () => {
  assert.match(formatActivityContext([]), /可能未公開或未收到狀態/);
  const prompt = formatActivityContext(Array.from({ length: 20 }, (_, i) => ({
    name: `成員${i}`, bot: false, activities: [], streaming: true, camera: false,
  })));
  assert.equal(prompt.split('\n').filter((line) => line.startsWith('{')).length, 12);
});
