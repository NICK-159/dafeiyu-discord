import { Converter, type ConverterFunction } from "opencc-js/cn2t";

let cachedConverter: ConverterFunction | null = null;

function getConverter(): ConverterFunction {
  if (!cachedConverter) {
    cachedConverter = Converter({ from: "cn", to: "twp" });
  }
  return cachedConverter;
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

/**
 * 將簡體中文轉為台灣正體與慣用語（OpenCC cn → twp），
 * 自動跳過 Markdown 程式碼區塊與行內程式碼。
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
        if (proseStart < i) out += convert(text.slice(proseStart, i));
        out += text.slice(i, fenceEnd);
        i = fenceEnd;
        proseStart = i;
        continue;
      }
    }

    if (text[i] === "`") {
      const spanEnd = findInlineCodeEnd(text, i);
      if (spanEnd !== -1) {
        if (proseStart < i) out += convert(text.slice(proseStart, i));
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

  if (proseStart < text.length) out += convert(text.slice(proseStart));
  return out;
}
