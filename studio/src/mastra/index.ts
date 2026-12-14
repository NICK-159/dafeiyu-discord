import { modelAlias, providerAlias } from "../../model-alias.mjs";
import type { ProcessLLMRequestArgs } from "@mastra/core/processors";
import { SpanType } from "@mastra/core/observability";
import { registerApiRoute } from "@mastra/core/server";
import { cleanPreviews, readPreview, previewWriter } from "../../trace-preview.mjs";
import { createRedactor } from "../../trace-content.mjs";
import { formatTiming } from "../../threads-trace.mjs";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { PersonalMemory, profileProcessor } from "../profile/memory.js";
import { execFileSync } from "node:child_process";
import { parse } from "dotenv";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { openTraces, studioStorage } from "../../trace-storage.mjs";
import { Mastra } from "@mastra/core";
import { ChatCompletionsClient } from "../../../src/core/llm.js";
import { createTrendTracer } from "../../trends-trace.mjs";
import { estimateTokens } from "../../../src/core/text.js";
import { resolveDatabasePath } from "../../../src/config.js";
import { startTrends } from "../../../src/threads-trends.js";
import { ensureLocalReader } from "../../../src/threads-start.js";
import { FishAgent, threadsIntegration } from "../threads.js";
import { createTool } from "@mastra/core/tools";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { Observability, MastraStorageExporter, SensitiveDataFilter } from "@mastra/observability";
import { z } from "zod";

const root = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {encoding:"utf8"}).trim());
const env = parse(readFileSync(resolve(root, ".env")));
const endpoint = env.LLM_API_URL?.trim();
const model = env.LLM_MODEL?.trim();
if (!endpoint || !model) throw new Error("請先設定主專案的 LLM_API_URL 和 LLM_MODEL");

let active = 0, busyUntil = 0;
const seppia = createOpenAICompatible({
  name: providerAlias,
  baseURL: "http://localhost/v1",
  includeUsage: true,
  // 只把金鑰放進送往既有端點的請求，Studio 只看得到模型別名。
  fetch: async (_, init) => {
    const headers = new Headers(init?.headers);
    if (env.LLM_API_KEY) headers.set("authorization", "Bearer " + env.LLM_API_KEY.trim());
    const body = JSON.parse(String(init?.body));
    body.model = model;
    body.max_tokens ??= Number(env.LLM_MAX_OUTPUT_TOKENS || 512);
    body.temperature ??= Number(env.LLM_TEMPERATURE || 0.8);
    if (env.LLM_REASONING_EFFORT) body.reasoning_effort = env.LLM_REASONING_EFFORT;
    active++;
    try {
      return await fetch(endpoint, { ...init, headers, body: JSON.stringify(body), redirect: "error" });
    } finally {
      active--;
      busyUntil = Date.now() + 5000;
    }
  },
});

const clock = createTool({
  id: "taipei-time",
  description: "查詢現在的台北日期、時間及星期",
  inputSchema: z.object({}),
  execute: async () => ({ time: new Date().toLocaleString("zh-TW", {
    timeZone: "Asia/Taipei", dateStyle: "full", timeStyle: "medium",
  }) }),
});

mkdirSync(".local", { recursive: true });
const storage = new LibSQLStore({ id: "studio-local", url: "file:./.local/studio.db" });
// 個人檔案不共用可由 Studio 編輯的對話庫，也不放在 public 目錄內。
const checkout = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const profileDirectory = resolve(checkout, "data", "studio");
mkdirSync(profileDirectory, { recursive: true });
const profiles = new PersonalMemory(new LibSQLStore({
  id: "studio-profiles",
  url: pathToFileURL(resolve(profileDirectory, "profiles.db")).href,
}));
const settingsPath = resolve(checkout, ".env");
const localEnv = existsSync(settingsPath) ? parse(readFileSync(settingsPath)) : {};
const sharedStorage = (localEnv.MASTRA_BOT_ENABLED ?? env.MASTRA_BOT_ENABLED)?.trim() === "false"
  ? storage : await studioStorage(storage, openTraces(checkout));
const threads = threadsIntegration(checkout, { ...env, ...localEnv });
await ensureLocalReader(checkout, threads?.config);
const showPreviews = !/^(false|0|no|off)$/i.test((localEnv.MASTRA_TRACE_CONTENT ?? env.MASTRA_TRACE_CONTENT ?? "").trim());
const preview = previewWriter(checkout);
// Studio 匯出 inference 前已把圖片改寫為 [file]。在本輪請求備妥後，只暫存預覽識別碼。
const pending = new Map<string, ReturnType<typeof preview>>();
const previewProcessor = {
  id: "trace-previews",
  processLLMRequest({ prompt, tracing, stepNumber }: ProcessLLMRequestArgs) {
    const trace = tracing?.currentSpan?.traceId;
    if (!trace) return;
    const items = preview(prompt);
    if (!items.length) return;
    const key = trace + "/" + stepNumber;
    pending.set(key, items);
    setTimeout(() => pending.delete(key), 300_000).unref();
  },
};
let trends: ReturnType<typeof startTrends>;
const persona = readFileSync(resolve(root, env.PERSONA_PATH || "personas/dafeiyu.md"), "utf8");
const baseInstructions = persona +
  "\n這裡是本機測試室，使用繁體中文。需要知道當前時間時使用時間工具，不宣稱已連線 Discord。";
const fish = new FishAgent({
  id: "dafeiyu",
  name: "大肥魚",
  instructions: () => [baseInstructions, trends?.prompt(Number(env.LLM_CONTEXT_TOKENS || 4096)
    - estimateTokens(baseInstructions) - Number(env.LLM_MAX_OUTPUT_TOKENS || 512) - 800)].filter(Boolean).join("\n\n"),
  model: seppia.chatModel(modelAlias),
  tools: () => ({ clock, ...threads?.tools() }),
  defaultOptions: threads?.defaultOptions,
  skills: threads?.skills ?? [],
  inputProcessors: [profileProcessor(profiles), ...(threads?.inputProcessors ?? []), ...(showPreviews ? [previewProcessor] : [])],
  memory: new Memory({ storage, options: { lastMessages: 16, semanticRecall: false } }),
});

const port = Number(process.env.DAFEIYU_STUDIO_PORT || 4111);
const redact = createRedactor({ ...env, ...localEnv });
void cleanPreviews(checkout);
setInterval(() => void cleanPreviews(checkout), 60 * 60_000).unref();
const previewRoute = registerApiRoute("/dafeiyu/previews/:id", {
  method: "GET",
  handler: async c => {
    const host = c.req.header("host");
    if (!showPreviews || (host !== "127.0.0.1:" + port && host !== "localhost:" + port) ||
        c.req.header("sec-fetch-site") !== "same-origin") return c.notFound();
    const image = await readPreview(checkout, c.req.param("id"));
    if (!image) return c.notFound();
    return new Response(new Uint8Array(image), { headers: {
      "Content-Type": "image/jpeg", "Cache-Control": "private, no-store",
      "Cross-Origin-Resource-Policy": "same-origin", "X-Content-Type-Options": "nosniff",
    } });
  },
});

export const mastra = new Mastra({
  agents: { dafeiyu: fish },
  tools: { clock },
  storage: sharedStorage,
  server: { host: "127.0.0.1", port, apiRoutes: [previewRoute] },
  observability: new Observability({
    configs: { local: { serviceName: "dafeiyu", exporters: [new MastraStorageExporter({ customSpanFormatter: span => {
      const formatted = formatTiming(span);
      if (!span.endTime) return formatted;
      const model = [SpanType.MODEL_STEP, SpanType.MODEL_INFERENCE, SpanType.MODEL_GENERATION] as SpanType[];
      const index = span.attributes && "stepIndex" in span.attributes ? span.attributes.stepIndex : 0;
      const items = model.includes(span.type) ? pending.get(span.traceId + "/" + (index ?? 0)) : undefined;
      return { ...formatted, input: redact(formatted.input), output: redact(formatted.output), ...(items?.length ? {
        metadata: { ...formatted.metadata, dafeiyuPreviews: items },
      } : {}) };
    } })], spanOutputProcessors: [new SensitiveDataFilter()] } },
  }),
});

trends = startTrends(checkout, threads?.config, {
  dbPath: resolveDatabasePath({ DB_PATH: process.env.DB_PATH ?? env.DB_PATH }, checkout),
  followBot: process.env.DAFEIYU_STUDIO_FROM_BOT === "1",
  enabled: localEnv.THREADS_TRENDS_ENABLED ?? env.THREADS_TRENDS_ENABLED,
  idle: () => !active && Date.now() >= busyUntil,
  persona, describe: threads?.describe,
  trace: createTrendTracer(mastra.observability, showPreviews ? redact : undefined),
  inputBudget: Math.min(3600, Number(env.LLM_CONTEXT_TOKENS || 4096) - 1000),
  client: new ChatCompletionsClient({ apiUrl: endpoint, model, apiKey: env.LLM_API_KEY,
    reasoningEffort: "none", temperature: 0, maxOutputTokens: 900, timeoutMs: 30000 }),
});
