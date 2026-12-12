import test from "node:test";
import assert from "node:assert/strict";
import { ActivityType, type Guild } from "discord.js";
import { speechVocabulary } from "../src/discord/asr-vocabulary.js";
import { RecentGuildTextBridge } from "../src/discord/liveness.js";

test("動態詞彙只取當前語音頻道真人，依活動設定與文字時效更新", () => {
  let now = 0;
  const bridge = new RecentGuildTextBridge({ now: () => now });
  bridge.recordTextTurn("a", "nick", "原神 私人文字", "Minecraft");
  bridge.recordTextTurn("b", "nick", "英雄聯盟", "");
  const channel = { isVoiceBased: () => true, members: [
    { user: {bot: false}, displayName: "小黑", presence: {activities: [
      {type: ActivityType.Playing, name: "VALORANT"},
      {type: ActivityType.Custom, name: "私人狀態"},
    ]} },
    { user: {bot: true}, displayName: "robot" },
  ] };
  const guild = { channels: { cache: new Map([["voice", channel]]) } } as unknown as Guild;
  const hints = (enabled: boolean) => speechVocabulary(guild, "voice", enabled, bridge.recentVocabularyContext("a"));
  assert.deepEqual(speechVocabulary(guild, "other", true, "原神"), []);
  assert.ok(hints(true).includes("Jett"));
  assert.deepEqual(hints(false), ["小黑", "Genshin Impact", "原神", "派蒙", "パイモン", "Paimon", "提瓦特"]);
  now = 601000;
  assert.deepEqual(hints(false), ["小黑"]);
});
