import { z } from "zod";
import type { Line } from "./archive.ts";
import { supported } from "../src/profile/extract.ts";
import { valueSchema } from "../src/profile/schema.ts";
import { day, type Fact } from "./archive-methods.ts";

const label=z.strictObject({
  line:z.number().int().nonnegative(),field:z.enum(supported),value:valueSchema,
  aliases:z.array(valueSchema), days:z.number().int().nonnegative(),
});
export const packet=z.strictObject({
  before:z.number().int().positive(),
  rows:z.array(z.strictObject({
    digest:z.string().regex(/^[a-f0-9]{64}$/),group:z.enum(["focus","control"]),gold:z.array(label),
  })).min(1),
});
const norm=(s:string)=>s.normalize("NFKC").toLowerCase().replace(/\s+/gu,"");
export function reference(lines:Line[], labels:z.infer<typeof label>[], before:number) {
  return labels.map(l=>{
    const source=lines[l.line];
    if (!source || !source.text.includes(l.value)) throw new Error("標註與證據不符");
    return {speaker:source.speaker,field:l.field,values:[l.value,...l.aliases].map(norm),
      expired:l.days>0 && source.at+l.days*day<=before};
  });
}

type Gold=ReturnType<typeof reference>;
function matches(p:Fact, g:Gold[number]) {
  return g.field===p.field && g.values.includes(norm(p.value));
}

// 每筆答案至多命中一次。只有能對應其他成員標註的值才算已證實的歸屬錯誤。
export function score(predictions:Fact[], gold:Gold) {
  const left=gold.slice();
  let wrongOwner=0;
  for (const p of predictions) {
    const i=left.findIndex(g=>g.speaker===p.speaker && matches(p,g));
    if (i>=0) left.splice(i,1);
    else if (gold.some(g=>matches(p,g)) && !gold.some(g=>g.speaker===p.speaker && matches(p,g))) wrongOwner++;
  }
  const tp=gold.length-left.length;
  return {tp,fp:predictions.length-tp,fn:left.length,wrongOwner,empty:Number(!gold.length),
    correctEmpty:Number(!gold.length && !predictions.length)};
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
