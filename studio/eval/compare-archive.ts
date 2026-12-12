import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { candidateText } from "../src/profile/replay.ts";
import { openProfileStore } from "../src/profile/storage.ts";
import { WorkingProfiles } from "../src/profile/working.ts";
import { archive,digest } from "./archive.ts";
import { predict,type Plan } from "./archive-methods.ts";
import { packet,reference,measure } from "./archive-score.ts";
import { client,config,directory } from "./env.ts";
import type { ChatCompleter } from "../../src/core/llm.js";

const file=(name:string)=>resolve(directory,"..",name);

async function compare() {
  const input=readFileSync(file("archive-labels.json"),"utf8");
  const {before,rows}=packet.parse(JSON.parse(input));
  const pools=new Map(archive(before).map(lines=>[digest(lines),lines]));
  let active=0;
  let filtered=0;
  const samples=rows.map(r=>{
    const lines=pools.get(r.digest);
    if (!lines || !pools.delete(r.digest)) throw new Error("找不到樣本或樣本重複");
    const gold=reference(lines,r.gold,before);
    for (const [index,answer] of gold.entries()) {
      if (answer.expired) continue;
      active++;
      if (!candidateText(lines[r.gold[index]!.line]!.text)) filtered++;
    }
    return {lines,gold,group:r.group};
  });
  pools.clear();
  let time=before;
  const db=new DatabaseSync(":memory:");
  const ttl=config.memory.ttlDays;
  const results=[];
  try {
    const store=new WorkingProfiles(await openProfileStore("",db),client,()=>time,"archive",ttl);
    const plans:Plan[]=["A","B","C"];
    for (const [id,{lines,gold,group}] of samples.entries()) {
      time=lines.at(-1)!.at;
      // 輪替順序，避免固定由同一組承擔第一個請求。只記錄數量，報表不保存對話內容與個人資料。
      for (let j=0;j<plans.length;j++) {
        const plan=plans[(id+j)%plans.length]!;
        const cost={calls:0,ms:0,prompt:0,completion:0,missing:0};
        const meter:ChatCompleter={async complete(messages){
          const start=performance.now();
          cost.calls++;
          try {
            const {usage,content}=await client.completeDetailed(messages);
            if (!usage || usage.completionTokens===undefined) cost.missing++;
            cost.prompt+=usage?.promptTokens??0;
            cost.completion+=usage?.completionTokens??0;
            return content;
          } finally { cost.ms+=Math.round(performance.now()-start); }
        }};
        try {
          const output=await predict(plan,lines,plan+id+"-",store,meter,ttl);
          results.push({id,group,plan,cost,...measure(output,gold,before),fields:output.map(p=>p.field)});
        } catch (err) {
          // 失敗不得計為正確留空，所有方案只比較共同完成的樣本。
          const failure=err instanceof SyntaxError || (err instanceof Error && err.name==="ZodError")
            ? "format" : "inference-or-replay";
          results.push({id,group,plan,cost,failed:true as const,failure});
        }
      }
      if ((id+1)%10===0) console.log("完成",id+1,"/",samples.length);
    }
  } finally { db.close(); }
  const excluded=new Set(results.filter(r=>r.failed).map(r=>r.id));
  const totals=()=>{
    const t={tp:0,fp:0,fn:0,wrongOwner:0,empty:0,correctEmpty:0};
    return {then:{...t},now:{...t},expired:0,misused:0,calls:0,ms:0,prompt:0,completion:0,missing:0};
  };
  const summary={A:totals(),B:totals(),C:totals()};
  for (const r of results) {
    const s=summary[r.plan];
    for (const k of Object.keys(r.cost) as (keyof typeof r.cost)[]) s[k]+=r.cost[k];
    if (r.failed || excluded.has(r.id)) continue;
    for (const view of ["then","now"] as const) {
      for (const k of Object.keys(s[view]) as (keyof typeof s.then)[]) s[view][k]+=r[view][k];
    }
    s.expired+=r.expired;
    s.misused+=r.misused;
  }
  const report={hash:createHash("sha256").update(input).digest("hex"),samples:samples.length,
    active,filtered,messages:samples.reduce((n,s)=>n+s.lines.length,0),excluded:excluded.size,summary};
  writeFileSync(file("archive-results-"+Date.now()+".json"),JSON.stringify({...report,results}),{flag:"wx"});
  console.log(JSON.stringify(report));
  if (excluded.size) process.exitCode=1;
}

compare().catch(()=>{console.error("無法完成評測，請檢查本機標註、封存與端點。");process.exitCode=1;});
