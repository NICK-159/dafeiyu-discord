import { DatabaseSync } from "node:sqlite";
import { strict as assert } from "node:assert";
import { LibSQLStore } from "@mastra/libsql";
import { Mastra } from "@mastra/core";
import { RequestContext } from "@mastra/core/request-context";
import { observability } from "@mastra/server/handlers";
import { z } from "zod";
import { memoryJudge as client, config, mainClient } from "./env.js";
import { openProfiles } from "../bot-memory.ts";
import { createBotRuntime } from "../bot-runtime.mjs";
import { studioStorage } from "../trace-storage.mjs";
import { ChatEngine } from "../../src/core/chat.js";
import { buildTextReplyContext } from "../../src/discord/reply-context.js";
import { voicePreferences, type Member } from "../../src/memory/working.js";

// 僅合成成員與獨立記憶體資料庫。實際呼叫現有 Strata，從 Studio 的路由讀回模型輸入。
async function run() {
  const db = (id: string) => new LibSQLStore({ id, url: ":memory:" });
  const traces = db("eval-traces");
  const chat = db("eval-chat");
  const studio = new Mastra({ storage: await studioStorage(chat, traces), logger: false });
  const runtime = await createBotRuntime(".", traces, true);
  const engine = new ChatEngine({
    turns: runtime, completer: mainClient, persona: "目前在測試，僅回答「收到」。不要重述記憶。",
    contextTokens: config.llm.contextTokens, maxOutputTokens: config.llm.maxOutputTokens,
    historyMaxMessages: 8, queueMaxPending: 4,
  });
  const channelId = "100000000000000001";
  const channels = new Set([channelId]);
  const a = { guildId:"100000000000000002", userId:"100000000000000003" };
  const b = { ...a, userId:"100000000000000004" };
  const c = { ...a, guildId:"100000000000000005" };
  let time = Date.now();
  const profileDb = new DatabaseSync(":memory:");
  const profiles = await openProfiles(".", { database:profileDb,
    client, auto:true, channels, ttlDays:0, isIdle:()=>engine.isIdle(),
    changed: m=>engine.invalidateTranscripts({memoryKey:"guild:"+m.guildId+":"+m.userId}),
  }, ()=>++time);
  let checked = 0;
  const check = (value: unknown, name: string) => { assert.ok(value, name); checked++; };
  async function say(text: string, answer = "") {
    const session = profiles.observe(a, channelId);
    await profiles.learn({...a,channelId,session,at:++time,id:String(time)+"00000",text,answer});
  }
  const views = new Map<string, { expected:string[]; excluded:string[] }>();
  async function ask(member:Member, expected:string[], excluded:string[], voice=false) {
    const question = "測試第"+(views.size+1)+"題，只回覆收到。";
    const fields = voice
      ? await voicePreferences(profiles, channels, member.guildId, channelId, new Set([member.userId]))
      : (await buildTextReplyContext({workingMemory:profiles},{
        guildId:member.guildId,channelId,authorId:member.userId,speaker:"同名",baseText:question,isMemoryChannel:true,
      })).replyOptions;
    await engine.reply(voice?"voice:"+channelId:channelId,question,"同名",{
      ...fields, ...(voice?{stream:{signal:AbortSignal.timeout(30000),preview(){}}}:{}),
    });
    views.set(question,{expected,excluded});
  }
  try {
    await say("我最近換顯卡了","換哪張？");
    await say("RTX 4070");
    check((await profiles.view(a)).facts.some(f=>f.key==="GPU" && f.value==="RTX 4070"),"多輪自述");
    await ask(a,["RTX 4070"],[]);
    await say("我把顯卡從 RTX 4070 換成 RTX 5090 了");
    check((await profiles.view(a)).facts.some(f=>f.value==="RTX 5090"),"更新");
    await ask(a,["RTX 5090"],["RTX 4070"]);
    await ask(b,[],["RTX 4070","RTX 5090"]);
    await ask(c,[],["RTX 4070","RTX 5090"]);
    check(await profiles.manage(a,"undo")==="restored","還原");
    check((await profiles.view(a)).facts.some(f=>f.value==="RTX 4070"),"還原後讀回");
    check(await profiles.manage(a,"forget","GPU")==="forgotten","忘記");
    check(await profiles.manage(a,"undo")==="unavailable","刪除不可還原");
    await ask(a,[],["RTX 4070","RTX 5090"]);
    await profiles.manage(a,"remember","語音偏好","講話放慢一些");
    await profiles.manage(a,"remember","興趣","水彩寫生");
    await ask(a,["講話放慢一些"],["水彩寫生"],true);
    await ask(b,[],["講話放慢一些","水彩寫生"],true);
    await profiles.manage(a,"clear");
    check((await profiles.view(a)).facts.length===0,"清除");
    const context = { mastra:studio, requestContext:new RequestContext(), abortSignal:AbortSignal.timeout(15000) };
    const rows = z.object({spans:z.array(z.object({
      traceId:z.string(), spanType:z.string(), endedAt:z.unknown(), input:z.unknown(), output:z.unknown(),
    }))});
    const getList = async () => rows.parse(await observability.LIST_TRACES_ROUTE.handler(context)).spans;
    // Studio 會先寫入執行中的追蹤，輸出在背景分批匯出。等所有步驟結束後才檢查內容。
    const completed = async () => {
      for (let i = 0; i < 60; i++) {
        const roots = await getList();
        if (roots.length === views.size && roots.every(s => s.endedAt)) {
          const details = await Promise.all(roots.map(async ({ traceId }) =>
            rows.parse(await observability.GET_TRACE_ROUTE.handler({ ...context, traceId })).spans
          ));
          if (details.every(spans => spans.length && spans.every(s => s.endedAt))) return details;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.fail("Studio 追蹤未在時限內完成");
    };
    const tracesByTurn = await completed();
    check(tracesByTurn.length === views.size, "追蹤筆數");
    for (const spans of tracesByTurn) {
      // 處理器只輸出耗時，不應寫入原文。問答與推論層仍須逐層核對。
      const required = ["workflow_run","workflow_step","agent_run","model_generation","model_step","model_inference"];
      check(required.every(type => spans.some(s => s.spanType === type)) &&
        spans.every(s => s.spanType === "processor_run" ? s.input == null && s.output == null :
          s.input != null && s.output != null), "追蹤輸入與輸出");
      const workflow=spans.find(s=>s.spanType==="workflow_run")!;
      const question=z.object({question:z.string()}).parse(workflow.input).question;
      const task=[...views.entries()].find(([q])=>question.includes(q));
      assert.ok(task,"追蹤對應題目");
      views.delete(task[0]);
      const prompt=JSON.stringify(spans.find(s=>s.spanType==="model_inference")?.input);
      check(Boolean(prompt) && task[1].expected.every(x=>prompt.includes(x)) &&
        task[1].excluded.every(x=>!prompt.includes(x)), "模型脈絡 "+task[0]);
    }
    check(views.size===0,"每題均有對應的追蹤");
    console.log({checks:checked,traces:tracesByTurn.length});
  } finally {
    await profiles.close();
    profileDb.close();
    await runtime.close();
    await studio.shutdown();
    await chat.close();
  }
}
run().catch(error=>{
  console.error("評測失敗", error instanceof assert.AssertionError ? error.message : "執行錯誤");
  process.exitCode=1;
});
