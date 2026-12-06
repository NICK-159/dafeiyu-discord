import { describeError, type Replier } from "./chat.js";

export interface ChatLoopOutput {
  write(text: string): void;
  prompt?(): void;
}

export interface ChatLoopOptions {
  channelId?: string;
  speaker?: string;
}

/** 終端機聊天迴圈：不需要 Discord Token，也不載入 discord.js。 */
export async function runChatLoop(
  replier: Replier,
  lines: AsyncIterable<string>,
  out: ChatLoopOutput,
  options: ChatLoopOptions = {},
): Promise<void> {
  const channelId = options.channelId ?? "cli:local";
  out.write("大肥魚終端機聊天。輸入 /exit 離開，/reset 清除本次執行的短期對話。\n");
  out.prompt?.();

  for await (const raw of lines) {
    const line = raw.trim();
    if (line === "/exit" || line === "/quit") break;
    if (line === "/reset") {
      await replier.resetChannel(channelId);
      out.write("（已清除短期對話紀錄）\n");
    } else if (line.length > 0) {
      try {
        const answer = await replier.reply(channelId, line, options.speaker);
        out.write(`大肥魚> ${answer}\n`);
      } catch (error) {
        out.write(`[錯誤] ${describeError(error)}\n`);
        console.error("[cli] 產生回覆失敗：", error instanceof Error ? error.message : error);
      }
    }
    out.prompt?.();
  }
}
