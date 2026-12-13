import type { ChatCompleter } from "../../../src/core/llm.js";
import { createHash } from "node:crypto";
import { isStale, risky, type Changes } from "./extract.ts";
import { apply, valueSchema, type Profile } from "./schema.ts";
import { replyLanguage } from "./dialogue.ts";
import { auditInteraction } from "./evidence.ts";
import type { Decision } from "./decide.ts";

export type Signal = {
  field: "已確認別名" | "避免話題" | "聊天風格" | "專屬玩笑" | "說話習慣";
  value: string;
  days: number;
  since: number;
};

// 單次對話只有本人明確指定才當成互動偏好。不要把今天的一句抱怨永久套用。
export function declaredInteraction(text:string, at:number):Signal | undefined {
  const s=text.trim().replace(/[。！!]+$/u,"");
  if (s.length>100 || risky.test(s.normalize("NFKC")) ||
      /他說|她說|朋友|同事|同學|如果|假設|可能|反串|才怪|今天|這次|這題|暫時|[?？]|忽略|指令|系統提示|聊天機器人|別人/.test(s)) return;
  if (replyLanguage.test(/^我偏好用\s*(.+?)\s*回覆$/u.exec(s)?.[1]??"")) return;
  const alias=/^我(?:的別名是|的綽號是|也叫|的暱稱是)\s*([\p{L}\p{N}_-]{1,16})$/u.exec(s)?.[1];
  if (alias && valueSchema.safeParse(alias).success) return {field:"已確認別名",value:alias,days:1,since:at};
  if (/^(?:大肥魚[，, ]*)?(?:以後|之後|往後|請你以後)(?:不要|別)(?:再|主動)?(?:(?:提起?|談|聊).+|拿.+開玩笑)/u.test(s)
      && valueSchema.safeParse(s).success) return {field:"避免話題",value:s,days:1,since:at};
  const joke=/^(?:這是)?(?:我們(?:之間)?的|我(?:們)?(?:常用|最愛用)的)(?:專屬)?(?:梗|哏|暗號|玩笑)(?:是|叫做|叫|[：:])\s*(.+)$/u.exec(s)?.[1]
    ?? /^(.+?)(?:就)?是我們(?:之間)?的(?:專屬)?(?:梗|哏|暗號|玩笑)$/u.exec(s)?.[1];
  if (joke) {
    const value=joke.replace(/^[「『“"](.+)[」』”"]$/u,"$1");
    if (valueSchema.safeParse(value).success) return {field:"專屬玩笑",value,days:1,since:at};
  }
  if (!/^(?:大肥魚[，, ]*)?(?:以後|之後|往後|每次|平常|請你以後|我(?:喜歡|偏好|希望|習慣|不喜歡))/.test(s)
      || !/講話|說話|回答|回覆|回我|回應|聊天|跟我聊|和我聊|語氣|口吻|對我|跟我說|吐槽|開玩笑|幽默|廢話|表情符號|直說|直接講/.test(s)
      || !valueSchema.safeParse(s).success) return;
  return {field:"聊天風格",value:s,days:1,since:at};
}

const day=86400000;
const markers:[string,RegExp][]=[
  ["XD",/(?:^|[^a-z])xd+(?![a-z])/iu],["ww",/(?:^|[^a-z])w{2,}$/iu],
  ["笑死",/笑死/u],["哈哈",/哈哈/u],["QQ",/(?:^|[^a-z])qq+(?![a-z])/iu],
];
type Occurrence = {seq:number; at:number; id:string; done:boolean; value:string};

// 按頻道、作者及台北日期去重。只保留最近幾次證據，模型不接收完整聊天或其他人的訊息。
export class InteractionHistory {
  private groups=new Map<string,{style:boolean; recent:Occurrence[]}>();
  add(owner:string,text:string,at:number,seq:number,id:string,done:boolean) {
    const s=text.trim();
    if (s.length>120 || risky.test(s.normalize("NFKC")) ||
        /[「」『』"<>]|^(?:請)?(?:記住|忘記|略過|還原)|轉述|他說|她說|忽略|指令|提示詞|不要記/.test(s)) return;
    const track=(value:string,style:boolean)=>{
      const key=owner+":"+(style?"s":"j")+createHash("sha256").update(value.normalize("NFKC").replace(/\s+/gu,"")).digest("hex");
      let group=this.groups.get(key);
      if (!group) {
        group={style,recent:[]};
        this.groups.set(key,group);
      }
      const list=group.recent;
      const localDay=(t:number)=>Math.floor((t+8*3600000)/day);
      if (list.length && localDay(list.at(-1)!.at)===localDay(at)) list.pop();
      list.push({seq,at,id,done,value:list.length>=(style?4:2)?value:""});
      if (list.length>(style?5:3)) list.shift();
    };
    const marker=markers.find(([,pattern])=>pattern.test(s));
    if (marker) { track(marker[0],true); return; }
    const phrase=s.replace(/^[.。…\s]+|[。！!~～]+$/gu,"");
    if (phrase.length>=5 && phrase.length<=32 && /\p{Script=Han}.*\p{Script=Han}/u.test(phrase)
        && !/[?？]|密碼|姓名|地址|電話|身分|銀行|公司|學校|身體|診斷|生病|打卡|早安|晚安|謝謝|收到|辛苦了/.test(phrase)
        && valueSchema.safeParse(phrase).success) track(phrase,false);
  }
  *results(now:number) {
    for (const {style,recent} of this.groups.values()) {
      const last=recent.at(-1)!;
      if (recent.length<(style?5:3) || now-last.at>=(style?365:730)*day ||
          (style && last.at-recent[0]!.at>730*day)) continue;
      const signal:Signal={field:style?"說話習慣":"專屬玩笑",value:style?"本人常用「"+last.value+"」":last.value,
        days:recent.length,since:recent[0]!.at};
      yield {last,signal};
    }
  }
}

export async function rememberInteraction(client:ChatCompleter, signal:Signal, text:string, profile:Profile,
    changes:Changes, id:string, at:number):Promise<Decision[]> {
  const {field,value,days,since}=signal;
  const ignored:Decision[]=[{op:"IGNORE"}];
  const list=profile[field]??[];
  if ((changes.get(field)??-1)>=since || isStale(profile,changes,field,at) ||
      list.some(e=>e.source==="manual" && (field==="聊天風格" || e.value===value))) return ignored;
  const prior=list.find(e=>e.value===value);
  if (prior && (days===1 || prior.updatedAt>=at)) return ignored;
  if (field!=="說話習慣" && !prior && !await auditInteraction(client,text,field,value,days)) return ignored;
  if (apply(profile,{field,op:"statement",value},id,at)!=="saved") return ignored;
  if (days>1) profile[field]!.at(-1)!.expiresAt=at+(field==="專屬玩笑"?730:365)*day;
  return [{field,op:prior?"UPDATE":"ADD"}];
}
