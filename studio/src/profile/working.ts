import { applyAssessments, type Assessment } from "./evidence.ts";
import { createHash } from "node:crypto";
import { Memory } from "@mastra/memory";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { ChatCompleter } from "../../../src/core/llm.js";
import { apply, isField, fieldNames, evidenceNames, parseAction, type Profile } from "./schema.ts";
import { planStyle, observedFields } from "./style.ts";
import { explicitForget } from "./extract.ts";
import { decide, type Decision } from "./decide.ts";
import { Dialogue } from "./dialogue.ts";
import { confirmation } from "./confirmation.ts";
import { declaredInteraction, rememberInteraction } from "./interaction.ts";
import type { BotQuestion } from "../../../src/memory/working.js";
import { record, purge, restore, changed } from "./journal.ts";
import type { Review } from "./update.ts";
import { material, summarize, currentSummary } from "./summary.ts";
import { clock, serializeState, stateSchema, type State } from "./state.ts";

type Turn={id:string; text:string; at:number; channel?:string; clear?:boolean; forgetSummary?:boolean; auto?:boolean; replay?:boolean; role?:"self"|"assistant"|"other"; question?:BotQuestion;
  assessed?:Assessment[]; relation?:(client:ChatCompleter)=>Promise<boolean>; interactionOnly?:boolean};

// 正式 Bot 與評測使用不同資料庫及資源前綴。每次以一筆資源同時提交檔案、刪除時間及待確認項目。
export class WorkingProfiles {
  private readonly memory:Memory;
  private readonly dialogue=new Dialogue();
  private readonly locks=new Map<string,Promise<unknown>>();
  readonly client: ChatCompleter;
  private readonly now: () => number;
  private readonly prefix: string;
  private readonly ttlDays: number;
  constructor(storage:MastraCompositeStore, client:ChatCompleter, now:()=>number=Date.now, prefix="profile-lab", ttlDays=0) {
    this.client=client;
    this.now=now;
    this.prefix=prefix;
    this.ttlDays=ttlDays;
    this.memory=new Memory({storage,options:{semanticRecall:false,
      workingMemory:{enabled:true,scope:"resource",agentManaged:false,schema:stateSchema}}});
  }

  private key(owner:string) {
    const resourceId=this.prefix+":"+createHash("sha256").update(owner).digest("hex");
    return {resourceId,threadId:resourceId};
  }

  resource(owner:string) { return this.key(owner).resourceId; }

  private async snapshot(resourceId:string) {
    const raw=await this.memory.getWorkingMemory({resourceId,threadId:resourceId});
    const state:State=raw?stateSchema.parse(JSON.parse(raw)):{profile:{},removed:[],pending:[],history:[]};
    const now=this.now();
    for (const field of fieldNames) {
      const list=state.profile[field];
      if (!list) continue;
      const active=list.filter(e=>e.expiresAt===null || e.expiresAt>now);
      if (active.length) state.profile[field]=active;
      else delete state.profile[field];
    }
    state.pending=state.pending.filter(p=>now-p.at<86400000);
    state.history=state.history.filter(entry=>[entry.before,entry.after].every(profile=>
      Object.values(profile).every(list=>list.every(e=>e.expiresAt===null || e.expiresAt>now))));
    state.summary=currentSummary(state.profile,now,state.summary);
    return {raw,state};
  }

  // 讀取最近已提交的版本，不等待背景推論，也不寫回舊快照。
  async read(owner:string) {
    return (await this.snapshot(this.resource(owner))).state;
  }

  // 推論不佔寫入鎖。完成後重新讀取最新資料，證據已異動時丟棄這批輸出。
  async refreshSummary(resourceId:string,client:ChatCompleter,signal:AbortSignal) {
    const {state}=await this.snapshot(resourceId);
    if (state.summary?.mode!=="摘錄") return false;
    const input=material(state.profile,this.now());
    if (!input) return false;
    const summary=await summarize(input,client,this.now());
    return this.lock(resourceId,async()=>{
      const {state:current}=await this.snapshot(resourceId);
      signal.throwIfAborted();
      if (current.summary?.fingerprint!==input.fingerprint) return false;
      current.summary=summary;
      await this.memory.updateWorkingMemory({resourceId,threadId:resourceId,workingMemory:serializeState(current,this.now())});
      return true;
    });
  }

  async refreshStyle(owner:string,userId:string,channel:string,samples:Parameters<typeof planStyle>[0],
      client:ChatCompleter,current:(ids:Set<string>)=>boolean) {
    const key=this.key(owner);
    const {raw,state}=await this.snapshot(key.resourceId);
    const plan=planStyle(samples,userId,channel,state,this.now(),this.ttlDays);
    if (!plan) return false;
    if (!current(plan.evidence)) throw Error("發言已變更");
    const result=await plan.assess(client);
    return this.lock(key.resourceId,async()=>{
      const latest=await this.snapshot(key.resourceId);
      if (latest.raw!==raw || !current(plan.evidence)) throw Error("習慣依據已變更");
      const {profile,history}=latest.state;
      const before=structuredClone(profile);
      for (const field of observedFields) {
        const list=result[field];
        if (!list) continue;
        if (list.length) profile[field]=list;
        else delete profile[field];
      }
      const touched=changed(before,profile);
      record(history,before,profile,this.now(),"自動",touched.map(field=>({
        field,op:!profile[field]?"REMOVE":before[field]?"UPDATE":"ADD",
      })));
      (latest.state.styleChecks??={})[channel]=plan.fingerprint;
      await this.memory.updateWorkingMemory({...key,workingMemory:serializeState(latest.state,this.now())});
      return touched.length>0;
    });
  }

  // owner 只由受信任的事件處理器提供。
  async turn(owner:string, turn:Turn, client = this.client) {
    if (!owner || !turn.id || turn.id.length>200 || !clock.safeParse(turn.at).success) throw new Error("無效記憶事件");
    const key=this.key(owner);
    const {resourceId}=key;
    const task=async()=>{
      const {raw,state}=await this.snapshot(resourceId);
      const changes=new Map(state.removed);
      const {profile}=state;
      const context=turn.channel ? resourceId+":"+turn.channel : resourceId;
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
      const cursor = turn.replay && turn.channel ? state.replayed?.[turn.channel] : undefined;
      if ((!turn.assessed && !turn.relation && cursor && BigInt(id) <= BigInt(cursor)) ||
          (!turn.assessed && turn.replay && turn.channel && state.lastReplay?.[turn.channel] === id && !turn.interactionOnly && !turn.relation) ||
          ((turn.auto || turn.replay) && at <= Math.max(-1,...changes.values()))) {
        // 排隊期間已刪除或還原的舊發言連前文都不能留下。
        return {status:"stale",profile:profile as Profile,pending:state.pending,decisions,history:state.history};
      }
      if (turn.relation && turn.auto && role==="self") {
        if (await turn.relation(client)) status="saved";
      } else if (turn.forgetSummary && !turn.auto && !turn.replay) {
        status="missing";
        for (const f of evidenceNames) {
          const list=profile[f]??[];
          if (list.some(e=>e.source!=="manual")) status="forgotten";
          const kept=list.filter(e=>e.source==="manual");
          if (kept.length) profile[f]=kept;
          else delete profile[f];
          changes.set(f,Math.max(changes.get(f)??0,at));
          state.history=purge(state.history,f,"");
        }
        state.pending=state.pending.filter(p=>!evidenceNames.includes(p.field));
        this.dialogue.clear(resourceId);
      } else if (turn.clear && !turn.replay) {
        for (const f of fieldNames) {
          delete profile[f];
          changes.set(f, Math.max(changes.get(f)??0,at));
        }
        state.history=[];
        state.pending=[];
        this.dialogue.clear(resourceId);
        status="forgotten";
      } else if (role!=="self") {
        if (!turn.replay) this.dialogue.add(context,role,text,at);
      } else if ((turn.auto || turn.replay) && (typeof action==="object" && (action.op==="manual" || action.op==="forget") ||
          /^(?:略過|還原上一筆|待確認|記憶歷史)/.test(text))) {
        // 公開聊天不可當成管理指令。
        status="ignored";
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
        const declared=turn.auto && declaredInteraction(text,at);
        if (turn.assessed) decisions=applyAssessments(turn.assessed,profile,id,at,changes,review,this.ttlDays);
        else if (declared) decisions=await rememberInteraction(client,declared,text,profile,changes,id,at);
        else if (!turn.interactionOnly) {
          decisions=await decide(client,text,profile,id,at,changes,review,
            turn.replay?[]:this.dialogue.read(context,at),
            turn.auto?{ttlDays:this.ttlDays,confirmed:confirmation(turn.question,text,at)}:undefined);
        }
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
      if (this.ttlDays>0) {
        for (const list of Object.values(profile)) for (const item of list) {
          const deadline=item.updatedAt+this.ttlDays*86400000;
          item.expiresAt=Math.min(item.expiresAt??deadline,deadline);
        }
      }
      if (status==="saved" || status==="restored") record(state.history,before,profile,at,reason,decisions);
      state.removed=[...changes.entries()];
      // 訊息進度與該次擷取結果同一筆提交。推論拋錯時不會跳過未完成的訊息。
      if (turn.replay && turn.channel) (state.lastReplay ??= {})[turn.channel] = id;
      const json=serializeState(state,this.now());
      if ((raw || status!=="ignored" || state.lastReplay) && json!==raw) await this.memory.updateWorkingMemory({...key,workingMemory:json});
      if (!turn.replay && conversation) this.dialogue.add(context,"self",text,at);
      return {status,profile:profile as Profile,pending:state.pending,decisions,history:state.history};
    };
    return this.lock(resourceId,task);
  }

  private async lock<T>(resourceId:string, task:()=>Promise<T>):Promise<T> {
    const job=(this.locks.get(resourceId)??Promise.resolve()).then(task,task);
    this.locks.set(resourceId,job);
    try {return await job;} finally {if(this.locks.get(resourceId)===job)this.locks.delete(resourceId);}
  }
}

export { WorkingProfiles as ProfileLab };
