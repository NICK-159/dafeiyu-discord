import { describeError, type Replier } from "./core/chat.js";

export interface ChatLoopOutput {
  write(text: string): void;
  prompt?(): void;
}

export interface ChatLoopOptions {
  channelId?: string;
  speaker?: string;
  memoryEnabled?: boolean;
}

export function formatCliHelp(memoryEnabled: boolean): string {
  const lines = [
    "可用指令：",
    "/help                查看指令說明",
    "/reset               清除本次對話（保留已儲存的記憶）",
    "/exit                離開聊天",
  ];
  if (memoryEnabled) {
    lines.push(
      "/remember 名稱=內容  儲存或更新記憶",
      "/memories            查看已儲存的記憶",
      "/forget 名稱         刪除指定記憶",
      "/forget-all          刪除全部記憶與本次對話",
    );
  } else {
    lines.push("（持久記憶目前已停用）");
  }
  return lines.join("\n") + "\n";
}

/** 終端機聊天迴圈：不需要 Discord Token，也不載入 discord.js。 */
export async function runChatLoop(
  replier: Replier,
  lines: AsyncIterable<string>,
  out: ChatLoopOutput,
  options: ChatLoopOptions = {},
): Promise<void> {
  const channelId = options.channelId ?? "cli:local";
  const memoryEnabled = options.memoryEnabled ?? true;
  out.write("大肥魚終端機聊天。輸入 /help 查看指令，/reset 清除本次對話，/exit 離開。\n");
  out.prompt?.();

  for await (const raw of lines) {
    const line = raw.trim();
    if (line === "/exit" || line === "/quit") break;
    if (line === "/help") {
      out.write(formatCliHelp(memoryEnabled));
    } else if (line === "/reset") {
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
