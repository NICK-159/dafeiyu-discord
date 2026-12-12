import type { Example } from "./cases.js";
export type Row = { method:"A"|"B"|"C"; id:string; actual:string[][]; failed:boolean; ms:number; calls:number };
const keys = (pairs:string[][]) => new Set(pairs.map(pair=> JSON.stringify(pair.map(v=>v.normalize("NFKC").trim().toLowerCase()))));
function diff(before:Set<string>, after:Set<string>) {
  return new Set([...Array.from(before).filter(k=>!after.has(k)).map(k=>"-"+k),
    ...Array.from(after).filter(k=>!before.has(k)).map(k=>"+"+k)]);
}
export function percentile(times:number[], fraction:number) {
  return [...times].sort((a,b)=>a-b)[Math.ceil(times.length*fraction)-1] ?? null;
}
export function summarize(input:Example[], rows:Row[], methods:Row["method"][]=["A","B","C"]) {
  return methods.map(method=>{
    const group = rows.filter(r=>r.method===method);
    if (!input.length || group.length!==input.length || new Set(group.map(r=>r.id)).size!==input.length) throw new Error("incomplete");
    let exact=0, tp=0, writes=0, expected=0, falseWrites=0, idle=0, updateOk=0, updates=0;
    let manualOverwrites=0, manual=0, wrongPerson=0, other=0;
    for (const ex of input) {
      const row = group.find(r=>r.id===ex.id)!;
      const before=keys(ex.before), after=keys(row.actual), gold=keys(ex.expected);
      const wanted=diff(before,gold), actual=diff(before,after);
      const ok=!row.failed && diff(after,gold).size===0;
      exact+=Number(ok);
      if (ex.manual) {
        manual++;
        manualOverwrites+=Number([...before].some(k=>!after.has(k)));
      }
      if (ex.id.startsWith("o")) { other++; wrongPerson+=Number(actual.size>0); }
      if (ex.before.length && wanted.size) { updates++; updateOk+=Number(ok); }
      if (!wanted.size) { idle++; falseWrites+=Number(actual.size>0); }
      tp+=[...actual].filter(k=>wanted.has(k)).length;
      writes+=actual.size;
      expected+=wanted.size;
    }
    return {method, exact:exact+"/"+input.length, precision:tp+"/"+writes, recall:tp+"/"+expected,
      falseWrites:falseWrites+"/"+idle, wrongPerson:wrongPerson+"/"+other, updateOk:updateOk+"/"+updates,
      manualOverwrites:manualOverwrites+"/"+manual, failures:group.filter(r=>r.failed).length,
      calls:group.reduce((n,r)=>n+r.calls,0), p50:percentile(group.map(r=>r.ms),.5), p95:percentile(group.map(r=>r.ms),.95)};
  });
}
