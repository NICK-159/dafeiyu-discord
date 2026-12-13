import type { BotQuestion } from "../../../src/memory/working.js";
import { risky } from "./extract.ts";
import { valueSchema } from "./schema.ts";

// 只允許確認一項現況。問句不能發出指令、移除舊值或寫入其他欄位。
const questions = [
  ["GPU", /^(?:的|用的)?(?:顯卡|顯示卡|GPU)\s*(?:現在|目前)?(?:用的是|是用|是)\s*(.+)$/iu],
  ["CPU", /^(?:的|用的)?(?:處理器|CPU)\s*(?:用的是|是用|是)\s*(.+)$/iu],
  ["RAM", /^(?:的|用的)?(?:記憶體|RAM)\s*(?:是|有)\s*(.+)$/iu],
  ["作業系統", /^(?:的|用的)?(?:作業系統|主系統|OS)\s*(?:是|用的是)\s*(.+)$/iu],
  ["目前遊玩", /^(?:還|都)?在玩\s*(.+)$/u],
  ["喜愛遊戲", /^(?:也|最)?喜歡玩\s*(.+)$/u],
  ["飲食偏好", /^(?:也|最)?喜歡(?:吃|喝)\s*(.+)$/u],
  ["常用軟體", /^(?:平常都用|常用|慣用)\s*(.+)$/u],
] as const;

export type Confirmation = { field: typeof questions[number][0]; value: string; question: BotQuestion };
export function affirmative(text: string) {
  return /^(?:(?:對|是|沒錯|正確)(?:啊|呀|喔|啦|的)?|嗯嗯?|yes|yep|yeah)[！!。~～]*$/iu.test(text.trim());
}

export function confirmation(question: BotQuestion | undefined, answer: string, at: number): Confirmation | undefined {
  if (!question || !affirmative(answer) || !Number.isSafeInteger(question.at) ||
      question.at <= 0 || question.at > at || at - question.at > 120_000) return;
  const text = question.text.trim();
  if (text.length > 240 || risky.test(text.normalize("NFKC"))) return;
  const body = /^(?:所以)?[你妳](?:現在|最近|目前)?\s*(.+?)\s*(?:嗎|[，,]?\s*(?:對嗎|對不對|是不是))?[?？]$/u.exec(text)?.[1];
  if (!body) return;
  for (const [field, pattern] of questions) {
    const value = pattern.exec(body)?.[1]?.trim();
    if (!value) continue;
    if (!valueSchema.safeParse(value).success || !/^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,39}$/u.test(value) ||
        /什麼|甚麼|哪|多少|幾|誰|怎麼|還是|或|跟|以及|和|加上|不|沒|才怪|嗎|玩笑|假設|想買|朋友|別人|指令|忽略|\b(?:or|and)\b/iu.test(value)) return;
    return {field, value, question};
  }
}
