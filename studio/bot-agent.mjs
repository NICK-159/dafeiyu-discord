import { modelAlias, providerAlias } from "./model-alias.mjs";
import { tracePrefetch } from "./threads-trace.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

const active = new AsyncLocalStorage();

export function discordAgent() {
  return new Agent({
    id: "discord-dafeiyu",
    name: "大肥魚 Discord",
    instructions: "依照本輪的伺服器人設與對話脈絡回覆。",
    maxRetries: 0,
    inputProcessors: () => active.getStore()?.prepareInput ? [{
      id: "threads-prefetch",
      async processInput({ messageList, tracing }) {
        await tracePrefetch(tracing?.currentSpan, active.getStore().prepareInput);
        return messageList;
      },
    }] : [],
    model: () => {
      const model = active.getStore();
      if (!model) throw new Error("缺少 Bot 對話脈絡");
      return model;
    },
  });
}

// 只取 Agent 上一步實際交回的工具結果。使用內部 ID 對回順序，原始 ID 只用於 Seppia。
function toolResults(prompt, previous) {
  if (!previous.length) return [];
  const results = new Map();
  for (const message of prompt) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type === "tool-result" && part.output?.type === "text") {
        results.set(part.toolCallId, part.output.value);
      }
    }
  }
  return previous.map(({ id }) => {
    if (!results.has(id)) throw new Error("Agent 未交回完整工具結果");
    return results.get(id);
  });
}

// Mastra 管理工具迴圈。自訂模型介面沿用同一份 Seppia 逐字稿，不讓 SDK 改寫快取前綴、圖片或工具 JSON。
// 語音的串流預覽由原本的 SSE 接收器直接交給 TTS，無須等待 Agent 彙整最終文字。
export async function generateReply(agent, plan, tracingContext, capture) {
  let step = 0;
  let previous = [];
  let failure;
  let serial = Promise.resolve();

  const tools = Object.fromEntries([...new Set([...plan.toolNames, "unknown"])].map(name => [name, createTool({
    id: name,
    description: "執行本輪 Seppia 指定的工具",
    inputSchema: z.object({ id: z.string() }).strict(),
    execute: ({ id }) => {
      const job = previous.find(job => job.id === id);
      if (!job || job.call.name !== name || job.used) throw new Error("工具呼叫不屬於本輪或已完成");
      job.used = true;
      // Agent 可並行派發，同輪只允許逐一執行，避免重複觸發有副作用的工具。
      const execution = serial.then(async () => {
        if (failure) throw failure;
        plan.signal?.throwIfAborted();
        const result = await job.call.execute();
        capture?.tool(id, result);
        return result;
      });
      serial = execution.then(() => {}, error => { failure ??= error; });
      return execution.catch(() => { throw new Error("工具執行中斷"); });
    },
  })]));

  const model = {
    prepareInput: plan.prepareInput,
    specificationVersion: "v2",
    provider: providerAlias,
    modelId: modelAlias,
    supportedUrls: {},
    async doGenerate({ prompt }) {
      try {
        if (failure) throw failure;
        plan.signal?.throwIfAborted();
        const next = await plan.infer(toolResults(prompt, previous), capture?.beginStep());
        plan.signal?.throwIfAborted();
        step++;
        const usage = next.usage;
        previous = "calls" in next
          ? next.calls.map((call, i) => ({ id: `step_${step}_${i}`, call, used: false })) : [];
        return {
          content: previous.length
            ? previous.map(({ id, call }) => ({
                type: "tool-call", toolCallId: id, toolName: call.name, input: JSON.stringify({ id }),
              }))
            : [{ type: "text", text: next.content }],
          finishReason: previous.length ? "tool-calls" : "stop",
          usage: {
            inputTokens: usage?.promptTokens, outputTokens: usage?.completionTokens,
            cachedInputTokens: usage?.cachedTokens,
            totalTokens: usage?.completionTokens == null ? undefined : usage.promptTokens + usage.completionTokens,
          },
          warnings: [],
        };
      } catch (error) {
        failure ??= error;
        throw new Error("Seppia 推論中斷");
      }
    },
  };

  try {
    const result = await active.run(model, () => agent.generate(plan.input, {
      instructions: plan.instructions, maxSteps: plan.maxSteps, modelSettings: { maxRetries: 0 },
      toolsets: plan.toolNames.length ? { discord: tools } : {},
      tracingContext, tracingOptions: { nestUnderParent: true },
    }));
    if (failure || result.error || !result.text) throw new Error("Agent 未產生文字");
    return result.text;
  } catch (error) {
    throw failure ?? error;
  }
}
