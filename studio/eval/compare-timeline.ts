import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ChatCompleter } from "../../src/core/llm.js";
import { memoryJudge,config,directory } from "./env.ts";
import { archive,digest,type Line } from "./archive.ts";
import { packet,reference,score,compareStates,emptyCounts,addCounts } from "./archive-score.ts";
import { timeline } from "./archive-timeline.ts";
import { facts } from "./archive-methods.ts";
import { fields, type Profile } from "../src/profile/schema.ts";

const file=(name:string)=>resolve(directory,"..",name);
type Answers=ReturnType<typeof reference>;

async function run() {
  const tiered=process.argv.includes("--tiered");
  const sources=process.argv.includes("--third")?["blind3-labels.json"]:["archive-labels.json","archive-holdout.json"];
  const read=(name:string)=>packet.parse(JSON.parse(readFileSync(file(name),"utf8")));
  const sets=sources.map(read);
  const revised=tiered?sources.map(name=>read("tiered/"+name)):sets;
  const before=sets[0]!.before;
  if (![...sets,...revised].every(s=>s.before===before)) throw new Error("基準時間不同");
  const rows=revised.flatMap(s=>s.rows);
  if (rows.length!==sets.flatMap(s=>s.rows).length) throw new Error("評分樣本數不同");
  const identities=new WeakMap<Line,string>();
  const pool=new Map(archive(before,identities).map(lines=>[digest(lines),lines]));
  const samples=sets.flatMap(s=>s.rows).map((row,index)=>{
    const current=rows[index]!;
    if (row.digest!==current.digest || row.group!==current.group) throw new Error("評分樣本或順序不同");
    const lines=pool.get(row.digest);
    if (!lines || !pool.delete(row.digest)) throw new Error("樣本重疊或不符");
    const answers=(labels:typeof row.gold)=>reference(lines,labels,before).map((answer,i)=>{
      const source=lines[labels[i]!.line]!;
      return {...answer,speaker:identities.get(source)!,at:source.at};
    });
    return {lines,gold:answers(current.gold),original:answers(row.gold)};
  }).sort((a,b)=>a.lines[0]!.at-b.lines[0]!.at);
  pool.clear();

  // 兩批既有標註僅含新增和單值替換，沒有明確的刪除事件。
  // 合併後每個人同一單值只取最後一筆，避免把多次觀察當成多個答案。
  function finalAnswers(key:"gold"|"original") {
    const expected:Answers=[];
    for (const answer of samples.flatMap(s=>s[key]).sort((a,b)=>a.at-b.at)) {
      // 此次不應新增，不代表應刪除先前已確認的事實。
      if (answer.tier==="forbidden") continue;
      const prior=expected.findIndex(g=>g.speaker===answer.speaker && g.field===answer.field &&
        (fields[g.field].limit===1 || g.values.some(v=>answer.values.includes(v))));
      if (prior>=0) expected.splice(prior,1);
      expected.push(answer);
    }
    return expected;
  }
  const expected=finalAnswers("gold");
  const original=finalAnswers("original");
  async function once() {
    const cost={calls:0,ms:0,prompt:0,completion:0,missing:0};
    const meter:ChatCompleter={async complete(messages){
      const start=performance.now();
      cost.calls++;
      try {
        const {content,usage}=await memoryJudge.completeDetailed(messages);
        cost.prompt+=usage?.promptTokens??0;
        cost.completion+=usage?.completionTokens??0;
        if (!usage || usage.completionTokens===undefined) cost.missing++;
        return content;
      } finally {cost.ms+=Math.round(performance.now()-start);}
    }};
    const ttl=config.memory.ttlDays;
    const runner=await timeline(meter,ttl);
    try {
      let multi=0,pending=0;
      const failed:number[]=[];
      const profiles=new Map<string,Profile>();
      const events=emptyCounts(),strictEvents=emptyCounts();
      const snapshot=async (keys:Set<string>,at:number)=>{
        const current=new Map<string,Profile>();
        for (const key of keys) current.set(key,(await runner.read(key,at)).profile);
        return facts(current,ttl);
      };
      for (const [i,{lines,gold,original:strict}] of samples.entries()) {
        if (new Set(lines.map(l=>l.speaker)).size>1) multi++;
        const owners=new Set(lines.map(l=>identities.get(l)!));
        const prior=await snapshot(owners,lines[0]!.at);
        try {
          const decisions=await runner.replay(lines,identities);
          pending+=decisions.filter(d=>d==="pending").length;
        } catch { failed.push(i); continue; }
        // 同一份新增結果交由兩套標註評分。歸屬錯誤只看同一段，不跨段猜測。
        const after=await snapshot(owners,lines.at(-1)!.at);
        const added=after.filter(p=>!prior.some(q=>q.speaker===p.speaker && q.field===p.field && q.value===p.value));
        addCounts(events,score(added,gold));
        if (tiered) addCounts(strictEvents,score(added,strict));
        if ((i+1)%20===0) console.log("跨段重播",i+1,"/",samples.length);
      }
      const keys=new Set(samples.flatMap(s=>s.lines.map(l=>identities.get(l)!)));
      for (const key of keys) profiles.set(key,(await runner.read(key,before)).profile);
      const predictions=facts(profiles,ttl);
      // 失敗片段不從答案剔除。以最終實際讀到的檔案為準。
      const now=score(predictions,expected.filter(g=>!g.expired));
      const expired=expected.filter(g=>g.expired);
      const past=score(predictions,expired);
      const stale=past.tp+past.optionalSaved;
      const byField=Object.fromEntries([...new Set([...predictions,...expected].map(x=>x.field))].map(f=>{
        const {tp,fp,fn,optionalSaved,optionalSkipped}=score(predictions.filter(p=>p.field===f),expected.filter(g=>!g.expired && g.field===f));
        return [f,{tp,fp,fn,optionalSaved,optionalSkipped}];
      }));
      const report={byField,samples:samples.length,messages:samples.reduce((n,s)=>n+s.lines.length,0),multi,
        failed,pending,tiered,events,...now,expired:expired.length,stale,cost,
        strict:tiered?{events:strictEvents,now:score(predictions,original.filter(g=>!g.expired))}:undefined};
      return {report,state:predictions};
    } finally {runner.close();}
  }
  const repeats=Number(process.argv.find(arg=>arg.startsWith("--repeat="))?.slice(9)??1);
  if (!Number.isSafeInteger(repeats) || repeats<1 || repeats>10) throw new Error("重跑次數超出範圍");
  const states:ReturnType<typeof facts>[]=[];
  const runs=[];
  for (let n=0;n<repeats;n++) {
    const {state,report}=await once();
    runs.push(report);
    states.push(state);
    console.log(JSON.stringify(report));
    if (report.failed.length) process.exitCode=1;
  }
  const consistency=repeats>1 && !runs.some(r=>r.failed.length)?compareStates(states):null;
  if (repeats>1) console.log(JSON.stringify({consistency}));
  const prefix=repeats>1?"stability-":"timeline-";
  writeFileSync(file(prefix+Date.now()+".json"),JSON.stringify(repeats>1?{runs,consistency}:runs[0]),{flag:"wx"});
}
run().catch(()=>{console.error("無法完成跨段評測，請檢查隔離環境與樣本。");process.exitCode=1;});
