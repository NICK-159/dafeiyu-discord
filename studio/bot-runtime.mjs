import { createTrendTracer, createHintTracer, trendSpan } from "./trends-trace.mjs";
import { timingSpan, formatTiming } from "./threads-trace.mjs";
import { previewWriter } from "./trace-preview.mjs";
import { captureTurn, createRedactor } from "./trace-content.mjs";
import { openTraces } from "./trace-storage.mjs";
import { Mastra } from "@mastra/core";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { SpanType } from "@mastra/core/observability";
import { MastraStorageExporter, Observability } from "@mastra/observability";
import { z } from "zod";
import { discordAgent, generateReply } from "./bot-agent.mjs";

// 只轉存白名單欄位。需要顯示對話時，另外附上經過遮罩的實際 Seppia 請求和工具資料。
const visible = new Set([
  SpanType.WORKFLOW_RUN, SpanType.WORKFLOW_STEP, SpanType.AGENT_RUN, SpanType.MODEL_GENERATION,
  SpanType.MODEL_STEP, SpanType.MODEL_INFERENCE, SpanType.TOOL_CALL, SpanType.PROCESSOR_RUN,
]);
const emojiSpan = span => span.type === SpanType.GENERIC && span.name === "discord.emoji-vision";
const unicodeEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
const reactionSpan = span => span.type === SpanType.GENERIC && span.name === "discord.reaction";
const reactionOutput = z.object({
  status: z.enum(["success", "failed", "skipped", "timeout"]),
  reason: z.enum(["missing_permissions", "missing_access", "unknown_message", "unknown_emoji",
    "reaction_limit", "rate_limited", "disabled", "unavailable", "rejected", "unconfirmed"]).optional(),
  code: z.number().int().optional(), fallback: z.boolean(), ms: z.number().int().nonnegative(),
});
function safeSpan(span, captures) {
  if (timingSpan(span)) span = formatTiming(span);
  const usage = span.attributes?.usage;
  const saved = {};
  for (const key of [
    "id", "traceId", "name", "type", "entityType", "entityId", "entityName", "parentSpanId",
    "startTime", "endTime", "isEvent", "isRootSpan", "serviceName", "rootEntityType", "rootEntityId",
    "rootEntityName", "parentEntityType", "parentEntityId", "parentEntityName", "errorCount", "outcome",
    "provider", "model", "timeToFirstTokenMs", "nestedUnderParent",
  ]) saved[key] = span[key];
  if (trendSpan(span)) {
    saved.input = span.input;
    saved.output = span.output;
  }
  if (timingSpan(span) && Number.isSafeInteger(span.output?.ms)) saved.output = { ms: span.output.ms };
  if (span.type === SpanType.WORKFLOW_RUN) saved.input = input.safeParse(span.input).data;
  if (reactionSpan(span)) {
    saved.output = reactionOutput.safeParse(span.output).data;
    if (captures.has(span.traceId)) saved.input = z.object({
      emoji: z.string().refine(value => unicodeEmoji.test(value) || unicodeEmoji.test(value + "\uFE0F")
        || /^:[a-zA-Z0-9_]{2,32}:$/.test(value)),
    }).safeParse(span.input).data;
  }
  if (emojiSpan(span)) {
    saved.input = z.object({ count: z.number().int().min(1).max(9) }).safeParse(span.input).data;
    saved.output = z.object({
      status: z.enum(["success", "partial", "failed", "deferred"]),
      recognized: z.number().int().min(0).max(9),
      reason: z.enum(["download", "vision", "invalid_result", "busy", "internal"]).optional(),
    }).safeParse(span.output).data;
  }
  if (span.errorInfo) saved.errorInfo = { message: "對話中斷" };
  if (usage) {
    saved.attributes = { usage: {
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
      inputDetails: { cacheRead: usage.inputDetails?.cacheRead },
    } };
    saved.output = {
      promptTokens: usage.inputTokens, completionTokens: usage.outputTokens,
      cachedTokens: usage.inputDetails?.cacheRead,
    };
  }
  if (span.endTime) captures.get(span.traceId)?.attach(span, saved);
  return saved;
}

// 工作流程只接收白名單中的統計資料。透過 runId 尋找程序內的回呼，避免序列化逐字稿、圖片和工具結果。
const input = z.object({
  source: z.enum(["voice", "text"]), layout: z.enum(["append", "rebuild", "legacy"]),
  streaming: z.boolean(), tools: z.number(),
});
const output = z.object({ completed: z.boolean() });

function workflow(id, pending, captures, clean, preview) {
  const round = createStep({
    id: "model-and-tools",
    inputSchema: input,
    outputSchema: output,
    retries: 0,
    execute: async ({ runId, tracingContext, mastra }) => {
      const turn = pending.get(runId);
      if (!turn || turn.done) throw new Error("找不到進行中的對話");
      try {
        const traceId = tracingContext?.currentSpan?.traceId;
        const capture = clean && traceId ? captureTurn(turn.plan, clean, preview) : undefined;
        if (capture) {
          turn.traceId = traceId;
          captures.set(traceId, capture);
        }
        const raw = await generateReply(mastra.getAgent("discord"), turn.plan, tracingContext, capture);
        turn.text = await turn.plan.finalize(raw, emoji => {
          const span = tracingContext?.currentSpan?.createChildSpan({
            type: SpanType.GENERIC, name: "discord.reaction", input: { emoji },
          });
          return output => span?.end({ output });
        });
        capture?.finish(turn.text);
        turn.done = true;
        return { completed: true };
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
  }).then(round).commit();
}

// 背景批次不隸屬任何聊天。工作流程只接收數量，圖片與辨識結果由內容追蹤開關控制。
function emojiWorkflow(pending, captures, clean, preview) {
  const schema = z.object({ count: z.number().int().min(1).max(9) });
  return createWorkflow({
    id: "discord-emojis", inputSchema: schema, outputSchema: output,
    retryConfig: { attempts: 0 }, options: { shouldPersistSnapshot: () => false },
  }).then(createStep({
    id: "emoji-batch", inputSchema: schema, outputSchema: output, retries: 0,
    async execute({ runId, inputData, tracingContext }) {
      const job = pending.get(runId);
      const span = tracingContext?.currentSpan?.createChildSpan({
        type: SpanType.GENERIC, name: "discord.emoji-vision", input: inputData,
      });
      let items, labels;
      if (clean && span) {
        job.traceId = span.traceId;
        captures.set(span.traceId, {
          attach(current, saved) {
            if (!emojiSpan(current)) return;
            if (labels) saved.input = { ...saved.input, labels };
            if (items?.length) saved.metadata = { dafeiyuPreviews: items };
            if (job.report) saved.output = { ...saved.output, results: clean(job.report.results) };
          },
        });
      }
      try {
        job.report = await job.work((image, names) => {
          if (!clean) return;
          labels = clean(names.map((name, i) => ({ index: i + 1, name })));
          items = preview?.([{ role: "user", content: [{ type: "image_url", image_url: { url: image } }] }]);
        });
      } catch {
        job.report = { status: "failed", reason: "internal", results: [] };
      } finally {
        span?.end({ output: { status: job.report.status, reason: job.report.reason, recognized: job.report.results.length } });
      }
      return { completed: true };
    },
  })).commit();
}

/** @returns {Promise<import("../src/core/turn-runner.js").BotRuntime>} */
export async function createBotRuntime(root, storage = openTraces(root), traceContent = false) {
  const captures = new Map();
  const clean = traceContent ? createRedactor() : undefined;
  const preview = traceContent ? previewWriter(root) : undefined;
  const pending = new Map();
  const observability = new Observability({
    configs: { local: { serviceName: "dafeiyu-discord",
      spanFilter: span => visible.has(span.type) || timingSpan(span) || reactionSpan(span) || emojiSpan(span) || trendSpan(span),
      exporters: [new MastraStorageExporter({ maxBatchWaitMs: 500, customSpanFormatter: span => safeSpan(span, captures) })] } },
  });
  let mastra;
  try {
    await storage.init();
    mastra = new Mastra({
      storage, observability, logger: false,
      agents: { discord: discordAgent() },
      workflows: {
        emojis: emojiWorkflow(pending, captures, clean, preview),
        text: workflow("discord-text", pending, captures, clean, preview),
        voice: workflow("discord-voice", pending, captures, clean, preview),
      },
    });
  } catch (error) {
    await storage.close();
    throw error;
  }
  return {
    traceHints: createHintTracer(observability, clean),
    traceTrends: createTrendTracer(observability, clean),
    async traceEmoji(count, work) {
      const run = await mastra.getWorkflow("emojis").createRun();
      const job = { work };
      pending.set(run.runId, job);
      try {
        const result = await run.start({ inputData: { count } });
        if (result.status !== "success" || !job.report) throw Error("表情辨識流程中斷");
        return job.report;
      } finally {
        pending.delete(run.runId);
        if (job.traceId) captures.delete(job.traceId);
      }
    },
    async run(plan) {
      const { info } = plan;
      const run = await mastra.getWorkflow(info.source).createRun();
      const turn = { plan, done: false };
      pending.set(run.runId, turn);
      try {
        const result = await run.start({ inputData: input.parse(info) });
        if (result.status !== "success" || !turn.done || turn.error) throw new Error("對話流程未完成");
        return turn.text;
      } catch (error) {
        throw turn.error ?? error;
      } finally {
        pending.delete(run.runId);
        if (turn.traceId) captures.delete(turn.traceId);
      }
    },
    async close() {
      try { await mastra.shutdown(); }
      finally { await storage.close(); }
    },
  };
}
