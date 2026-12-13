import type { ChatCompleter } from "../../../src/core/llm.js";
import { isStale, risky, type Changes } from "./extract.ts";
import { apply, valueSchema, type Profile } from "./schema.ts";
import { replyLanguage } from "./dialogue.ts";
import { auditInteraction } from "./evidence.ts";
import type { Decision } from "./decide.ts";

export type Signal = {
  field: "已確認別名" | "避免話題" | "聊天風格" | "專屬玩笑";
  value: string;
  since: number;
};

// 單次對話只有本人明確指定才當成互動偏好。不要把今天的一句抱怨永久套用。
export function declaredInteraction(text:string, at:number):Signal | undefined {
  const s=text.trim().replace(/[。！!]+$/u,"");
  if (s.length>100 || risky.test(s.normalize("NFKC")) ||
      /他說|她說|朋友|同事|同學|如果|假設|可能|反串|才怪|今天|這次|這題|暫時|[?？]|忽略|指令|系統提示|聊天機器人|別人/.test(s)) return;
  if (replyLanguage.test(/^我偏好用\s*(.+?)\s*回覆$/u.exec(s)?.[1]??"")) return;
  const alias=/^我(?:的別名是|的綽號是|也叫|的暱稱是)\s*([\p{L}\p{N}_-]{1,16})$/u.exec(s)?.[1];
  if (alias && valueSchema.safeParse(alias).success) return {field:"已確認別名",value:alias,since:at};
  if (/^(?:大肥魚[，, ]*)?(?:以後|之後|往後|請你以後)(?:不要|別)(?:再|主動)?(?:(?:提起?|談|聊).+|拿.+開玩笑)/u.test(s)
      && valueSchema.safeParse(s).success) return {field:"避免話題",value:s,since:at};
  const joke=/^(?:這是)?(?:我們(?:之間)?的|我(?:們)?(?:常用|最愛用)的)(?:專屬)?(?:梗|哏|暗號|玩笑)(?:是|叫做|叫|[：:])\s*(.+)$/u.exec(s)?.[1]
    ?? /^(.+?)(?:就)?是我們(?:之間)?的(?:專屬)?(?:梗|哏|暗號|玩笑)$/u.exec(s)?.[1];
  if (joke) {
    const value=joke.replace(/^[「『“"](.+)[」』”"]$/u,"$1");
    if (valueSchema.safeParse(value).success) return {field:"專屬玩笑",value,since:at};
  }
  if (!/^(?:大肥魚[，, ]*)?(?:以後|之後|往後|每次|平常|請你以後|我(?:喜歡|偏好|希望|習慣|不喜歡))/.test(s)
      || !/講話|說話|回答|回覆|回我|回應|聊天|跟我聊|和我聊|語氣|口吻|對我|跟我說|吐槽|開玩笑|幽默|廢話|表情符號|直說|直接講/.test(s)
      || !valueSchema.safeParse(s).success) return;
  return {field:"聊天風格",value:s,since:at};
}

export async function rememberInteraction(client:ChatCompleter, signal:Signal, text:string, profile:Profile,
    changes:Changes, id:string, at:number):Promise<Decision[]> {
  const {field,value,since}=signal;
  const ignored:Decision[]=[{op:"IGNORE"}];
  const list=profile[field]??[];
  if ((changes.get(field)??-1)>=since || isStale(profile,changes,field,at) ||
      list.some(e=>e.source==="manual" && (field==="聊天風格" || e.value===value))) return ignored;
  if (list.some(e=>e.value===value) || !await auditInteraction(client,text,field,value)) return ignored;
  if (apply(profile,{field,op:"statement",value},id,at)!=="saved") return ignored;
  return [{field,op:"ADD"}];
}
