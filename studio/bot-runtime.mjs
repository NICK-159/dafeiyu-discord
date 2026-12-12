import { openTraces } from "./trace-storage.mjs";
import { Mastra } from "@mastra/core";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { SpanType } from "@mastra/core/observability";
import { MastraStorageExporter, Observability } from "@mastra/observability";
import { z } from "zod";

function observe(parent) {
  async function invoke(type, name, call) {
    const span = parent?.createChildSpan({ type, name });
    let result;
    try {
      result = await call();
    } catch (error) {
      span?.error({ error: new Error("執行未完成") });
      throw error;
    }
    if (type === SpanType.MODEL_GENERATION) {
      const usage = result.usage;
      span?.end({
        attributes: {
          provider: "strata", model: "dafeiyu-strata",
          resultType: result.type === "tool_calls" ? "tool_selection" : "response_generation",
          usage: usage && {
            inputTokens: usage.promptTokens, outputTokens: usage.completionTokens,
            inputDetails: { cacheRead: usage.cachedTokens },
          },
        },
        output: usage && {
          promptTokens: usage.promptTokens, cachedTokens: usage.cachedTokens,
          completionTokens: usage.completionTokens,
        },
      });
    } else {
      span?.end();
    }
    return result;
  }
  return {
    model: call => invoke(SpanType.MODEL_GENERATION, "Strata", call),
    tool: (name, call) => invoke(SpanType.TOOL_CALL, name, call),
  };
}

// 工作流程只接收白名單中的統計資料。透過 runId 尋找程序內的回呼，避免序列化逐字稿、圖片和工具結果。
const input = z.object({
  source: z.enum(["voice", "text"]), layout: z.enum(["append", "rebuild", "legacy"]),
  streaming: z.boolean(), tools: z.number(),
});
const output = z.object({ again: z.boolean() });

function workflow(id, pending) {
  const round = createStep({
    id: "model-and-tools",
    inputSchema: z.union([input, output]),
    outputSchema: output,
    retries: 0,
    execute: async ({ runId, tracingContext }) => {
      const turn = pending.get(runId);
      if (!turn || turn.done) throw new Error("找不到進行中的對話");
      try {
        const again = await turn.round(observe(tracingContext?.currentSpan));
        turn.done = !again;
        return { again };
      } catch (error) {
        // 端點的錯誤可能回顯 prompt，保留原錯誤給呼叫端，避免傳給 Mastra。
        turn.error = error;
        turn.done = true;
        throw new Error("本輪對話中止");
      }
    },
  });
  return createWorkflow({
    id, inputSchema: input, outputSchema: output,
    retryConfig: { attempts: 0 },
    options: { shouldPersistSnapshot: () => false },
  }).dowhile(round, async ({ inputData }) => inputData.again).commit();
}

/** @returns {Promise<import("../src/core/turn-runner.js").BotRuntime>} */
export async function createBotRuntime(root, storage = openTraces(root)) {
  const pending = new Map();
  const observability = new Observability({
    configs: { local: { serviceName: "dafeiyu-discord",
      exporters: [new MastraStorageExporter({ maxBatchWaitMs: 500 })] } },
  });
  let mastra;
  try {
    await storage.init();
    mastra = new Mastra({
      storage, observability, logger: false,
      workflows: {
        text: workflow("discord-text", pending),
        voice: workflow("discord-voice", pending),
      },
    });
  } catch (error) {
    await storage.close();
    throw error;
  }
  return {
    async run(info, round) {
      const run = await mastra.getWorkflow(info.source).createRun();
      const turn = { round, done: false };
      pending.set(run.runId, turn);
      try {
        const result = await run.start({ inputData: input.parse(info) });
        if (result.status !== "success" || !turn.done || turn.error) throw new Error("對話流程未完成");
      } catch (error) {
        throw turn.error ?? error;
      } finally {
        pending.delete(run.runId);
      }
    },
    async close() {
      try { await mastra.shutdown(); }
      finally { await storage.close(); }
    },
  };
}
