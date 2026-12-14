import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LibSQLStore } from "@mastra/libsql";
import { Memory } from "@mastra/memory";
import { AutoMemoryExtractor } from "../../src/memory/auto-memory.js";
import { MemoryStore } from "../../src/memory/memory.js";
import { toTraditionalTaiwan } from "../../src/core/traditional.js";
import { profileSchema, apply, parseAction, type Profile } from "../src/profile/schema.js";
import { cases, holdout, transfer, type Example } from "./cases.js";
import { client, config, directory } from "./env.js";
import { decide } from "../src/profile/decide.js";
import { extractC } from "../src/profile/extract.js";
import { summarize, type Row } from "./score.js";

const v3=process.argv.includes("--v3");
async function run(input: Example[], history: boolean, name: string) {
  const db = new DatabaseSync(":memory:");
  const store = new MemoryStore(db, config.memory.ttlDays, undefined, config.memory);
  let calls = 0, failed = false, baseline = false;
  const measured = { complete: async (...args: Parameters<typeof client.complete>) => {
    calls++;
    try { return await client.complete(...args); }
    catch (error) {
      if (!baseline && error instanceof Error && "kind" in error && error.kind === "invalid_response") throw new Error("empty-response");
      failed = true;
      throw new Error("Seppia request failed");
    }
  }};
  const a = new AutoMemoryExtractor(measured, store, {
    runWhenIdle: task => task(), contextTokens: config.llm.contextTokens,
    ...(config.convertToTraditional ? {formatText: toTraditionalTaiwan} : {}),
  });
  const storage = new LibSQLStore({ id: "evaluation", url: ":memory:" });
  const results: Row[] = [];
  try {
    await storage.init();
    const wm = new Memory({ storage, options: { semanticRecall:false,
      workingMemory:{ enabled:true, scope:"resource", agentManaged:false, schema:profileSchema } } });
    if (config.convertToTraditional) toTraditionalTaiwan("測試");
    const owners = new Set<string>();
    for (const [i, ex] of input.entries()) {
      if (owners.has(ex.id)) throw new Error("duplicate-case");
      owners.add(ex.id);
      for (const method of (v3 ? ["C"] as const : i % 2 ? ["C","B","A"] as const : ["A","B","C"] as const)) {
        const owner = method + ex.id;
        const key = {resourceId:owner,threadId:owner};
        const seed: Profile = {};
        for (const [field,value] of ex.before) {
          if (method === "A") store.set("eval",owner,field,value,{source:ex.manual ? "manual" : "channel"});
          else apply(seed,{field,value,op:ex.manual ? "manual":"statement"},"prior",Date.now()-1000);
        }
        if (method !== "A") await wm.updateWorkingMemory({...key,workingMemory:JSON.stringify(seed)});
        const start = performance.now();
        calls = 0;
        failed = false;
        baseline = method === "A";
        let actual: string[][] = [];
        if (method === "A") {
          await a.schedule("eval",owner,"測試者",ex.text,ex.reply ?? "");
          actual = store.list("eval",owner).map(({key,value})=>[key,value]);
        } else {
          const state = profileSchema.parse(JSON.parse((await wm.getWorkingMemory(key))!));
          const prev = JSON.stringify(state);
          if (method === "B") apply(state, parseAction(ex.text),"current",Date.now());
          else {
            try {
              if (v3) await decide(measured,ex.text,state,"current",Date.now(),new Map(),[]);
              else await extractC(measured,ex.text,state,"current",Date.now());
            }
            catch (error) {
              if (!(error instanceof Error) || !["invalid-json","invalid-batch","empty-response","Seppia request failed"].includes(error.message)) throw error;
              failed = true;
            }
          }
          const json = JSON.stringify(profileSchema.parse(state));
          if (json !== prev) await wm.updateWorkingMemory({...key,workingMemory:json});
          const final = profileSchema.parse(JSON.parse((await wm.getWorkingMemory(key))!));
          actual = Object.entries(final).flatMap(([field,items])=>items.map(item=>[field,item.value]));
        }
        results.push({ id:ex.id,method,actual,calls,failed,ms:Math.round(performance.now()-start) });
      }
      if ((i+1)%10===0) console.log("已完成",i+1,"/",input.length);
    }
    const metrics = summarize(input,results,v3?["C"]:undefined);
    mkdirSync(directory,{recursive:true});
    writeFileSync(join(directory,(v3?"v3-":"")+name+".json"),JSON.stringify(history?{metrics}:{metrics,results},null,2));
    console.table(metrics);
    if (results.some(r=>r.failed)) process.exitCode=1;
  } finally { a.stop(); db.close(); await storage.close(); }
}
const history = process.argv.includes("--history");
const fresh = process.argv.includes("--holdout");
const additional = process.argv.includes("--transfer");
const input = additional ? transfer : history ? (await import("./sample.js")).sample() : fresh ? holdout : cases;
await run(input, history, additional?"transfer":history?"sample-summary":fresh?"holdout":"synthetic");
