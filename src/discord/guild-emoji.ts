import type { Guild, GuildEmoji } from "discord.js";

export function usable(guild: Guild, emoji: GuildEmoji) {
  const roles = emoji.roles.cache;
  return emoji.available !== false && (!roles.size || roles.some(role => guild.members.me?.roles.cache.has(role.id) === true));
}

/** 僅信任發送當下的本服快取。移除標記時留空格，避免兩側文字拼成另一個表情。 */
export function filterGuildEmojis(text: string, guild: Guild | null): string {
  return text.replace(/<(a?):([^<>:\r\n]*):(\d+)>/gi, (tag, animated: string, name: string, id: string) => {
    const emoji = guild?.emojis.cache.get(id);
    if (!guild?.available || !emoji || emoji.guild.id !== guild.id || emoji.name !== name ||
        !!emoji.animated !== !!animated || !usable(guild, emoji)) return " ";
    return tag;
  }).trim();
}
