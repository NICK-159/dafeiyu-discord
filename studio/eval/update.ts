import { fields, isField, parseAction, valueSchema, type Field, type Profile } from "../src/profile/schema.js";

export type Candidate = { field: Field; op: "set" | "stop"; value: string; evidence: string };
export type Review = { field: Field; value: string; reason: "conflict" | "unclear" };
const cues: Partial<Record<Field,RegExp>> = {
  GPU:/顯卡|顯示卡|GPU|RTX|GeForce|Radeon/i, CPU:/處理器|CPU|Ryzen/i,
  RAM:/記憶體|RAM/i, 作業系統:/作業系統|系統|Windows|Linux|macOS|Ubuntu|\bOS\b/i,
  稱呼:/叫我|稱呼|我叫|喊我/, 偏好語言:/語言|文回覆|說中文|講日文/,
  飼養寵物:/養|寵物/, 常用軟體:/常用|瀏覽器|軟體|編輯器/, 最近關注:/關注|研究/, 目前目標:/目標/,
  回答長度:/回答|回覆/, 聊天風格:/語氣|風格/, 語音偏好:/語音|聲音/,
};
const gameFields = ["目前遊玩","曾經遊玩","喜愛遊戲","不喜歡的遊戲"] as const;
const same = (a:string,b:string) => a.normalize("NFKC").toLowerCase().trim()===b.normalize("NFKC").toLowerCase().trim();

// 模型只能看到與本輪相關、尚未過期的自動資料。不把手動資料、來源和識別碼送往輔助端點。
export function contextFor(text:string, profile:Profile, at:number) {
  const context: Partial<Record<Field,string[]>> = {};
  const games = /玩|遊戲|退坑|棄坑|入坑/.test(text);
  let remaining=12;
  for (const key of Object.keys(profile)) {
    if (!isField(key)) continue;
    const relevant = cues[key]?.test(text) || (games && gameFields.some(f=>key===f));
    for (const entry of profile[key] ?? []) {
      if (entry.source==="manual" || (entry.expiresAt!==null && entry.expiresAt<=at) || entry.updatedAt>at) continue;
      if (!relevant && !(gameFields.some(f=>key===f) && text.toLowerCase().includes(entry.value.toLowerCase()))) continue;
      (context[key] ??= []).push(entry.value);
      if (--remaining===0) return context;
    }
  }
  return context;
}

const uncertain = /預計|準備|計畫|打算|想要|想換|應該|希望|借用|暫時|借來|體驗|試用|測試|好不好|還是|或是|假設|不一定|要是|如果|別人|他人|同事|朋友|隊友|的話|想試|不想|沒有換|沒換|不要|考慮|可能|假如|或許|似乎|大概|差點|好像|想買|想玩|以前就|去年|下週|明天/;
const equipment: [Field,RegExp][] = [
  ["作業系統",/^(?:作業系統|系統|OS)/i],["GPU",/^(?:顯示卡|顯卡|GPU)/i],
  ["CPU",/^(?:處理器|CPU)/i],["RAM",/^(?:記憶體|RAM)/i],
];
function replacement(text:string,profile:Profile):Candidate | undefined {
  const match=/^我(?:的|把|已經把|剛把)?\s*(作業系統|系統|OS|顯示卡|顯卡|GPU|處理器|CPU|記憶體|RAM)\s*(?:從\s*(.+?)\s*)?(?:剛剛|已經|現在|剛)?\s*(?:改用|換成|換到|改成|升級到|升級成)\s*(.+?)\s*了?$/iu.exec(text);
  if (!match) return;
  const [,label,old,next]=match;
  const field=equipment.find(([,re])=>re.test(label!))?.[0];
  if (!field || !next || !profile[field]?.length || !valueSchema.safeParse(next).success) return;
  if (old && !profile[field]?.some(item=>same(item.value,old))) return;
  if (!/^[\p{L}\p{N} .+_-]{1,40}$/u.test(next) || /以及|還有|跟|和|然後|但|再換|了|之前|改成|換成|比較|才對|不是|試試/.test(next)) return;
  return {field,value:next,op:"set",evidence:text};
}

// 只在全句明確指向既有項目時走捷徑，其他語序留給模型。
export function directUpdate(text:string, profile:Profile): Candidate | undefined {
  const s=text.trim().replace(/[。！!]$/,"");
  if (uncertain.test(s) || /[，、。！？；,;!?]|同學|告訴|說|不確定|試玩|突然/.test(s)) return;
  const change=replacement(s,profile);
  if (change) return change;
  for (const game of profile.目前遊玩 ?? []) {
    const name=game.value;
    const start=s.toLowerCase().indexOf(name.toLowerCase());
    if (start<0) continue;
    const left=s.slice(0,start).trim(), right=s.slice(start+name.length).trim();
    if ((/^(?:我(?:已經|現在|最近)?)?$/.test(left) && /^(?:我)?(?:現在|已經|最近)?(?:退坑|棄坑|停玩|不玩|不再玩)了$/.test(right))
      || (/^我(?:現在|已經|最近)?(?:不再玩|不玩|退坑|棄坑|停玩)$/.test(left) && right==="了")) {
      return {field:"目前遊玩",op:"stop",value:s.slice(start,start+name.length),evidence:s};
    }
  }
  const action=parseAction(s);
  if (typeof action!=="object" || action.op!=="statement") return;
  const {field,value}=action;
  if (field==="稱呼" && profile.稱呼?.length && /^(?:請|以後)叫我[\p{L}\p{N}_-]{1,16}$/u.test(s)
      && !/幫|不要|去|做|還|當|吃|玩|來|一下|好了|就好/.test(value)) return {field,value,op:"set",evidence:s};
  if ((field==="喜愛遊戲" || field==="不喜歡的遊戲") && gameFields.some(f=>profile[f]?.some(item=>same(item.value,value))))
    return {field,value,op:"set",evidence:s};
}

export function needsReview(item:Candidate, profile:Profile, text:string) {
  if (uncertain.test(text) && !(item.field==="目前遊玩" && /陪朋友/.test(text) && !uncertain.test(text.replaceAll("陪朋友","")))) return true;
  const existing=profile[item.field] ?? [];
  if (item.op==="stop") return !existing.some(e=>same(e.value,item.value)) || !/我/.test(text);
  if (!existing.length || fields[item.field].limit!==1 || existing.some(e=>same(e.value,item.value))) return false;
  if (equipment.some(([field])=>field===item.field)) {
    if (!cues[item.field]?.test(text) || !/我/.test(text) || /沒換|不是|想|借|以前|過去|想像|比較|原本|建議/.test(text)) return true;
    const old=/從\s*(.+?)\s*(?:改用|換成|換到|改成|升級到|升級成)/.exec(text)?.[1];
    if (old && !existing.some(e=>same(e.value,old))) return true;
    const lastChange = /(?:換成|改成|換到|改用|升級到|升級成)\s*(.+)/.exec(text);
    if (lastChange) return !lastChange[1]!.trim().startsWith(item.value);
    return !/現在|目前|我用的是|已經|改用/.test(text);
  }
  if (item.field==="稱呼") return !/^(?:請|以後)叫我/.test(text);
  return !/現在|目前|以後|改用|偏好/.test(text);
}
