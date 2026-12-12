import { ActivityType, type Guild } from "discord.js";

const games = [
  { name: "VALORANT", aliases: ["特戰英豪", "ヴァロラント"], terms: ["Jett", "Reyna", "Omen", "Spike", "A Main", "B Site", "ジェット"] },
  { name: "League of Legends", aliases: ["英雄聯盟", "LoL"], terms: ["Baron", "Flash", "Summoner's Rift", "ARAM", "バロン"] },
  { name: "Minecraft", aliases: ["當個創世神", "マイクラ"], terms: ["Creeper", "Enderman", "苦力怕", "クリーパー"] },
  { name: "Genshin Impact", aliases: ["原神"], terms: ["派蒙", "パイモン", "Paimon", "提瓦特"] },
];

export function speechVocabulary(
  guild: Guild | undefined, channelId: string, activities: boolean, recent: string,
): string[] {
  const channel = guild?.channels.cache.get(channelId);
  if (!channel?.isVoiceBased()) return [];
  const names = new Set<string>();
  const playing = new Set<string>();
  for (const member of channel.members.values()) {
    if (member.user.bot) continue;
    const name = member.displayName.trim();
    if (/^[\p{L}\p{M}\p{N} ._-]{1,32}$/u.test(name)) names.add(name);
    if (!activities) continue;
    for (const activity of member.presence?.activities ?? []) {
      if (activity.type === ActivityType.Playing && /^[\p{L}\p{M}\p{N} ._:'-]{1,64}$/u.test(activity.name)) {
        playing.add(activity.name);
      }
    }
  }
  // 聊天內容只在本機比對，送出的詞限於已知詞庫。
  const hints = new Set([...names, ...playing]);
  const context = [...playing, recent].join(" ").toLowerCase();
  for (const game of games) {
    const titles = [game.name, ...game.aliases];
    const active = titles.some(title => context.includes(title.toLowerCase()));
    for (const word of [...titles, ...game.terms]) {
      if (active || context.includes(word.toLowerCase())) hints.add(word);
    }
  }
  return [...hints];
}
