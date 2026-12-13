import { z } from "zod";
import { currentSummary, summarySchema } from "./summary.ts";
import { evidenceNames, relationship, fieldNames, profileSchema, valueSchema } from "./schema.ts";
import { journalEntry } from "./journal.ts";

const field = z.enum(fieldNames);
export const clock = z.number().int().nonnegative();
const cursors = z.record(z.string().regex(/^\d{17,20}$/), z.string().regex(/^\d{17,20}$/));
export const retiredFields:ReadonlySet<string>=new Set(["RAM","CPU","GPU","作業系統"]);
// 僅移除退役的欄位，不能影響其他記憶、重播進度或其他欄位的忘記時間。
function stripRetired(input: unknown) {
  if (!input || typeof input!=="object" || !("profile" in input)) return input;
  const state=structuredClone(input);
  // 與舊檔共用一套驗證、刪除與還原規則。載入時暫時併回證據索引。
  if (state.profile && typeof state.profile==="object") {
    if ("summaryEvidence" in state) {
      const sources=profileSchema.parse(state.summaryEvidence);
      for (const key of Object.keys(sources)) {
        if (!evidenceNames.some(k=>k===key) || Object.hasOwn(state.profile,key)) throw Error("摘要依據不合法");
      }
      Object.assign(state.profile,sources);
      Reflect.deleteProperty(state,"summaryEvidence");
    }
    if ("relationship" in state) {
      if (Object.hasOwn(state.profile,relationship)) throw Error("關係資料重複");
      Object.assign(state.profile,{[relationship]:state.relationship});
      Reflect.deleteProperty(state,"relationship");
    }
  }
  const strip=(p:unknown)=>{
    if (!p || typeof p!=="object") return false;
    if ("回答長度" in p && Array.isArray(p.回答長度)) {
      const old="聊天風格" in p?p.聊天風格:[];
      if (!Array.isArray(old)) throw Error("舊聊天風格格式不合");
      Object.assign(p,{聊天風格:[...old,...p.回答長度]});
      Reflect.deleteProperty(p,"回答長度");
    }
    let changed=false;
    for (const key of retiredFields) {
      if (Object.hasOwn(p,key)) { Reflect.deleteProperty(p,key); changed=true; }
    }
    return changed;
  };
  strip(state.profile);
  if ("pending" in state && Array.isArray(state.pending)) state.pending=state.pending.filter(p=>!retiredFields.has(p?.field))
    .map(p=>p?.field==="回答長度"?{...p,field:"聊天風格"}:p);
  if ("removed" in state && Array.isArray(state.removed)) {
    const removed=new Map<string,number>();
    for (const row of state.removed) {
      if (!Array.isArray(row) || row.length!==2 || !clock.safeParse(row[1]).success) throw Error("刪除紀錄格式不合");
      const key=row[0]==="回答長度"?"聊天風格":row[0];
      if (!retiredFields.has(key)) removed.set(key,Math.max(removed.get(key)??0,row[1]));
    }
    state.removed=[...removed];
  }
  if ("history" in state && Array.isArray(state.history)) state.history=state.history.filter(h=>{
    const before=strip(h?.before);
    const after=strip(h?.after);
    return !(before || after) || Object.keys(h.before??{}).length || Object.keys(h.after??{}).length;
  });
  return state;
}
export const stateSchema = z.preprocess(stripRetired,z.strictObject({
  profile:profileSchema,
  summary:summarySchema.optional(),
  // 保留舊版手動重播的上限。新版逐則記錄，另存最後一筆以防寫入進度前中斷。
  replayed:cursors.optional(),
  lastReplay:cursors.optional(),
  styleChecks:z.record(z.string().regex(/^\d{17,20}$/),z.string().regex(/^[a-f0-9]{64}$/)).optional(),
  history:z.array(journalEntry).max(30).default([]),
  removed:z.array(z.tuple([field,clock])).max(fieldNames.length),
  pending:z.array(z.strictObject({
    field, value:valueSchema, reason:z.enum(["unclear","conflict"]), at:clock,
  })).max(12),
}));
export type State=z.infer<typeof stateSchema>;
// 分區儲存，九項固定欄位之外的值只保留為具來源的依據，關係獨立於自述摘要。
export function serializeState(input:State,now:number) {
  const state=stateSchema.parse(input);
  state.summary=currentSummary(state.profile,now,state.summary);
  const summaryEvidence:State["profile"]={};
  for (const key of evidenceNames) {
    if (!state.profile[key]) continue;
    summaryEvidence[key]=state.profile[key];
    delete state.profile[key];
  }
  const relation=state.profile[relationship];
  delete state.profile[relationship];
  const {summary,...base}=state;
  return JSON.stringify({...base,summary:summary && summarySchema.parse(summary),relationship:relation,
    summaryEvidence:Object.keys(summaryEvidence).length?summaryEvidence:undefined});
}

// 維護工具僅處理正式個人檔案。讀取前後都套用與線上相同的格式驗證。
export function resetProfile(raw: string) {
  const state = stateSchema.parse(JSON.parse(raw));
  let facts = 0;
  for (const key of fieldNames) {
    const entries = state.profile[key];
    if (!entries) continue;
    const kept = entries.filter(e => e.source === "manual");
    facts += entries.length - kept.length;
    if (kept.length) state.profile[key] = kept;
    else delete state.profile[key];
  }
  // 手動變更前的快照也可能含自動值。純手動紀錄不受影響。
  const history = state.history.filter(h => h.reason === "手動" &&
    [h.before,h.after].every(p => Object.values(p).every(list => list.every(e => e.source === "manual"))));
  const summary = {
    facts, pending:state.pending.length, history:state.history.length-history.length,
    progress:Object.keys(state.replayed ?? {}).length+Object.keys(state.styleChecks ?? {}).length,
  };
  state.history = history;
  state.pending = [];
  delete state.replayed;
  delete state.lastReplay;
  delete state.styleChecks;
  // 保留 removed，避免將曾被 /forget 或 /forget-all 清除的訊息重新匯入。
  return { summary, json: serializeState(state,Date.now()) };
}
