import assert from "node:assert/strict";
import test from "node:test";
import { Collection, type Guild } from "discord.js";
import { filterGuildEmojis } from "../src/discord/guild-emoji.js";
import { splitBurstMessages, parseAndStripLivenessTags } from "../src/discord/liveness.js";
import { splitMessage } from "../src/core/text.js";

const local = "<:fish:123456789012345678>";
const animated = "<a:swim:123456789012345679>";
const foreign = "<:fish:223456789012345678>";
const foreignGif = "<a:swim:223456789012345679>";

function setup() {
  const emoji = (name: string, animated: boolean) => ({
    name, animated, available: true, guild: { id: "here" }, roles: { cache: new Collection<string, { id: string }>() },
  });
  const fish = emoji("fish", false);
  const swim = emoji("swim", true);
  const cache = new Map([["123456789012345678", fish], ["123456789012345679", swim]]);
  const roles = new Set<string>();
  const guild = { id: "here", available: true, emojis: { cache }, members: { me: { roles: { cache: roles } } } };
  return { guild, fish, swim, cache, roles, clean: (s: string) => filterGuildEmojis(s, guild as unknown as Guild) };
}

test("一般文字保留本服靜態、動態與 Unicode，拒絕跨服同名、偽造、無伺服器情境", () => {
  const { clean, guild, swim } = setup();
  assert.equal(clean(local + animated + "🇹🇼👍🏽" + foreign + foreignGif), local + animated + "🇹🇼👍🏽");
  assert.equal(clean(foreign), "");
  assert.equal(clean(local.replace("fish", "other")), "");
  assert.equal(clean(animated.replace("<a:", "<:")), "");
  assert.equal(filterGuildEmojis(local + "🥹" + animated, null), "🥹");
  assert.equal(clean("<@123> <#456> <t:123:R> :fish:"), "<@123> <#456> <t:123:R> :fish:");
  swim.guild.id = "other";
  assert.equal(clean(animated), "");
  guild.available = false;
  assert.equal(clean(local), "");
});

test("連發與長訊息先清除外服表情，延遲送出前再核對角色和可用狀態", () => {
  const { clean, roles, fish, swim } = setup();
  const messages = splitBurstMessages(clean("第一句" + local + foreign + "\n第二句" + animated + foreignGif));
  assert.deepEqual(messages, ["第一句" + local, "第二句" + animated]);
  swim.roles.cache.set("r", { id: "r" });
  assert.equal(clean(messages[1]!), "第二句");
  roles.add("r");
  assert.equal(clean(messages[1]!), "第二句" + animated);
  fish.available = false;
  assert.equal(clean(local), "");
  const chunks = splitMessage(clean("字".repeat(1999) + foreign + "後面還有字"));
  assert.equal(chunks.join(""), "字".repeat(1999) + "後面還有字");
});

test("補話只有外服表情時略過，已排程的本服表情遭刪除後不再送出", () => {
  const { clean, cache } = setup();
  const follow = (text: string) => clean(parseAndStripLivenessTags("正文[followup:" + text + "]").followup!);
  assert.equal(follow(foreignGif), "");
  const queued = follow("等等" + animated + foreign);
  assert.equal(queued, "等等" + animated);
  cache.delete("123456789012345679");
  assert.equal(clean(queued), "等等");
});
