import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LlmTokenUsage, LlmMessage, ToolDefinition, LlmTurn, LlmCompletion } from "./llm.js";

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

export interface ModelTrace {
  request(messages: readonly LlmMessage[], tools?: readonly ToolDefinition[]): void;
  response(result: LlmTurn | LlmCompletion): void;
}

export type StartReaction = (emoji: string) => (output: {
  status: "success" | "failed" | "timeout" | "skipped";
  reason?: string;
  code?: number;
  fallback: boolean;
  ms: number;
}) => void;

export interface TurnPlan {
  prepareInput?: (entries?: import("../threads-timing.js").Timing[]) => Promise<void>;
  question: string;
  finalize(raw: string, startReaction?: StartReaction): string | Promise<string>;
  info: TurnInfo;
  input: string;
  instructions: string;
  toolNames: readonly string[];
  maxSteps: number;
  signal?: AbortSignal;
  /** 只有前一次推論要求的工具可以執行。結果必須按照呼叫順序交回。 */
  infer(results: readonly string[], trace?: ModelTrace): Promise<PendingTools | { content: string; usage?: LlmTokenUsage }>;
}

export interface TurnRunner {
  run(plan: TurnPlan): Promise<string>;
}

export interface BotRuntime extends TurnRunner {
  traceHints?: import("../threads-friends.js").TraceHints;
  traceTrends?: import("../threads-digest.js").DigestOptions["trace"];
  traceEmoji?: import("../discord/emoji-vision.js").TraceEmoji;
  close(): Promise<void>;
}

export const directTurns: TurnRunner = {
  async run(plan) {
    await plan.prepareInput?.();
    let results: string[] = [];
    for (let i = 0; i < plan.maxSteps; i++) {
      const next = await plan.infer(results);
      if ("content" in next) return plan.finalize(next.content);
      results = [];
      for (const call of next.calls) results.push(await call.execute());
    }
    throw new Error("對話超過工具額度");
  },
};

// Studio 是獨立的 npm 專案，只有 Discord 啟用此功能時才載入其相依套件。
export async function loadBotRuntime(root: string, traceContent = true): Promise<BotRuntime> {
  const url = pathToFileURL(resolve(root, "studio/bot-runtime.mjs"));
  const { createBotRuntime } = await import(url.href);
  return createBotRuntime(root, undefined, traceContent);
}
