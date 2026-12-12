import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LlmTokenUsage } from "./llm.js";

export interface TurnInfo {
  source: "voice" | "text";
  layout: "append" | "rebuild" | "legacy";
  streaming: boolean;
  tools: number;
}

export interface TurnTrace {
  model<T extends { usage?: LlmTokenUsage }>(call: () => Promise<T>): Promise<T>;
  tool(name: string, call: () => Promise<string>): Promise<string>;
}

export interface TurnRunner {
  /** 每次執行一輪模型與它要求的工具，回傳 true 時由流程安排下一輪。 */
  run(info: TurnInfo, round: (trace: TurnTrace) => Promise<boolean>): Promise<void>;
}

export interface BotRuntime extends TurnRunner {
  close(): Promise<void>;
}

const noTrace: TurnTrace = { model: call => call(), tool: (_, call) => call() };

export const directTurns: TurnRunner = {
  async run(_, round) {
    while (await round(noTrace)) { /* 工具額度由 ChatEngine 管理 */ }
  },
};

// Studio 是獨立的 npm 專案，只有 Discord 啟用此功能時才載入其相依套件。
export async function loadBotRuntime(root: string): Promise<BotRuntime> {
  const url = pathToFileURL(resolve(root, "studio/bot-runtime.mjs"));
  const { createBotRuntime } = await import(url.href);
  return createBotRuntime(root);
}
