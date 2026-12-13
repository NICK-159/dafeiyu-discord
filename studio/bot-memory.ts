import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { openProfileStore } from "./src/profile/storage.ts";
import type { Member, WorkingMemory, WorkingOptions } from "../src/memory/working.js";
import { evidenceNames, fieldNames, isField, valueSchema } from "./src/profile/schema.ts";
import { SummaryError, summaryText } from "./src/profile/summary.ts";
import { WorkingProfiles } from "./src/profile/working.ts";

import { owner, valid, replayArchive, processedMessages, replayProgressLog, styleProgressLog } from "./src/profile/replay.ts";
import { relationCue } from "./src/profile/relation-extract.ts";
import { Relations,pairKey,groupKey } from "./src/profile/relations.ts";
import { confirmation } from "./src/profile/confirmation.ts";
import { declaredInteraction } from "./src/profile/interaction.ts";
export { owner, openProfileStore };

export async function openProfiles(
  root: string, options: WorkingOptions, now = Date.now, summaryDelayMs = 15_000, styleDelayMs = 600_000,
): Promise<WorkingMemory> {
  const archive = options.auto && options.replayEnabled ? options.database : undefined;
  const mark = archive && processedMessages(archive);
  const db = await openProfileStore(root, options.database);
  const profiles = new WorkingProfiles(db, options.client, now, "discord", options.ttlDays);
  const relations=new Relations(options.database,true,m=>options.changed(m));
  let closing = false;
  let replayJob: Promise<void> | undefined;
  let queued = 0;
  let background: AbortController | undefined;
  let tail = Promise.resolve();
  const speakers = new Map<string, { key: string; session: string }>();

  // 依資源合併佇列。只有證據改變才送摘要，排在即時回覆、即時記憶及歷史整理之後。
  const pendingSummaries=new Map<string,Member|undefined>();
  let timer:ReturnType<typeof setTimeout>|undefined;
  let summaryJob:Promise<void>|undefined;
  let controller:AbortController|undefined;
  function schedule() {
    if (closing || timer || summaryJob || !pendingSummaries.size) return;
    timer=setTimeout(()=>{
      timer=undefined;
      summaryJob=drain().finally(()=>{summaryJob=undefined;schedule();});
    },summaryDelayMs);
    timer.unref();
  }
  function enqueue(key:string,member?:Member) {
    if (!options.auto || closing) return;
    pendingSummaries.set(key,member?{guildId:member.guildId,userId:member.userId}:undefined);
    schedule();
  }
  function changed(member:Member) {
    options.changed(member);
    enqueue(profiles.resource(owner(member)),member);
  }
  const busy=()=>closing || queued>0 || !!replayJob || !options.isIdle();
  async function drain() {
    for (const key of [...pendingSummaries.keys()]) {
      if (busy()) return;
      const member=pendingSummaries.get(key);
      pendingSummaries.delete(key);
      const run=controller=new AbortController();
      const poll=setInterval(()=>{if (busy()) run.abort();},40);
      try {
        const client=options.replayClient?.(run.signal)??options.client;
        const saved=await profiles.refreshSummary(key,{
          async complete(messages) {
            run.signal.throwIfAborted();
            const reply=await client.complete(messages);
            run.signal.throwIfAborted();
            return reply;
          },
        },run.signal);
        const current=member??pendingSummaries.get(key);
        if (saved && current) options.changed(current);
      } catch (error) {
        if (run.signal.aborted) {
          if (!pendingSummaries.has(key)) enqueue(key,member);
          return;
        }
        const reason=error instanceof SummaryError?error.message:"讀取或儲存失敗";
        console.warn("[memory] 個人摘要"+reason+"，保留來源摘錄");
      } finally {
        clearInterval(poll);
        controller=undefined;
      }
    }
  }
  if (options.auto) {
    for (const row of options.database.prepare(
      "SELECT id FROM mastra_resources WHERE id GLOB 'discord:*' AND workingMemory<>'' AND json_extract(workingMemory,'$.summary.mode')='摘錄'"
    ).all()) enqueue(String(row.id));
  }

  // 只處理已核准且同步完成的頻道，合併期間內同一成員的多次發言。
  const dirty=new Set<string>();
  let synced:{guilds:ReadonlyMap<string,string>;botId:string}|undefined;
  let styleTimer:ReturnType<typeof setTimeout>|undefined;
  function scheduleStyles() {
    if (!archive || closing || styleTimer || !synced || !dirty.size) return;
    styleTimer=setTimeout(()=>{
      styleTimer=undefined;
      if (busy() || summaryJob || !synced) {scheduleStyles();return;}
      const targets=new Set(dirty);
      dirty.clear();
      const {guilds,botId}=synced;
      const active=new Map([...guilds].filter(([id])=>[...targets].some(t=>t.startsWith(id+":"))));
      replayJob=runHistory(active,botId,now()+1,targets)
        .catch(()=>console.warn("[memory] 說話習慣整理中斷，下次補算"))
        .finally(()=>{replayJob=undefined;scheduleStyles();});
    },styleDelayMs);
    styleTimer.unref();
  }

  async function runHistory(guilds: ReadonlyMap<string, string>, botId: string, before: number,
      onlyStyles?:ReadonlySet<string>) {
    if (!archive || closing) return;
    const channels = new Set([...guilds.keys()].filter(id => options.channels.has(id)));
    if (!channels.size) return;
    let failed = 0;
    let consecutiveFailures = 0;
    if (!onlyStyles) console.log(`[memory] 開始背景整理 ${channels.size} 個頻道的歷史對話`);
    const result = await replayArchive(archive, channels, botId, {
      profiles, guilds, before, onlyStyles, invalidate:changed, stopped: () => closing,
      styleProgress:styleProgressLog,
      async run(task) {
        while (!closing) {
          // 不占用 ChatEngine 的對話佇列。有新語音、文字對話或即時記憶工作時中止並重試同一批。
          if (queued || !options.isIdle()) { await wait(100); continue; }
          const controller = new AbortController();
          background = controller;
          const poll = setInterval(() => {
            if (closing || queued || !options.isIdle()) controller.abort();
          }, 40);
          try {
            const client = options.replayClient?.(controller.signal) ?? options.client;
            await task({
              async complete(messages) {
                controller.signal.throwIfAborted();
                const reply = await client.complete(messages);
                controller.signal.throwIfAborted();
                return reply;
              },
            });
            consecutiveFailures = 0;
            return "done";
          } catch {
            if (controller.signal.aborted) continue;
            failed++;
            if (++consecutiveFailures >= 5) throw new Error("多次擷取失敗");
            return "failed";
          } finally {
            clearInterval(poll);
            background = undefined;
          }
        }
        return "interrupted";
      },
    }, onlyStyles?undefined:replayProgressLog());
    if (onlyStyles) {
      if (failed) console.warn(`[memory] 說話習慣與梗｜待重試 ${failed} 批`);
      return;
    }
    if (!closing) console.log(`[memory] ${failed ? "本輪整理結束" : "歷史整理完成"}｜新處理 ${result.processed} 則｜略過 ${result.stale} 則｜逐則更新 ${result.saved} 次｜待重試 ${failed} 批`);
  }

  return {
    replay(guilds, botId, before) {
      controller?.abort();
      synced={guilds:new Map(guilds),botId};
      scheduleStyles();
      replayJob ??= runHistory(guilds, botId, before).finally(() => { replayJob = undefined; });
      return replayJob;
    },
    relations(member,channelId) {
      owner(member);
      return relations.facts(member,options.channels,channelId);
    },
    hasField: key => key===pairKey || key===groupKey || key==="個人摘要" || key==="回答長度" || isField(key),
    async view(member,channelId) {
      const account=owner(member);
      const { profile, pending, summary } = await profiles.read(account);
      if (summary?.mode==="摘錄") enqueue(profiles.resource(account),member);
      return {
        ...(summary?{summary:summaryText(summary)}:{}),
        facts: fieldNames.flatMap(key => (profile[key] ?? []).filter(e=>!e.observation ||
          (options.channels.has(e.observation.channel) && (!channelId || e.observation.channel===channelId))).map(entry => ({
          key, value: entry.value, ...(entry.source!=="manual" && evidenceNames.includes(key)?{evidence:true}:{}), source: entry.source === "manual" ? "manual" as const : "channel" as const,
        }))),
        pending: pending.map(p => ({ key: p.field, value: p.value })),
      };
    },
    async manage(member, op, key = "", value = "") {
      const account = owner(member);
      if ((key===pairKey || key===groupKey) && op==="forget") {
        const deleted=relations.forget(member,now(),key);
        if (deleted) options.changed(member);
        return deleted?"forgotten":"missing";
      }
      if (op==="undo" && relations.undo(member,(await profiles.read(account)).history.at(-1)?.at??-1,now())) {
        options.changed(member);
        return "restored";
      }
      if (key==="回答長度") key="聊天風格";
      if (key==="個人摘要" && op==="forget") {
        const result=await profiles.turn(account,{id:randomUUID(),text:"",at:now(),forgetSummary:true});
        changed(member);
        return result.status;
      }
      if (op !== "clear" && op !== "undo" && !isField(key)) return "invalid";
      if (op === "remember" && !valueSchema.safeParse(value).success) return "invalid";
      const text = op === "clear" ? "" : op === "undo" ? "還原上一筆" :
        op === "dismiss" ? "略過 " + key : op === "forget" ? "忘記 " + key : "記住 " + key + "=" + value;
      const result = await profiles.turn(account, { id: randomUUID(), text, at: now(), clear: op === "clear" });
      if (op==="clear") relations.forget(member,now());
      if (["saved","forgotten","restored"].includes(result.status)) changed(member);
      return result.status;
    },
    observe(member, channelId) {
      if (!options.auto || !options.channels.has(channelId) || !valid(channelId)) return;
      const key = owner(member);
      if (archive && !closing && (!synced || synced.guilds.get(channelId)===member.guildId)) {
        dirty.add(channelId+":"+member.userId);
        scheduleStyles();
      }
      const current = speakers.get(channelId);
      if (current?.key === key) return current.session;
      const session = randomUUID();
      speakers.set(channelId, { key, session });
      return session;
    },
    async learn(event) {
      if (closing || !options.auto || !options.channels.has(event.channelId) || !valid(event.channelId) ||
          !valid(event.id) || !Number.isSafeInteger(event.at) || !event.text || event.text.length > 400 || queued >= 32) return;
      if (event.relationOnly && !relationCue(event.text)) return;
      if (event.confirmationOnly && !confirmation(event.question, event.text, event.at)) return;
      const key = owner(event);
      // 回覆送出前可能已有人插話又換回原作者。只沿用收訊當下的對話段落。
      const channel = event.session ?? randomUUID();
      queued++;
      background?.abort();
      controller?.abort();
      const job = tail.then(async () => {
        for (let attempt = 0; !closing && !options.isIdle() && attempt < 50; attempt++) await wait(100);
        if (closing || !options.isIdle()) return;
        const relation=relations.prepare(event);
        if (event.relationOnly && !relation) return;
        const result = await profiles.turn(key, { relation,id: event.id, text: event.text, at: event.at, channel,
          auto: true, question: event.question });
        mark?.(event.channelId, event.id, !!declaredInteraction(event.text,event.at),!!relation);
        if (result.status === "saved") changed(event);
        if (event.answer && !closing && result.status !== "stale") await profiles.turn(key, {
          id: event.id, text: event.answer, at: event.at, role: "assistant", channel,
        });
      });
      tail = job.catch(() => { console.warn("[memory] 略過未完成的個人記憶整理"); }).finally(() => { queued--; });
      await tail;
    },
    async close() {
      closing = true;
      background?.abort();
      controller?.abort();
      clearTimeout(styleTimer);
      clearTimeout(timer);
      await Promise.allSettled([tail, replayJob,summaryJob]);
      await db.close();
    },
  };
}
