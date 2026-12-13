import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { Memory } from "@mastra/memory";
import type { ChatCompleter } from "../../src/core/llm.js";
import { openProfileStore } from "../src/profile/storage.ts";
import { stateSchema, type State } from "../src/profile/state.ts";
import { fieldNames, type Field, type Profile } from "../src/profile/schema.ts";
import { evaluateD } from "./archive-d.ts";
import type { Line } from "./archive.ts";

function key(owner:string) {
  if (!owner.trim()) throw new Error("缺少成員識別");
  const resourceId="timeline:"+createHash("sha256").update(owner).digest("hex");
  return {resourceId,threadId:resourceId};
}

function expire(state:State, at:number) {
  const removed=new Map(state.removed);
  for (const field of fieldNames) {
    const items=state.profile[field];
    if (!items) continue;
    const keep=items.filter(e=>e.expiresAt===null || e.expiresAt>at);
    for (const e of items) if (!keep.includes(e)) {
      removed.set(field,Math.max(removed.get(field)??0,e.updatedAt));
    }
    if (keep.length) state.profile[field]=keep;
    else delete state.profile[field];
  }
  state.removed=[...removed];
  return state;
}

// 僅供依序重播的評測。強制使用程序內 SQLite，不接收正式資料庫路徑或連線。
export async function timeline(client:ChatCompleter,ttlDays=0) {
  const db=new DatabaseSync(":memory:");
  const storage=await openProfileStore("",db);
  const memory=new Memory({storage,options:{semanticRecall:false,workingMemory:{
    enabled:true,scope:"resource",agentManaged:false,schema:stateSchema,
  }}});
  async function read(owner:string,at:number) {
    const raw=await memory.getWorkingMemory(key(owner));
    return expire(stateSchema.parse(raw?JSON.parse(raw):{profile:{},removed:[],pending:[]}),at);
  }
  async function save(owner:string,state:State) {
    await memory.updateWorkingMemory({...key(owner),workingMemory:JSON.stringify(stateSchema.parse(state))});
  }
  async function replay(lines:Line[], identities:WeakMap<Line,string>) {
    const owners=new Map<string,string>();
    for (const line of lines) {
      const id=identities.get(line);
      if (!id || (owners.has(line.speaker) && owners.get(line.speaker)!==id)) throw new Error("無法核對作者");
      owners.set(line.speaker,id);
    }
    if (!lines.length || new Set(owners.values()).size!==owners.size) throw new Error("不一致的對話代號");
    const initial=new Map<string,Profile>();
    const previous=new Map<string,Map<Field,number>>();
    for (const [speaker,id] of owners) {
      const state=await read(id,lines[0]!.at);
      initial.set(speaker,state.profile);
      previous.set(speaker,new Map(state.removed));
    }
    const result=await evaluateD(lines,client,ttlDays,initial,previous);
    const at=lines.at(-1)!.at;
    db.exec("BEGIN");
    try {
      for (const [speaker,id] of owners) {
        const next=stateSchema.parse({pending:[],profile:result.profiles.get(speaker),removed:[...result.changes.get(speaker)!]});
        await save(id,expire(next,at));
      }
      db.exec("COMMIT");
    } catch(error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return result.decisions;
  }
  return {read,replay,close:()=>db.close()};
}
