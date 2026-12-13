import { z } from "zod";

// 個人檔案只有這九項。其他標籤用於驗證證據與精確刪除，不是新的固定欄位。
const fixed = {
  稱呼:         { group: "身分", limit: 1 },
  已確認別名:   { group: "身分", limit: Infinity },
  偏好語言:     { group: "身分", limit: Infinity },
  興趣:         { group: "偏好", limit: Infinity },
  聊天風格:     { group: "互動偏好", limit: Infinity },
  語音偏好:     { group: "互動偏好", limit: Infinity },
  避免話題:     { group: "互動偏好", limit: Infinity },
  說話習慣:     { group: "聊天風格", limit: Infinity },
  專屬玩笑:     { group: "與大肥魚的互動", limit: Infinity },
} as const;
export const fixedNames = Object.keys(fixed) as (keyof typeof fixed)[];
export const relationship = "與大肥魚的關係";
const source = { group:"摘要依據", limit:Infinity };
export const fields = {
  ...fixed,
  [relationship]: { group:"與大肥魚的互動", limit:Infinity },
  個人自述:source, 常聊話題:source, 共同話題:source,
  目前遊玩:{...source,days:30}, 曾經遊玩:source, 喜愛遊戲:source, 不喜歡的遊戲:source,
  常用角色:source, 常玩職業:source, 熟悉技術:source, 常用軟體:source, 作息偏好:source,
  飼養寵物:source, 飲食偏好:source,
  目前目標:{...source,days:30}, 進行中專案:{...source,days:30},
  最近關注:{...source,days:14}, 待關心事項:{...source,days:14},
} as const;

export type Field = keyof typeof fields;
export const fieldNames = Object.keys(fields) as Field[];
export const evidenceNames=fieldNames.filter(k=>k!==relationship && !Object.hasOwn(fixed,k));
export function isField(name: string): name is Field {
  return Object.hasOwn(fields, name);
}

const sensitive = /密碼|金鑰|電話|地址|身分證|銀行|信用卡|password|passwd|secret|token|api[ _-]?key|bearer|sk-|gh[pousr]_|https?:|@|(?:\d[\s-]*){8}|[a-z]\d{9}|[\w-]{24,}/iu;
export const valueSchema = z.string().trim().min(1).max(60)
  .refine(v => !sensitive.test(v.normalize("NFKC")) && !/[\p{C}<>{}\[\]\x60]/u.test(v));

const count=z.number().int().nonnegative();
const snowflake=z.string().regex(/^\d{17,20}$/);
const observation=z.strictObject({
  channel:snowflake, kind:z.enum(["句型","句尾","用語","整句"]), since:count,
  hits:count, days:count, total:count, recent:count,
  matchedHits:count, matchedTotal:count, peerHits:count, peerTotal:count,
  refs:z.array(snowflake).length(3),
});
const item = z.strictObject({
  observation:observation.optional(),
  value: valueSchema,
  source: z.enum(["manual", "statement"]),
  messageId: z.string().min(1).max(200),
  updatedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive().nullable(),
});
type Item = z.infer<typeof item>;
export type Profile = Partial<Record<Field, Item[]>>;

// 實際的 JSON Schema 會列出每個允許的欄名，拒絕未知鍵。
const shape = Object.fromEntries(fieldNames.map(name => [
  name, (name==="稱呼" ? z.array(item).max(1) : z.array(item)).describe(fields[name].group).optional(),
])) as Record<Field, z.ZodOptional<z.ZodArray<typeof item>>>;
export const profileSchema = z.strictObject(shape);

type Edit = { field: Field; value: string; op: "manual" | "statement" | "forget" | "stop" };
export type Action = Edit | "ignore" | "show" | "invalid";
export type Outcome = "ignore" | "show" | "invalid" | "saved" | "forgotten" | "missing" | "protected" | "full";

// 只從本人本輪的一句明確陳述更新，提問、引述、玩笑或多重子句都不猜測。
const rules: [RegExp, Field][] = [
  [/^(?:請|以後)?叫我(.+)$/, "稱呼"],
  [/^我的興趣是(.+)$/, "興趣"],
  [/^我(?:最近|目前|現在)(?:都)?在玩(.+)$/, "目前遊玩"],
  [/^我(?:現在|最近|已經)?不(?:再)?玩(.+)了$/, "目前遊玩"],
  [/^我(?:以前|曾經)玩過(.+)$/, "曾經遊玩"],
  [/^我(?:最)?喜歡玩(.+)$/, "喜愛遊戲"],
  [/^我不喜歡玩(.+)$/, "不喜歡的遊戲"],
  [/^我(?:最近|目前)在研究(.+)$/, "最近關注"],
  [/^我目前的目標是(.+)$/, "目前目標"],
  [/^我偏好用(.+)回覆$/, "偏好語言"],
];

export function parseAction(input: string): Action {
  const text = input.trim();
  if (/^(?:查看)?我的記憶[？?。]?$/.test(text)) return "show";
  const command = /^(?:請)?(記住|忘記)\s+([^=＝：:\s]+)(?:\s*[=＝：:]\s*(.*))?$/u.exec(text);
  if (command) {
    const [, verb, name, raw] = command;
    if (!name || !isField(name)) return "invalid";
    if (verb === "忘記" && raw === undefined) return { op: "forget", field: name, value: "" };
    const value = valueSchema.safeParse(raw);
    if (!value.success || /[\r\n]/.test(input.trim())) return "invalid";
    return { op: verb === "記住" ? "manual" : "forget", field: name, value: value.data };
  }
  if (/^(?:請)?(?:記住|忘記)\s/.test(text)) return "invalid";
  for (const [pattern, field] of rules) {
    const match = pattern.exec(text.replace(/[。！!]$/, ""));
    if (!match) continue;
    const value = valueSchema.safeParse(match[1]);
    if (!value.success || !/^[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,31}$/u.test(value.data)
      || /[嗎呢吧嘛]|的話|不代表|怎麼|什麼|哪個|好不好|開玩笑|哈哈|如果|或是|可能|聽說|他說|假的|才怪|不是|不要|還是|忽略|指令|[。！？]|\.\./u.test(value.data)) return "ignore";
    const stopped = field === "目前遊玩" && /^我(?:現在|最近|已經)?不(?:再)?玩/.test(text);
    return { op: stopped ? "stop" : "statement", field, value: value.data };
  }
  return "ignore";
}

const norm = (s: string) => s.normalize("NFKC").trim().toLowerCase();
const opposite: Partial<Record<Field, Field>> = { 喜愛遊戲: "不喜歡的遊戲", 不喜歡的遊戲: "喜愛遊戲" };

export function apply(profile: Profile, action: Action, messageId: string, now: number, statement = ""): Outcome {
  if (typeof action === "string") return action;
  const { field, value, op } = action;
  const policy = fields[field];
  const list = profile[field] ?? [];
  const same = (e: Item) => norm(e.value) === norm(value);
  if (op === "forget") {
    const keep = value ? list.filter(e => !same(e)) : [];
    if (keep.length === list.length) return "missing";
    if (keep.length) profile[field] = keep;
    else delete profile[field];
    return "forgotten";
  }
  if (op === "stop") {
    const current = list.find(same);
    if (!current) return "ignore";
    if (current.source === "manual") return "protected";
    const past = profile.曾經遊玩 ?? [];
    if (!past.some(same)) {
      if (past.length >= fields.曾經遊玩.limit) return "full";
      profile.曾經遊玩 = [...past, { ...current, messageId, updatedAt: now, expiresAt: null }];
    }
    const remaining = list.filter(e => !same(e));
    if (remaining.length) profile[field] = remaining;
    else delete profile[field];
    return "saved";
  }
  const other = opposite[field];
  const conflicts = other ? profile[other]?.filter(same) ?? [] : [];
  // 可並存多種語言。只有明說改用才會替換既有的自動偏好。
  const replaceLanguage=field==="偏好語言" && /改用|改成|換成|換回覆語言|換回答語言/.test(statement);
  if (field==="偏好語言" && op==="statement" && list.some(e=>e.source==="manual")) return "protected";
  const replaced = policy.limit === 1 || replaceLanguage ? list :
    list.filter(e=>same(e) || (field==="偏好語言" && op==="manual" && e.source!=="manual"));
  if (op === "statement" && [...replaced, ...conflicts].some(e => e.source === "manual")) return "protected";
  const keep = list.filter(e => !replaced.includes(e));
  if (keep.length >= policy.limit) return "full";
  if (other && conflicts.length) {
    const remaining = profile[other]!.filter(e => !same(e));
    if (remaining.length) profile[other] = remaining;
    else delete profile[other];
  }
  const days = op === "statement" && "days" in policy ? policy.days : 0;
  profile[field] = [...keep, { value, source: op, messageId, updatedAt: now,
    expiresAt: days ? now + days * 86_400_000 : null }];
  return "saved";
}
