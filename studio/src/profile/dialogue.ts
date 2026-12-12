import type { Field } from "./schema.ts";
import { risky, skip } from "./extract.ts";

type Role = "self" | "assistant" | "other";
export type Message = { role:Role; text:string; at:number };
const topics: [Field,RegExp][]=[
  ["GPU",/顯示卡|顯卡|\bGPU\b/iu],["CPU",/處理器|\bCPU\b/iu],["RAM",/記憶體|\bRAM\b/iu],
  ["作業系統",/作業系統|系統|\bOS\b/iu],["稱呼",/稱呼|叫我|改名/],
  ["目前遊玩",/最近在玩|遊戲|正在玩/],["飼養寵物",/養了|寵物/],
];

export function topic(text:string) {
  const matches=topics.filter(([,pattern])=>pattern.test(text));
  return matches.length===1 ? matches[0]![0] : undefined;
}
export const incomplete = (s:string)=>/^(?:我|我最近|我剛剛|我昨天|我已經|我又|我剛|我現在).{0,6}(?:換了?(?:一張|一顆|一台)?(?:新)?(?:顯示卡|顯卡|CPU|處理器|記憶體|系統|作業系統)|(?:顯示卡|顯卡|CPU|處理器|記憶體|系統|作業系統)換(?:掉|新)?|換了個名字|正在玩新遊戲|養了寵物)了?[！。!]?$/.test(s);
export const shortAnswer = (s:string)=>s.length<=42 && !/[我你他她]|叫|改|換|退坑|不玩|喜歡|討厭|最近|^記住|^忘記|[，。,；]/.test(s);

// 只在記憶體內保留五輪。其他人插話會切斷接續，不保存或轉送他人的原文。
export class Dialogue {
  private readonly windows=new Map<string,Message[]>();
  clear(owner:string) {
    this.windows.delete(owner);
    for (const key of this.windows.keys()) if (key.startsWith(owner+":")) this.windows.delete(key);
  }
  read(owner:string,at:number) {
    return (this.windows.get(owner)??[]).filter(m=>m.at<=at && at-m.at<=120_000);
  }
  add(owner:string,role:Role,text:string,at:number) {
    const prior=this.read(owner,at);
    if (role==="other" || risky.test(text.normalize("NFKC")) || text.length>240 ||
        (role==="self" && skip(text)) || (role==="assistant" && !/[?？]$/.test(text))) {
      this.clear(owner);
      return;
    }
    const window=[...prior,{role,text,at}];
    while (window.filter(m=>m.role==="self").length>5 || window.length>10) window.shift();
    this.windows.delete(owner);
    if (this.windows.size>=128) this.windows.delete(this.windows.keys().next().value!);
    this.windows.set(owner,window);
  }
}

// 短答必須由本人先提到換機等主題。機器人的問句本身不能當成事實來源。
export function followup(recent:Message[]) {
  const prev=recent.at(-1);
  const self=prev?.role==="assistant"?recent.at(-2):prev;
  if (!self || self.role!=="self" || !incomplete(self.text) || skip(self.text) || /想|打算|準備|沒|不|朋友|聽|他|她|幫|借|明天|可能|希望|預計|假設/.test(self.text)) return;
  const field=topic(self.text);
  if (!field) return;
  if (prev?.role==="assistant" && ((topic(prev.text) && topic(prev.text)!==field) ||
      !/哪|什麼|幾|型號|多少/.test(prev.text))) return;
  return { field, text:self.text };
}
