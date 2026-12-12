import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "dotenv";
import { config } from "./env.js";
import { loadPersona, PROJECT_ROOT } from "../../src/config.js";
import { ChatEngine } from "../../src/core/chat.js";
import { createKeepAliveFetch } from "../../src/core/keepAliveFetch.js";
import { ChatCompletionsClient, type LlmUsageInfo } from "../../src/core/llm.js";
import { firstPlayableSpeech, SPEECH_LANG_TAG_PROMPT_SECTION } from "../../src/voice/multilingual-tts.js";
import { createBotRuntime } from "../bot-runtime.mjs";

const root = dirname(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {encoding:"utf8"}).trim());
const env = parse(readFileSync(resolve(root, ".env")));
const questions = [
  "大肥魚，簡短跟我打個招呼。", "你最喜歡吃什麼？用一句話說。",
  "我要去玩 Minecraft，幫我加油，一句就好。", "那我先走了，簡短道別吧。",
];
const modes = ["direct", "mastra"] as const;
type Sample = {
  mode: typeof modes[number]; source: string; pair: number; index: number;
  first?: number; total: number; beforeFetch: number; layout: string; usage?: LlmUsageInfo;
};
function median(values: number[]) {
  const a = [...values].sort((a,b) => a-b);
  if (!a.length) return "-";
  return +((a[Math.floor((a.length - 1)/2)]! + a[Math.floor(a.length/2)]!) / 2).toFixed(1);
}

async function run() {
  const persona = await loadPersona(resolve(root, env.PERSONA_PATH || "personas/dafeiyu.md"));
  const base = resolve(PROJECT_ROOT, "data/bot-eval-playable");
  mkdirSync(base, { recursive: true });
  const directory = mkdtempSync(resolve(base, "run-"));
  const runtime = await createBotRuntime(directory);
  const pool = createKeepAliveFetch(config.llm.keepAliveMs);
  const rows: Sample[] = [];
  try {
    for (const source of ["voice", "text"]) {
      // AB/BA 平衡相同前綴在共用端點上的先後順序。每組使用全新逐字稿，首輪與延續輪分開計算。
      for (let pair = 0; pair < 8; pair++) {
        for (const mode of pair % 2 ? [...modes].reverse() : modes) {
          let row: Sample;
          let start = 0;
          const completer = new ChatCompletionsClient(config.llm, (input, init) => {
            row.beforeFetch = performance.now() - start;
            return pool.fetchImpl(input, { ...init, redirect: "error" });
          }, { onUsage: usage => { row.usage = usage; } });
          const engine = new ChatEngine({
            persona, completer, turns: mode === "mastra" ? runtime : undefined,
            contextTokens: config.llm.contextTokens, maxOutputTokens: config.llm.maxOutputTokens,
            queueMaxPending: config.queueMaxPending, historyMaxMessages: config.historyMaxMessages,
            onPromptLayout: info => { row.layout = info.mode; },
          });
          for (const [index, text] of questions.entries()) {
            row = { mode, source, pair, index, layout: "", total: 0, beforeFetch: 0 };
            start = performance.now();
            await engine.reply(source + ":local", text, "測試者", source === "voice" ? {
              extraSystemPrompt: SPEECH_LANG_TAG_PROMPT_SECTION,
              stream: { signal: AbortSignal.timeout(30000), preview(t) {
                if (row.first === undefined && firstPlayableSpeech(t, [])) row.first = performance.now() - start;
              } },
            } : undefined);
            row.total = performance.now() - start;
            rows.push(row);
          }
        }
      }
    }
    writeFileSync(resolve(directory,"metrics.json"), JSON.stringify(rows));
    for (const source of ["voice","text"]) for (const mode of modes) {
      const all = rows.filter(r => r.source === source && r.mode === mode);
      const warm = all.filter(r => r.index > 0);
      const reported = warm.filter(r => r.usage?.cachedTokens !== undefined);
      const hits = reported.reduce((sum,r) => sum + r.usage!.cachedTokens!, 0);
      const total = reported.reduce((sum,r) => sum + r.usage!.promptTokens, 0);
      console.log({ source, mode, warm: warm.length, append: warm.filter(r=>r.layout==="append").length,
        preview: warm.filter(r=>r.first!==undefined).length,
        medianFirstOrEnd: median(warm.map(r=>r.first ?? r.total)),
        medianTotal: median(warm.map(r => r.total)),
        medianBeforeFetch: median(warm.map(r => r.beforeFetch)),
        cacheReports: reported.length, cachePercent: total ? (100*hits/total).toFixed(1) : "-" });
    }
  } finally {
    await Promise.all([runtime.close(), pool.close()]);
  }
}
run().catch(() => { console.error("本機測速未完成，不列入成績"); process.exitCode = 1; });
