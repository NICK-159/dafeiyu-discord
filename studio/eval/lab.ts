import { createHash } from "node:crypto";
import { Memory } from "@mastra/memory";
import type { LibSQLStore } from "@mastra/libsql";
import { z } from "zod";
import type { ChatCompleter } from "../../src/core/llm.js";
import { apply, isField, fieldNames, parseAction, profileSchema, valueSchema, type Profile } from "../src/profile/schema.js";
import { explicitForget } from "./extract.js";
import { decide, type Decision } from "./decide.js";
import { Dialogue } from "./dialogue.js";
import { journalEntry, record, purge, restore, changed } from "./journal.js";
import type { Review } from "./update.js";

const field = z.enum(fieldNames);
const clock = z.number().int().nonnegative();
const stateSchema = z.strictObject({
  profile:profileSchema,
  history:z.array(journalEntry).max(30).default([]),
  removed:z.array(z.tuple([field,clock])).max(fieldNames.length),
  pending:z.array(z.strictObject({
    field, value:valueSchema, reason:z.enum(["unclear","conflict"]), at:clock,
  })).max(12),
});
type State=z.infer<typeof stateSchema>;
type Turn={id:string; text:string; at:number; replay?:boolean; role?:"self"|"assistant"|"other"};

// 此工作記憶與 Studio 聊天分開。每次以一筆資源同時提交檔案、刪除時間及待確認項目。
export class ProfileLab {
  private readonly memory:Memory;
  private readonly dialogue=new Dialogue();
  private readonly locks=new Map<string,Promise<unknown>>();
  constructor(storage:LibSQLStore, private readonly client:ChatCompleter, private readonly now:()=>number=Date.now) {
    this.memory=new Memory({storage,options:{semanticRecall:false,
      workingMemory:{enabled:true,scope:"resource",agentManaged:false,schema:stateSchema}}});
  }

  // owner 來自測試程式，不能從發言或模型輸出取得。
  async turn(owner:string, turn:Turn) {
    if (!owner || !turn.id || turn.id.length>200 || !clock.safeParse(turn.at).success) throw new Error("無效測試事件");
    const resourceId="profile-lab:"+createHash("sha256").update(owner).digest("hex");
    const key={resourceId,threadId:resourceId};
    const task=async()=>{
      const raw=await this.memory.getWorkingMemory(key);
      const state:State=raw?stateSchema.parse(JSON.parse(raw)):{profile:{},removed:[],pending:[],history:[]};
      const changes=new Map(state.removed);
      const now=this.now();
      const {profile}=state;
      for (const name of fieldNames) {
        const list=profile[name];
        if (!list) continue;
        const active=list.filter(item=>item.expiresAt===null || item.expiresAt>now);
        if (active.length) profile[name]=active;
        else delete profile[name];
      }
      state.pending=state.pending.filter(p=>now-p.at<86400000);
      const action=parseAction(turn.text);
      const {id,text,at}=turn;
      const review:Review[]=[];
      const before=structuredClone(profile);
      let decisions:Decision[]=[];
      const role=turn.role??"self";
      let conversation=false;
      let reason:"自動"|"手動"|"還原"="自動";
      let status="ignored";
      const dismiss=/^略過\s+(.+)$/.exec(text)?.[1];
      if (role!=="self") {
        if (!turn.replay) this.dialogue.add(resourceId,role,text,at);
      } else if (text==="記憶歷史") status="show";
      else if (text==="還原上一筆") {
        if (!turn.replay) {
          reason="還原";
          status=restore(state.history,profile,changes,id,at);
          if (status==="restored") {
            this.dialogue.clear(resourceId);
            const touched=changed(before,profile);
            state.pending=state.pending.filter(p=>!touched.includes(p.field));
          }
        }
      } else if (dismiss) {
        if (!turn.replay && isField(dismiss)) {
          const keep=state.pending.filter(p=>p.field!==dismiss || p.at>at);
          status=keep.length<state.pending.length?"dismissed":"missing";
          state.pending=keep;
        }
      } else if (typeof action==="object" && (action.op==="manual" || action.op==="forget")) {
        // 歷史重播不能再次執行管理指令。
        if (!turn.replay) {
          reason="手動";
          if (action.op==="forget") {
            status=explicitForget(profile,changes,text,id,at);
            if (status==="forgotten" || status==="missing") {
              state.history=purge(state.history,action.field,action.value);
              this.dialogue.clear(resourceId);
            }
          }
          else if ((changes.get(action.field)??-1)>=at || profile[action.field]?.some(e=>e.updatedAt>at)) status="stale";
          else status=apply(profile,action,id,at);
          if (["saved","forgotten","missing"].includes(status))
            state.pending=state.pending.filter(p=>p.field!==action.field);
        }
      } else if (action==="show" || text==="待確認") status="show";
      else if (action!=="invalid") {
        conversation=true;
        decisions=await decide(this.client,text,profile,id,at,changes,review,
          turn.replay?[]:this.dialogue.read(resourceId,at));
        if (changed(before,profile).length) status="saved";
        // 只待確認新鮮且允許的候選。歷史重播及已刪除項目不能再次出現在清單中。
        if (!turn.replay && at>Math.max(-1,...changes.values())) {
          for (const r of review) {
            if (profile[r.field]?.some(e=>e.source==="manual" || e.updatedAt>at)) continue;
            state.pending=state.pending.filter(p=>p.field!==r.field || p.value!==r.value);
            state.pending.push({...r,at});
            if (status==="ignored") status="review";
          }
          state.pending=state.pending.slice(-12);
        }
      }
      state.pending=state.pending.filter(p=>!profile[p.field]?.some(e=>e.updatedAt>p.at));
      if (status==="saved" || status==="restored") record(state.history,before,profile,at,reason,decisions);
      state.removed=[...changes.entries()];
      const json=JSON.stringify(stateSchema.parse(state));
      if (json!==raw) await this.memory.updateWorkingMemory({...key,workingMemory:json});
      if (!turn.replay && conversation) this.dialogue.add(resourceId,"self",text,at);
      return {status,profile:profile as Profile,pending:state.pending,decisions,history:state.history};
    };
    const job=(this.locks.get(resourceId)??Promise.resolve()).then(task,task);
    this.locks.set(resourceId,job);
    try {return await job;} finally {if(this.locks.get(resourceId)===job)this.locks.delete(resourceId);}
  }
}
