import { z } from "zod";
import { fieldNames, profileSchema, valueSchema } from "./schema.ts";
import { journalEntry } from "./journal.ts";

const field = z.enum(fieldNames);
export const clock = z.number().int().nonnegative();
const cursors = z.record(z.string().regex(/^\d{17,20}$/), z.string().regex(/^\d{17,20}$/));
export const stateSchema = z.strictObject({
  profile:profileSchema,
  // 保留舊版手動重播的上限。新版逐則記錄，另存最後一筆以防寫入進度前中斷。
  replayed:cursors.optional(),
  lastReplay:cursors.optional(),
  history:z.array(journalEntry).max(30).default([]),
  removed:z.array(z.tuple([field,clock])).max(fieldNames.length),
  pending:z.array(z.strictObject({
    field, value:valueSchema, reason:z.enum(["unclear","conflict"]), at:clock,
  })).max(12),
});
export type State=z.infer<typeof stateSchema>;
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
    progress:Object.keys(state.replayed ?? {}).length,
  };
  state.history = history;
  state.pending = [];
  delete state.replayed;
  delete state.lastReplay;
  // 保留 removed，避免將曾被 /forget 或 /forget-all 清除的訊息重新匯入。
  return { summary, json: JSON.stringify(stateSchema.parse(state)) };
}
