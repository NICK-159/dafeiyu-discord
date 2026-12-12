import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LlmTokenUsage } from "./llm.js";

export interface TurnInfo {
  source: "voice" | "text";
  layout: "append" | "rebuild" | "legacy";
  streaming: boolean;
  tools: number;
}

export interface PendingTools {
  calls: { name: string; execute(): Promise<string> }[];
  usage?: LlmTokenUsage;
}

export interface TurnPlan {
  info: TurnInfo;
  input: string;
  instructions: string;
  toolNames: readonly string[];
  maxSteps: number;
  signal?: AbortSignal;
  /** 只有前一次推論要求的工具可以執行。結果必須按照呼叫順序交回。 */
  infer(results: readonly string[]): Promise<PendingTools | { content: string; usage?: LlmTokenUsage }>;
}

export interface TurnRunner {
  run(plan: TurnPlan): Promise<string>;
}

export interface BotRuntime extends TurnRunner {
  close(): Promise<void>;
}

export const directTurns: TurnRunner = {
  async run(plan) {
    let results: string[] = [];
    for (let i = 0; i < plan.maxSteps; i++) {
      const next = await plan.infer(results);
      if ("content" in next) return next.content;
      results = [];
      for (const call of next.calls) results.push(await call.execute());
    }
    throw new Error("對話超過工具額度");
  },
};

// Studio 是獨立的 npm 專案，只有 Discord 啟用此功能時才載入其相依套件。
export async function loadBotRuntime(root: string): Promise<BotRuntime> {
  const url = pathToFileURL(resolve(root, "studio/bot-runtime.mjs"));
  const { createBotRuntime } = await import(url.href);
  return createBotRuntime(root);
}
