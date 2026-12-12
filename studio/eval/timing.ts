import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InferenceQueue } from "./priority.js";
import { cancellable, client, mainClient, directory } from "./env.js";
import { extractC } from "../src/profile/extract.js";
import { percentile } from "./score.js";
import { cases } from "./cases.js";

async function foreground(start=performance.now()) {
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
  const observations = { idle:[] as number[], C:[] as number[], priority:[] as number[] };
  const delay=process.argv.includes("--inflight")?350:50;
  const queue=new InferenceQueue(250);
  let completed=0, failures=0;
  let fallbacks=0;
  await foreground();
  for (const [i,id] of rounds.entries()) {
    const text=cases.find(c=>c.id===id)!.text;
    const modes=["idle","C","priority"] as const;
    for (let j=0;j<3;j++) {
      const mode=modes[(i+j)%3]!;
      const aux=mode==="priority"?queue.auxiliary(cancellable):client;
      const bg = mode==="idle" ? Promise.resolve()
        : extractC(aux,text,{},id,Date.now()).then(()=>{completed++;},()=>{failures++;});
      await new Promise<void>(resolve=>setTimeout(resolve,delay));
      const arrival=performance.now();
      const fg=mode==="priority"?queue.submit("voice",()=>foreground(arrival)):foreground(arrival);
      const [measurement] = await Promise.all([fg,bg]);
      observations[mode].push(measurement.ms);
      fallbacks+=Number(measurement.fallback);
    }
  }
  mkdirSync(directory,{recursive:true});
  const stats={delay,interrupted:queue.interrupted,completed,failures,fallbacks};
  writeFileSync(join(directory,"priority-"+delay+".json"),JSON.stringify({observations,...stats}));
  console.log(stats);
  if (failures) process.exitCode=1;
  console.table(Object.entries(observations).map(([mode,t])=>({
    mode, n:t.length, p50:percentile(t,.5), p95:percentile(t,.95),
    pairedP50:percentile(t.map((ms,i)=>ms-observations.idle[i]!),.5),
  })));
  console.log("未收到完整首句而以全部回覆時間計入",fallbacks);
}
run().catch(()=>{console.error("測速未完成，未計分");process.exitCode=1;});
