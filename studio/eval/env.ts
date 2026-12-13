import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "dotenv";
import { loadAppConfig, parseChannelIds } from "../../src/config.js";
import { ChatCompletionsClient, createAuxiliaryLlmConfig } from "../../src/core/llm.js";

const root = dirname(execFileSync("git", ["rev-parse","--path-format=absolute","--git-common-dir"],{ encoding:"utf8" }).trim());
const env = parse(readFileSync(resolve(root,".env")));
export const config = loadAppConfig(Object.fromEntries(Object.entries(env).filter(([k]) => /^(LLM_|MEMORY_|CONVERT_)/.test(k))));
const endpoint = new URL(config.llm.apiUrl);
if (!/^(localhost|\[::1\]|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(endpoint.hostname)) {
  throw new Error("僅允許本機或區網 Strata");
}
const localFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: "error" });
const auxiliaryConfig=createAuxiliaryLlmConfig(config.llm, config.llm.auxReasoningEffort);
export const client = new ChatCompletionsClient(auxiliaryConfig, localFetch);
// 只降低 D 評測的取樣波動，不改對話及其他輔助任務。
export const memoryJudge = new ChatCompletionsClient({...auxiliaryConfig,temperature:0},localFetch);
export const cancellable = (signal:AbortSignal) => new ChatCompletionsClient(auxiliaryConfig, (input,init)=>
  localFetch(input,{...init,signal:init?.signal?AbortSignal.any([signal,init.signal]):signal}));
export const mainClient = new ChatCompletionsClient(config.llm, localFetch);
export const database = resolve(root,env.DB_PATH?.trim() || "data/dafeiyu.sqlite");
export const botId = env.DISCORD_CLIENT_ID?.trim() ?? "";
export const directory = resolve(import.meta.dirname, "../../data/profile-eval");

export function archiveChannels() {
  return parseChannelIds(env.MEMORY_CHANNELS ?? env.ALLOWED_CHANNELS, "MEMORY_CHANNELS");
}
