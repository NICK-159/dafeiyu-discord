import { z } from "zod";
import { fieldNames, profileSchema, type Profile, type Field } from "../src/profile/schema.js";
import type { Changes } from "./extract.js";
import type { Decision } from "./decide.js";

export const journalEntry=z.strictObject({
  at:z.number().int().nonnegative(),
  reason:z.enum(["自動","手動","還原"]),
  actions:z.array(z.enum(["ADD","UPDATE","MOVE","REMOVE"])).max(6),
  before:profileSchema,after:profileSchema,
});
export type Entry=z.infer<typeof journalEntry>;
const keys=(entry:Entry)=>fieldNames.filter(f=>entry.before[f] || entry.after[f]);
export const changed=(a:Profile,b:Profile)=>fieldNames.filter(f=>JSON.stringify(a[f])!==JSON.stringify(b[f]));

export function record(history:Entry[],prior:Profile,current:Profile,at:number,reason:Entry["reason"],decisions:Decision[]) {
  const before:Profile={},after:Profile={};
  const touched=changed(prior,current);
  if (!touched.length) return;
  for (const f of touched) {
    if (prior[f]) before[f]=prior[f];
    if (current[f]) after[f]=current[f];
  }
  const actions=decisions.flatMap(d=>d.op==="KEEP" || d.op==="PENDING" || d.op==="IGNORE"?[]:[d.op]);
  history.push({before,after,at,reason,actions});
  if (history.length>30) history.splice(0,history.length-30);
}

// 清除整筆相關變更，避免跨欄移動、還原或舊值快照讓資料再次出現。
export function purge(history:Entry[],field:Field,value:string) {
  const norm=(s:string)=>s.normalize("NFKC").trim().toLowerCase();
  const group=field==="目前遊玩" || field==="曾經遊玩"?["目前遊玩","曾經遊玩"]:
    field==="喜愛遊戲" || field==="不喜歡的遊戲"?["喜愛遊戲","不喜歡的遊戲"]:[field];
  return history.filter(entry=>!keys(entry).some(f=>group.includes(f) &&
    (!value || [...entry.before[f]??[],...entry.after[f]??[]].some(e=>norm(e.value)===norm(value)))));
}

export function restore(history:Entry[],profile:Profile,changes:Changes,id:string,at:number) {
  const last=history.at(-1);
  if (!last || last.reason!=="自動" || last.at>=at) return "unavailable";
  for (const f of keys(last)) {
    if (JSON.stringify(profile[f])!==JSON.stringify(last.after[f]) || (changes.get(f)??0)>last.at) return "unavailable";
    if (last.before[f]?.some(e=>e.expiresAt!==null && e.expiresAt<=at)) return "unavailable";
  }
  for (const f of keys(last)) {
    const previous=last.before[f];
    if (previous) profile[f]=previous.map(e=>e.source==="manual"?e:{...e,messageId:id,updatedAt:at});
    else delete profile[f];
    changes.set(f,at);
  }
  return "restored";
}
