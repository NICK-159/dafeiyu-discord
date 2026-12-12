import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { LibSQLStore } from "@mastra/libsql";
import type { Member, WorkingMemory, WorkingOptions } from "../src/memory/working.js";
import { fieldNames, isField, valueSchema } from "./src/profile/schema.ts";
import { WorkingProfiles } from "./src/profile/working.ts";

function valid(id: string) { return /^\d{17,20}$/.test(id); }
export function owner(member: Member) {
  if (!valid(member.guildId) || !valid(member.userId)) throw new Error("缺少 Discord 成員身分");
  return member.guildId + ":" + member.userId;
}

export async function openProfileStore(root: string, store?: LibSQLStore) {
  const directory = resolve(root, "data/studio");
  if (!store) mkdirSync(directory, { recursive: true });
  const db = store ?? new LibSQLStore({
    id: "discord-profiles", url: pathToFileURL(resolve(directory, "discord-profiles.db")).href,
  });
  try { await db.init(); } catch (error) { await db.close(); throw error; }
  return db;
}

export async function openProfiles(
  root: string, options: WorkingOptions, store?: LibSQLStore, now = Date.now,
): Promise<WorkingMemory> {
  const db = await openProfileStore(root, store);
  const profiles = new WorkingProfiles(db, options.client, now, "discord", options.ttlDays);
  let closing = false;
  let queued = 0;
  let tail = Promise.resolve();
  const speakers = new Map<string, { key: string; session: string }>();

  return {
    hasField: isField,
    async view(member) {
      const { profile, pending } = await profiles.read(owner(member));
      return {
        facts: fieldNames.flatMap(key => (profile[key] ?? []).map(entry => ({
          key, value: entry.value, source: entry.source === "manual" ? "manual" as const : "channel" as const,
        }))),
        pending: pending.map(p => ({ key: p.field, value: p.value })),
      };
    },
    async manage(member, op, key = "", value = "") {
      const account = owner(member);
      if (op !== "clear" && op !== "undo" && !isField(key)) return "invalid";
      if (op === "remember" && !valueSchema.safeParse(value).success) return "invalid";
      const text = op === "clear" ? "" : op === "undo" ? "還原上一筆" :
        op === "dismiss" ? "略過 " + key : op === "forget" ? "忘記 " + key : "記住 " + key + "=" + value;
      const result = await profiles.turn(account, { id: randomUUID(), text, at: now(), clear: op === "clear" });
      if (["saved","forgotten","restored"].includes(result.status)) options.changed(member);
      return result.status;
    },
    observe(member, channelId) {
      if (!options.auto || !options.channels.has(channelId) || !valid(channelId)) return;
      const key = owner(member);
      const current = speakers.get(channelId);
      if (current?.key === key) return current.session;
      const session = randomUUID();
      speakers.set(channelId, { key, session });
      return session;
    },
    async learn(event) {
      if (closing || !options.auto || !options.channels.has(event.channelId) || !valid(event.channelId) ||
          !valid(event.id) || !Number.isSafeInteger(event.at) || !event.text || event.text.length > 400 || queued >= 32) return;
      const key = owner(event);
      // 回覆送出前可能已有人插話又換回原作者。只沿用收訊當下的對話段落。
      const channel = event.session ?? randomUUID();
      queued++;
      const job = tail.then(async () => {
        for (let attempt = 0; !closing && !options.isIdle() && attempt < 50; attempt++) await wait(100);
        if (closing || !options.isIdle()) return;
        const result = await profiles.turn(key, { id: event.id, text: event.text, at: event.at, channel, auto: true });
        if (result.status === "saved") options.changed(event);
        if (event.answer && !closing && result.status !== "stale") await profiles.turn(key, {
          id: event.id, text: event.answer, at: event.at, role: "assistant", channel,
        });
      });
      tail = job.catch(() => { console.warn("[memory] 略過未完成的個人記憶整理"); }).finally(() => { queued--; });
      await tail;
    },
    async close() {
      closing = true;
      await tail;
      await db.close();
    },
  };
}
