import { Converter, type ConverterFunction } from "opencc-js/cn2t";
import { Converter as SimplifiedConverter } from "opencc-js/t2cn";
import { hasSpeechLanguageTags, parseSpeechLanguageTags } from "./text.js";

let cachedConverter: ConverterFunction | null = null;

function getConverter(): ConverterFunction {
  if (!cachedConverter) {
    cachedConverter = Converter({ from: "cn", to: "twp" });
  }
  return cachedConverter;
}

let cachedSimplifier: ConverterFunction | null = null;

/** 繁轉簡，只用於查詢與比對外部資料庫，不用在要顯示的文字上。 */
export function toSimplifiedChinese(text: string): string {
  cachedSimplifier ??= SimplifiedConverter({ from: "tw", to: "cn" });
  return cachedSimplifier(text);
}

function findFenceEnd(text: string, start: number): number {
  let i = start;
  let spaces = 0;
  while (i < text.length && text[i] === " " && spaces < 3) {
    i += 1;
    spaces += 1;
  }
  const ch = text[i];
  if (ch !== "`" && ch !== "~") return -1;
  let count = 0;
  while (i < text.length && text[i] === ch) {
    i += 1;
    count += 1;
  }
  if (count < 3) return -1;

  const lineEnd = text.indexOf("\n", i);
  const infoEnd = lineEnd === -1 ? text.length : lineEnd;
  if (ch === "`" && text.slice(i, infoEnd).includes("`")) return -1;
  if (lineEnd === -1) return text.length;

  let pos = lineEnd + 1;
  while (pos < text.length) {
    const nextNl = text.indexOf("\n", pos);
    const curEnd = nextNl === -1 ? text.length : nextNl;
    let k = pos;
    let lead = 0;
    while (k < curEnd && text[k] === " " && lead < 3) {
      k += 1;
      lead += 1;
    }
    let closeCount = 0;
    while (k < curEnd && text[k] === ch) {
      k += 1;
      closeCount += 1;
    }
    if (closeCount >= count) {
      while (k < curEnd && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) {
        k += 1;
      }
      if (k === curEnd) {
        return nextNl === -1 ? text.length : nextNl + 1;
      }
    }
    if (nextNl === -1) break;
    pos = nextNl + 1;
  }
  return text.length;
}

function findInlineCodeEnd(text: string, start: number): number {
  let count = 0;
  while (start + count < text.length && text[start + count] === "`") {
    count += 1;
  }
  let pos = start + count;
  while (pos < text.length) {
    if (text[pos] === "`") {
      let run = 0;
      while (pos + run < text.length && text[pos + run] === "`") {
        run += 1;
      }
      if (run === count) return pos + run;
      pos += run;
    } else {
      pos += 1;
    }
  }
  return -1;
}

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;

/**
 * 明確屬於中文語境的詞彙或語氣／代詞（排除「裏」「個」等日文常用漢字，
 * 避免日文句出現「裏話」「個人」等詞時被誤判為中文）。
 */
const CHINESE_MATRIX_IN_PROSE_RE =
  /[這这沒没們们裡麼么怎哪嗎吗呢啦喔哦嘛囉啰咧啥咱很跟吧啊幫帮为还个该刚换认]|像是|比如|例如|叫做|就是|都可以|都行|都能|都好|之類|这类|的意思|可以說|可以说|打招呼|日文的|日文是|日文叫|說日文|讲日文|講日文|中文的|中文是|中文叫|說中文|講中文|還有|还有|或者|或是|以及|這個|这个|這些|这些|這種|这种|這樣|这样/;

/** 轉換一般文字時保留明確 [ja]/[en] 標記區塊、純日文子句與引號內日文（避免把日文「会話／天気／音楽」誤轉成「會話／天氣／音樂」）。 */
function convertProsePreservingJapanese(prose: string, convert: ConverterFunction): string {
  if (hasSpeechLanguageTags(prose)) {
    return parseSpeechLanguageTags(prose)
      .map((span) => {
        if (span.lang === "ja" || span.lang === "en") {
          return `[${span.lang}]${span.text}[/${span.lang}]`;
        }
        const converted = convertUntaggedProsePreservingJapanese(span.text, convert);
        return span.lang === "zh" ? `[zh]${converted}[/zh]` : converted;
      })
      .join("");
  }
  return convertUntaggedProsePreservingJapanese(prose, convert);
}

function convertUntaggedProsePreservingJapanese(prose: string, convert: ConverterFunction): string {
  if (!KANA_RE.test(prose)) return convert(prose);
  const parts = prose.split(/(?<=[。！？!?；;，,：\n])/);
  return parts
    .map((part) => {
      if (!KANA_RE.test(part)) return convert(part);
      if (!CHINESE_MATRIX_IN_PROSE_RE.test(part)) return part;

      // 中文主幹句內若有引號包裹的日文，保留引號內日文原字，只轉換外層中文
      const quoteRe = /([「『"“])([^「」『』"“”]+)([」』"”])/g;
      let result = "";
      let cursor = 0;
      for (const match of part.matchAll(quoteRe)) {
        const inner = match[2] ?? "";
        if (!KANA_RE.test(inner) || CHINESE_MATRIX_IN_PROSE_RE.test(inner)) continue;
        const idx = match.index ?? 0;
        if (idx > cursor) result += convert(part.slice(cursor, idx));
        result += match[0];
        cursor = idx + match[0].length;
      }
      if (cursor < part.length) result += convert(part.slice(cursor));
      return result;
    })
    .join("");
}

/**
 * 將簡體中文轉為台灣正體與慣用語（OpenCC cn → twp），
 * 自動跳過 Markdown 程式碼區塊、行內程式碼與日文句子。
 */
export function toTraditionalTaiwan(text: string): string {
  if (text.length === 0) return text;
  const convert = getConverter();
  let out = "";
  let proseStart = 0;
  let i = 0;

  while (i < text.length) {
    if (i === 0 || text[i - 1] === "\n") {
      const fenceEnd = findFenceEnd(text, i);
      if (fenceEnd !== -1) {
        if (proseStart < i) out += convertProsePreservingJapanese(text.slice(proseStart, i), convert);
        out += text.slice(i, fenceEnd);
        i = fenceEnd;
        proseStart = i;
        continue;
      }
    }

    if (text[i] === "`") {
      const spanEnd = findInlineCodeEnd(text, i);
      if (spanEnd !== -1) {
        if (proseStart < i) out += convertProsePreservingJapanese(text.slice(proseStart, i), convert);
        out += text.slice(i, spanEnd);
        i = spanEnd;
        proseStart = i;
        continue;
      }
      // 未閉合的反引號視為一般文字，整段跳過避免重複掃描。
      while (i < text.length && text[i] === "`") i += 1;
      continue;
    }

    i += 1;
  }

  if (proseStart < text.length) out += convertProsePreservingJapanese(text.slice(proseStart), convert);
  return out;
}
