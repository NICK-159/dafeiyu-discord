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

const strata = createOpenAICompatible({
  name: "strata",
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
    return fetch(endpoint, { ...init, headers, body: JSON.stringify(body), redirect: "error" });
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
const fish = new FishAgent({
  id: "dafeiyu",
  name: "大肥魚",
  instructions: readFileSync(resolve(root, env.PERSONA_PATH || "personas/dafeiyu.md"), "utf8") +
    "\n這裡是本機測試室，使用繁體中文。需要知道當前時間時使用時間工具，不宣稱已連線 Discord。",
  model: strata.chatModel("dafeiyu-strata"),
  tools: () => ({ clock, ...threads?.tools() }),
  defaultOptions: threads?.defaultOptions,
  skills: threads?.skills ?? [],
  inputProcessors: [profileProcessor(profiles), ...(threads?.inputProcessors ?? [])],
  memory: new Memory({ storage, options: { lastMessages: 16, semanticRecall: false } }),
});

export const mastra = new Mastra({
  agents: { dafeiyu: fish },
  tools: { clock },
  storage: sharedStorage,
  server: { host: "127.0.0.1", port: Number(process.env.DAFEIYU_STUDIO_PORT || 4111) },
  observability: new Observability({
    configs: { local: { serviceName: "dafeiyu", exporters: [new MastraStorageExporter({ customSpanFormatter: formatTiming })], spanOutputProcessors: [new SensitiveDataFilter()] } },
  }),
});
