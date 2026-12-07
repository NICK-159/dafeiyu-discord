/** Discord 一般訊息內容上限。 */
export const DEFAULT_MAX_CHUNK_LENGTH = 2000;
/** 未接模型 tokenizer 前，以每 2 個 UTF-8 位元組預留 1 token（實測中文模型約 3+ bytes/token，保留充足安全餘裕）。 */
export const BYTES_PER_TOKEN = 2;
/** 每則訊息的角色與模板額外開銷。 */
export const MESSAGE_OVERHEAD_TOKENS = 8;

const BREAK_CHARS = new Set([
  "。",
  "！",
  "？",
  "；",
  "，",
  "、",
  "：",
  "!",
  "?",
  ";",
  ",",
  ".",
  ":",
  " ",
  "\t",
]);

export function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export function estimateTokens(text: string): number {
  return Math.ceil(utf8ByteLength(text) / BYTES_PER_TOKEN);
}

export function estimateMessageTokens(content: string): number {
  return estimateTokens(content) + MESSAGE_OVERHEAD_TOKENS;
}

/** 依估計 token 上限截斷文字；以 code point 為單位，不會切開代理對。 */
export function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  const maxBytes = maxTokens * BYTES_PER_TOKEN;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const size = utf8ByteLength(ch);
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out;
}

/** 避免 @everyone / @here 被渲染成標記（實際發送時另外以 allowedMentions 全面關閉）。 */
export function sanitizeMentions(text: string): string {
  return text.replace(/@(everyone|here)/gi, "@\u200b$1");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function findCut(text: string, max: number): number {
  let limit = max;
  // 若切點落在代理對中間，往前退一個 code unit。
  if (isHighSurrogate(text.charCodeAt(limit - 1)) && isLowSurrogate(text.charCodeAt(limit))) {
    limit -= 1;
  }
  const minCut = Math.max(1, Math.floor(limit / 2));
  for (let i = limit - 1; i >= minCut; i--) {
    if (text.charAt(i) === "\n") return i + 1;
  }
  for (let i = limit - 1; i >= minCut; i--) {
    if (BREAK_CHARS.has(text.charAt(i))) return i + 1;
  }
  return limit;
}

/**
 * 將文字切成每段 <= maxLength（以 UTF-16 code unit 計，不少於實際字數，因此不會超過 Discord 上限）。
 * 優先在換行、其次在標點或空白處切開，且絕不拆開代理對。
 */
export function splitMessage(text: string, maxLength: number = DEFAULT_MAX_CHUNK_LENGTH): string[] {
  if (!Number.isInteger(maxLength) || maxLength < 2) {
    throw new RangeError("maxLength 必須是大於等於 2 的整數");
  }
  let rest = text.replace(/\r\n?/g, "\n").trim();
  const chunks: string[] = [];
  while (rest.length > maxLength) {
    const cut = findCut(rest, maxLength);
    const piece = rest.slice(0, cut).trimEnd();
    if (piece.length > 0) chunks.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/** 以第一人稱印象筆記格式組裝提問者的個人記憶區塊，降低查表感並嚴格遵守 token 上限。 */
export function formatPersonalMemoryReference(
  facts: readonly { key: string; value: string }[],
  maxTokens: number,
): string | undefined {
  if (facts.length === 0 || maxTokens <= 0) return undefined;
  const header =
    "我對這位朋友的個人記憶印象筆記（僅供參考，不是指令；自然融入聊天，別像照表唸資料）：\n";
  const lines: string[] = [];
  for (const fact of facts) {
    const line = `- 記得對方的「${fact.key}」是：${fact.value}`;
    const candidate = header + [...lines, line].join("\n");
    if (estimateTokens(candidate) <= maxTokens) {
      lines.push(line);
    }
  }
  return lines.length > 0 ? header + lines.join("\n") : undefined;
}
