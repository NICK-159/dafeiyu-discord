import type { LaunchPlayer } from "../activity/song-activity.js";
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
  escapeMarkdown, type ButtonInteraction, type ModalSubmitInteraction,
} from "discord.js";
import { sanitizeMentions } from "../core/text.js";
import type { PlayerAction, PlayerCommand, SongPanel, SongView } from "../voice/song-queue.js";

const safe = (text: string) => escapeMarkdown(sanitizeMentions(text));
const clock = (seconds: number) => String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(Math.floor(seconds % 60)).padStart(2, "0");

function bar(fraction: number) {
  const pos = Math.min(16, Math.max(0, Math.round(fraction * 16)));
  return "━".repeat(pos) + "●" + "─".repeat(16 - pos);
}

export function playerMessage(view: SongView, activity = false) {
  const lines = ["🎵 **" + safe(view.title) + "**"];
  const components: ActionRowBuilder<ButtonBuilder>[] = [];
  const button = (op: PlayerAction | "activity", label: string, style: ButtonStyle = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId("player:" + op + ":" + view.id).setLabel(label).setStyle(style);
  const row = (...buttons: ButtonBuilder[]) => components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons));
  const refresh = button("refresh", "重新整理");
  const list = button("queue", "播放清單");
  if (view.phase === "ended") {
    lines.push(view.status);
    if (view.completed) row(button("again", "再點一次", ButtonStyle.Primary));
  } else if (view.phase === "playing") {
    lines.push(view.paused ? "⏸ 已暫停" : "🎤 大肥魚正在唱歌");
    if (view.duration) {
      const position = view.position ?? 0;
      lines.push(clock(position) + "  " + bar(position / view.duration) + "  " + clock(Math.round(view.duration)));
    }
    lines.push("播放音量 " + (view.volume ?? 100) + "%");
    row(button("back", "倒退 10 秒"), view.paused ? button("resume", "繼續", ButtonStyle.Success)
      : button("pause", "暫停", ButtonStyle.Primary), button("forward", "快轉 10 秒"), button("skip", "跳過", ButtonStyle.Danger));
    row(button("restart", "從頭播放"), button("seek", "跳轉"), button("volume", "音量"), list, refresh);
    if (activity) row(button("activity", "開啟完整播放器", ButtonStyle.Success));
  } else {
    if (view.ahead > 0) lines.push("待播第 " + view.ahead + " 首" +
      (view.waitSeconds === undefined ? "" : " · 預計等待 " + clock(view.waitSeconds)));
    if (view.current) lines.push("正在播放 · " + safe(view.current));
    lines.push(view.status);
    const pct = view.status.match(/(\d+)%/);
    if (pct) lines.push(bar(Number(pct[1]) / 100));
    row(list, refresh, button("cancel", "取消點歌", ButtonStyle.Danger));
  }
  if (view.phase !== "ended") lines.push("-# 進度停止更新時可按「重新整理」，或使用 /player。");
  return { content: lines.join("\n"), components, allowedMentions: { parse: [] } };
}

// 同一則訊息同時只送一次編輯，慢速回應不會把已結束的歌曲改回播放中。
const editLifetime = 15 * 60000 - 15000;
const edits = new Map<string, Promise<unknown>>();
export function privatePanel(key: string, created: number,
  edit: (payload: ReturnType<typeof playerMessage>) => Promise<{ id: string }>, activity = false): SongPanel {
  return {
    key,
    async send(view) {
      if (Date.now() - created >= editLifetime) return;
      const previous = edits.get(this.key);
      const oldKey = this.key;
      const send = async () => {
        if (Date.now() - created >= editLifetime) return;
        const message = await edit(playerMessage(view, activity));
        this.key = message.id;
      };
      const pending = previous ? previous.then(send, send) : send();
      edits.set(oldKey, pending);
      try { await pending; }
      finally { if (edits.get(oldKey) === pending) edits.delete(oldKey); }
    },
  };
}

export function playerValue(action: "seek" | "volume", text: string) {
  const value = text.trim();
  if (/^\d{1,3}$/.test(value)) return Number(value);
  const time = action === "seek" && /^(\d{1,2}):([0-5]\d)$/.exec(value);
  return time ? Number(time[1]) * 60 + Number(time[2]) : undefined;
}

type Control = (guild: string, user: string, command: PlayerCommand) => Promise<string | undefined>;
export async function handlePlayerComponent(interaction: ButtonInteraction | ModalSubmitInteraction, allowed: boolean,
  control?: Control, launchPlayer?: LaunchPlayer) {
  const match = /^player:(activity|refresh|queue|cancel|skip|pause|resume|back|forward|restart|seek|volume|again):([a-f0-9-]{36})$/.exec(interaction.customId);
  if (!match) return;
  const reply = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  const guild = interaction.guild;
  const user = interaction.user.id;
  const memberChannel = async () => guild?.voiceStates.cache.get(user)?.channelId ?? undefined;
  if (!allowed || !control || !guild || !interaction.message?.flags.has(MessageFlags.Ephemeral)) {
    await reply("這裡不能使用點歌控制。");
    return;
  }
  const id = match[2]!;
  if (match[1] === "activity") {
    const channelId = await memberChannel();
    if (!interaction.isButton() || !launchPlayer || !channelId ||
        !await launchPlayer({ guildId: guild.id, userId: user, channelId, songId: id }, interaction.channelId, async () => {
          const response = await interaction.launchActivity({ withResponse: true });
          return response.resource?.activityInstance?.id ?? response.interaction.activityInstanceId;
        })) {
      const content = "無法開啟完整播放器。請確認自己的歌仍在播放，並留在原語音頻道。私人按鈕仍可使用。";
      if (interaction.replied) await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
      else await reply(content);
    }
    return;
  }
  const action = match[1] as PlayerAction;
  let value: number | undefined;
  if (action === "seek" || action === "volume") {
    if (interaction.isButton()) {
      const seek = action === "seek";
      const input = new TextInputBuilder().setCustomId("value").setStyle(TextInputStyle.Short).setRequired(true)
        .setLabel(seek ? "輸入分:秒，或總秒數" : "本首歌曲的頻道播放音量（0 到 100）")
        .setPlaceholder(seek ? "02:30" : "80").setMaxLength(5);
      await interaction.showModal(new ModalBuilder().setCustomId(interaction.customId).setTitle(seek ? "跳轉時間" : "調整播放音量")
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input)));
      return;
    }
    value = playerValue(action, interaction.fields.getTextInputValue("value"));
    if (value === undefined) {
      await reply(action === "seek" ? "時間請輸入 02:30 或總秒數。" : "請輸入 0 到 100 的整數。");
      return;
    }
  }
  if (action === "queue") {
    const result = await control(guild.id, user, { action, memberChannel });
    await reply(safe(result ?? "目前沒有排隊歌曲。").slice(0, 1950));
    return;
  }
  await interaction.deferUpdate();
  const panel = privatePanel(interaction.message.id, interaction.createdTimestamp, opts => interaction.editReply(opts), !!launchPlayer);
  const result = await control(guild.id, user, { action, id, value, panel, memberChannel });
  if (result) await interaction.followUp({ content: result, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
