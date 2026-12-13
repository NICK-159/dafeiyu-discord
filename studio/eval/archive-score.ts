import { z } from "zod";
import type { Line } from "./archive.ts";
import { supported } from "../src/profile/extract.ts";
import { valueSchema } from "../src/profile/schema.ts";
import { day, type Fact } from "./archive-methods.ts";

const label=z.strictObject({
  line:z.number().int().nonnegative(),field:z.enum(supported),value:valueSchema,
  aliases:z.array(valueSchema), days:z.number().int().nonnegative(),
  tier:z.enum(["required","optional","forbidden"]).optional(),
});
export const packet=z.strictObject({
  before:z.number().int().positive(),
  rows:z.array(z.strictObject({
    digest:z.string().regex(/^[a-f0-9]{64}$/),group:z.enum(["focus","control"]),gold:z.array(label),
  })).min(1),
});
const norm=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
export function reference(lines:Line[], labels:z.infer<typeof label>[], before:number) {
  const seen=new Set<string>();
  return labels.map(l=>{
    const source=lines[l.line];
    if (!source || !source.text.includes(l.value)) throw new Error("標註與證據不符");
    const values=[...new Set([l.value,...l.aliases].map(norm))];
    for (const v of values) {
      const key=JSON.stringify([source.speaker,l.field,v]);
      if (seen.has(key)) throw new Error("同一人同一欄位的標註重複或有衝突");
      seen.add(key);
    }
    return {speaker:source.speaker,field:l.field,values,tier:l.tier??"required",
      expired:l.tier!=="forbidden" && l.days>0 && source.at+l.days*day<=before};
  });
}

type Gold=ReturnType<typeof reference>;
function matches(p:Fact, g:Gold[number]) {
  return g.field===p.field && g.values.includes(norm(p.value));
}

// 舊標註一律必記。可記項最多抵銷一次相符輸出，不增加命中或漏記。
// 不應記的項目及未標註的輸出均算誤記。明列禁止項目另外計數，不重複扣分。
export function score(predictions:Fact[], gold:Gold) {
  const allowed=gold.filter(g=>g.tier!=="forbidden");
  const required=allowed.filter(g=>g.tier!=="optional");
  const optional=allowed.filter(g=>g.tier==="optional");
  const forbidden=gold.filter(g=>g.tier==="forbidden");
  const left=required.slice(), spare=optional.slice();
  let wrongOwner=0,forbiddenWrites=0;
  for (const p of predictions) {
    const same=(g:Gold[number])=>g.speaker===p.speaker && matches(p,g);
    const i=left.findIndex(same);
    if (i>=0) { left.splice(i,1); continue; }
    const j=spare.findIndex(same);
    if (j>=0) { spare.splice(j,1); continue; }
    if (forbidden.some(same)) forbiddenWrites++;
    if (allowed.some(g=>matches(p,g)) && !allowed.some(same)) wrongOwner++;
  }
  const tp=required.length-left.length,optionalSaved=optional.length-spare.length;
  return {tp,fp:predictions.length-tp-optionalSaved,fn:left.length,wrongOwner,
    optionalSaved,optionalSkipped:spare.length,forbiddenWrites,
    empty:Number(!allowed.length),correctEmpty:Number(!allowed.length && !predictions.length)};
}

export type Counts=ReturnType<typeof score>;
export function emptyCounts():Counts {
  return {tp:0,fp:0,fn:0,wrongOwner:0,optionalSaved:0,optionalSkipped:0,forbiddenWrites:0,empty:0,correctEmpty:0};
}
export function addCounts(total:Counts, part:Counts) {
  for (const k of Object.keys(total) as (keyof Counts)[]) total[k]+=part[k];
}

export function measure(predictions:Fact[], gold:Gold, before:number) {
  const active=predictions.filter(p=>p.expiresAt===null || p.expiresAt>before);
  const stale=gold.filter(g=>g.expired);
  return {
    then:score(predictions,gold), now:score(active,gold.filter(g=>!g.expired)),
    expired:stale.length,
    misused:stale.filter(g=>active.some(p=>p.speaker===g.speaker && matches(p,g))).length,
  };
}

// 僅在同次評測的記憶體中比對成員、欄位和值。報表不含可反查原文的指紋。
export function compareStates(runs:Fact[][]) {
  const states=runs.map(run=>new Set(run.map(p=>
    JSON.stringify([p.speaker,p.field,p.value.normalize("NFKC").toLowerCase().trim()]))));
  const union=new Set(states.flatMap(s=>[...s]));
  const common=[...union].filter(item=>states.every(s=>s.has(item))).length;
  return {common,distinct:union.size,unstable:union.size-common};
}
