import {
  Client,
  Events,
  GatewayIntentBits,
  cleanContent,
  type Message,
  type MessageMentionOptions,
} from "discord.js";
import { describeError, type Replier } from "./chat.js";
import { sanitizeMentions, splitMessage } from "./text.js";

const TYPING_REFRESH_MS = 8000;
const EMPTY_MENTION_TEXT = "（對方只標記了你，沒有說任何內容）";

/** 任何情況下都不允許機器人回覆造成標記通知。 */
export const NO_PINGS: MessageMentionOptions = { parse: [], repliedUser: false };

export interface TriggerContext {
  authorIsBot: boolean;
  isWebhook: boolean;
  isSystem: boolean;
  guildId: string | null;
  channelId: string;
  mentionsBot: boolean;
  /** 延遲計算，避免對不相關頻道發出多餘的 API 請求。 */
  isReplyToBot: () => Promise<boolean>;
}

/** 純函式：只有白名單伺服器頻道中，且被標記或被回覆的非機器人訊息才會觸發。 */
export async function shouldRespond(
  ctx: TriggerContext,
  allowedChannels: ReadonlySet<string>,
): Promise<boolean> {
  if (ctx.authorIsBot || ctx.isWebhook || ctx.isSystem) return false;
  if (!ctx.guildId) return false;
  if (!allowedChannels.has(ctx.channelId)) return false;
  if (ctx.mentionsBot) return true;
  try {
    return await ctx.isReplyToBot();
  } catch {
    return false;
  }
}

export function stripBotMention(content: string, botId: string): string {
  return content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}

export interface DiscordBotOptions {
  token: string;
  allowedChannels: ReadonlySet<string>;
  replier: Replier;
}

async function handleMessage(message: Message, botId: string, options: DiscordBotOptions): Promise<void> {
  const allowed = await shouldRespond(
    {
      authorIsBot: message.author.bot,
      isWebhook: message.webhookId !== null,
      isSystem: message.system,
      guildId: message.guildId,
      channelId: message.channelId,
      mentionsBot: message.mentions.users.has(botId),
      isReplyToBot: async () => {
        if (!message.reference?.messageId) return false;
        const referenced = await message.fetchReference();
        return referenced.author.id === botId;
      },
    },
    options.allowedChannels,
  );
  if (!allowed) return;

  const channel = message.channel;
  if (!channel.isSendable()) return;

  // 先移除對機器人的標記，再把其他 <@ID> 等標記轉成可讀名稱，讓模型看得懂在提誰。
  const text = cleanContent(stripBotMention(message.content, botId), channel).trim() || EMPTY_MENTION_TEXT;
  const speaker = message.member?.displayName ?? message.author.displayName;

  const sendTyping = (): void => {
    channel.sendTyping().catch(() => undefined);
  };
  sendTyping();
  const typingTimer = setInterval(sendTyping, TYPING_REFRESH_MS);

  let answer: string;
  try {
    answer = await options.replier.reply(message.channelId, text, speaker);
  } catch (error) {
    console.error("[discord] 產生回覆失敗：", error instanceof Error ? error.message : error);
    answer = describeError(error);
  } finally {
    clearInterval(typingTimer);
  }

  const chunks = splitMessage(sanitizeMentions(answer));
  const [first, ...rest] = chunks;
  if (first === undefined) return;
  await message.reply({ content: first, allowedMentions: NO_PINGS });
  for (const chunk of rest) {
    await channel.send({ content: chunk, allowedMentions: NO_PINGS });
  }
}

/** 只有明確呼叫此函式才會登入；單純 import 本模組不會連線。 */
export async function startDiscordBot(options: DiscordBotOptions): Promise<Client> {
  if (!options.token) throw new Error("缺少 Discord Token");
  if (options.allowedChannels.size === 0) throw new Error("allowedChannels 不可為空");

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
    allowedMentions: NO_PINGS,
    failIfNotExists: false,
  });

  client.once(Events.ClientReady, (ready) => {
    console.log(
      `[discord] 已登入為 ${ready.user.tag}，允許頻道數：${options.allowedChannels.size}`,
    );
  });
  client.on(Events.Error, (error) => {
    console.error("[discord] 用戶端錯誤：", error.message);
  });
  client.on(Events.MessageCreate, (message) => {
    const botId = client.user?.id;
    if (!botId) return;
    handleMessage(message, botId, options).catch((error: unknown) => {
      console.error("[discord] 處理訊息失敗：", error instanceof Error ? error.message : error);
    });
  });

  await client.login(options.token);
  return client;
}
