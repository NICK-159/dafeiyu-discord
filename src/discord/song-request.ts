import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, escapeMarkdown,
  type ButtonInteraction, type Message, type MessageCreateOptions,
} from "discord.js";
import { sanitizeMentions } from "../core/text.js";
import { youtubeVideoId } from "../voice/song-renderer.js";

export function mentionedSong(text: string): string | undefined {
  // 由文字頻道的明確提及觸發，不攔截討論音樂的一般對話。
  const input = text.trim();
  if (youtubeVideoId(input)) return input;
  return /^(?:點歌|点歌|請唱|请唱|唱)(?:[\s：:，,]+)(.+)$/u.exec(input)?.[1]?.trim();
}

export function songInputError(input: string): string | undefined {
  if (youtubeVideoId(input)) return;
  if (/https?:|youtu\.be\/|youtube\.com\/|[\/\\]/iu.test(input)) {
    return "請貼單支 YouTube 影片的連結，播放清單需要包含指定的影片。";
  }
  if (!input || input.length > 100) return "請輸入 1 到 100 字的歌名，或貼 YouTube 影片連結。";
}

type Prompt = Required<Pick<MessageCreateOptions, "content" | "components" | "allowedMentions">>;

/** 按鈕只在這一則訊息有效，且只接受原點歌者的第一次選擇。 */
export async function confirmSong(
  userId: string, title: string, signal: AbortSignal, send: (options: Prompt) => Promise<Message>,
): Promise<"yes" | "no" | "expired"> {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId("sing:yes").setLabel("確認開唱").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId("sing:no").setLabel("取消").setStyle(ButtonStyle.Secondary),
  );
  const prompt = await send({
    content: "你要聽的是《" + escapeMarkdown(sanitizeMentions(title)) + "》嗎？請在 90 秒內確認。",
    components: [row], allowedMentions: { parse: [], repliedUser: false },
  });
  signal.throwIfAborted();
  const collector = prompt.createMessageComponentCollector({
    componentType: ComponentType.Button, time: 90000, max: 1,
    filter: button => button.user.id === userId && (button.customId === "sing:yes" || button.customId === "sing:no"),
  });
  const stop = () => collector.stop();
  signal.addEventListener("abort", stop, { once: true });
  const button = await new Promise<ButtonInteraction | undefined>(
    resolve => collector.once("end", items => resolve(items.first())),
  );
  signal.removeEventListener("abort", stop);
  if (!button) return "expired";
  await button.deferUpdate();
  return button.customId === "sing:yes" ? "yes" : "no";
}
