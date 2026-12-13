import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { candidateText } from "../src/profile/replay.ts";
import { openProfileStore } from "../src/profile/storage.ts";
import { WorkingProfiles } from "../src/profile/working.ts";
import { archive,digest } from "./archive.ts";
import { predict,type Plan } from "./archive-methods.ts";
import { packet,reference,measure,emptyCounts,addCounts } from "./archive-score.ts";
import { client,memoryJudge,config,directory } from "./env.ts";
import type { ChatCompleter } from "../../src/core/llm.js";

const file=(name:string)=>resolve(directory,"..",name);

async function compare() {
  const regression=process.argv.includes("--regression");
  const holdout=regression || process.argv.includes("--holdout");
  const tiered=process.argv.includes("--tiered");
  const read=(name:string)=>readFileSync(file(tiered?"tiered/"+name:name),"utf8");
  const baseline=read("archive-labels.json");
  const input=holdout?read("archive-holdout.json"):baseline;
  const {before,rows}=packet.parse(JSON.parse(input));
  if (holdout) {
    const prior=packet.parse(JSON.parse(baseline));
    const used=new Set(prior.rows.map(r=>r.digest));
    if (prior.before!==before || rows.some(r=>used.has(r.digest))) throw new Error("兩批樣本重疊或基準時間不同");
  }
  const plans:Plan[]=regression?["D"]:holdout?["A","D"]:process.argv.includes("--development")?["D"]:["A","B","C"];
  const pools=new Map(archive(before).map(lines=>[digest(lines),lines]));
  let active=0;
  let filtered=0;
  const samples=rows.map(r=>{
    const lines=pools.get(r.digest);
    if (!lines || !pools.delete(r.digest)) throw new Error("找不到樣本或樣本重複");
    const gold=reference(lines,r.gold,before);
    for (const [index,answer] of gold.entries()) {
      if (answer.expired || answer.tier!=="required") continue;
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
            const {usage,content}=await (plan==="D"?memoryJudge:client).completeDetailed(messages);
            if (!usage || usage.completionTokens===undefined) cost.missing++;
            cost.prompt+=usage?.promptTokens??0;
            cost.completion+=usage?.completionTokens??0;
            return content;
          } finally { cost.ms+=Math.round(performance.now()-start); }
        }};
        try {
          const diagnostics={pending:0,removed:0};
          const output=await predict(plan,lines,plan+id+"-",store,meter,ttl,diagnostics);
          results.push({id,group,plan,cost,diagnostics,...measure(output,gold,before),fields:output.map(p=>p.field)});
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
    return {then:emptyCounts(),now:emptyCounts(),expired:0,misused:0,calls:0,ms:0,prompt:0,completion:0,missing:0};
  };
  const summary=Object.fromEntries(plans.map(p=>[p,totals()]));
  for (const r of results) {
    const s=summary[r.plan]!;
    for (const k of Object.keys(r.cost) as (keyof typeof r.cost)[]) s[k]+=r.cost[k];
    if (r.failed || excluded.has(r.id)) continue;
    for (const view of ["then","now"] as const) {
      addCounts(s[view],r[view]);
    }
    s.expired+=r.expired;
    s.misused+=r.misused;
  }
  const report={tiered,hash:createHash("sha256").update(input).digest("hex"),samples:samples.length,
    active,filtered,messages:samples.reduce((n,s)=>n+s.lines.length,0),excluded:excluded.size,summary};
  const prefix=regression?"regression-d-":holdout?"holdout-ad-":plans.length===1?"development-d-":"archive-results-";
  writeFileSync(file(prefix+Date.now()+".json"),JSON.stringify({...report,results}),{flag:"wx"});
  console.log(JSON.stringify(report));
  if (excluded.size) process.exitCode=1;
}

compare().catch(()=>{console.error("無法完成評測，請檢查本機標註、封存與端點。");process.exitCode=1;});
