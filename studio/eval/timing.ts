import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildExtractionMessages } from "../../src/memory/auto-memory.js";
import { client, mainClient, directory } from "./env.js";
import { extractC } from "./extract.js";
import { percentile } from "./score.js";
import { cases } from "./cases.js";

async function foreground() {
  const start = performance.now();
  let first: number | undefined;
  const result = await mainClient.completeDetailed([
    { role:"system",content:"你是大肥魚。以繁體中文簡短回答，分兩句，每句結尾一個句號。" },
    { role:"user",content:"跟我說聲晚安，祝我明天順利。" },
  ],{ signal:AbortSignal.timeout(30000), preview:t=>{
    if (first === undefined && /[。！？!?]/.test(t)) first=performance.now();
  }});
  if (first===undefined && !result.content) throw new Error("無回覆");
  return { ms: Math.round((first ?? performance.now())-start), fallback:first===undefined };
}

async function run() {
  const rounds = ["p05","p13","u01","p03","p15","p10","p06","p09","p07"];
  const observations = { idle:[] as number[], A:[] as number[], C:[] as number[] };
  let fallbacks=0;
  await foreground();
  for (const [i,id] of rounds.entries()) {
    const text=cases.find(c=>c.id===id)!.text;
    const modes=["idle","A","C"] as const;
    for (let j=0;j<3;j++) {
      const mode=modes[(i+j)%3]!;
      const bg = mode==="A" ? client.complete(buildExtractionMessages("測試者",text,"",[]))
        : mode==="C" ? extractC(client,text,{},id,Date.now()) : Promise.resolve();
      const [measurement] = await Promise.all([new Promise<void>(resolve=>setTimeout(resolve,50)).then(foreground),bg]);
      observations[mode].push(measurement.ms);
      fallbacks+=Number(measurement.fallback);
    }
  }
  mkdirSync(directory,{recursive:true});
  writeFileSync(join(directory,"timing.json"),JSON.stringify({observations,fallbacks}));
  console.table(Object.entries(observations).map(([mode,t])=>({
    mode, n:t.length, p50:percentile(t,.5), p95:percentile(t,.95),
    pairedP50:percentile(t.map((ms,i)=>ms-observations.idle[i]!),.5),
  })));
  console.log("未收到完整首句而以全部回覆時間計入",fallbacks);
}
run().catch(()=>{console.error("測速未完成，未計分");process.exitCode=1;});
