/** YouTube 上傳者提供的字幕轉成逐句歌詞。LRCLIB 查不到時的備援。 */
import {
  CREDIT, KANA, MIN_LINES, alignLyrics, cleanText, localize, validLyrics, voicedFrames, type LyricLine,
} from "./song-lyrics.js";
import { VOCAL_FRAME_MS } from "./vocal-envelope.js";

const HAN = /\p{sc=Han}/u;
const LATIN = /\p{sc=Latin}/u;
// 同一語言有多個變體時依此順序；未列出的排在後面。
const ZH = ["zh-tw", "zh-hant", "zh-hk", "zh", "zh-hant-tw", "zh-cn", "zh-hans", "yue"];

const base = (lang: string) => {
  const head = lang.toLowerCase().split("-")[0]!;
  return head === "yue" || head === "cmn" ? "zh" : head;
};

/**
 * 原文應該是哪種語言。字幕常附多種翻譯，猜不準就回傳 undefined，不顯示比顯示翻譯好。
 * japanese 表示頻道或影片說明是日文；langs 是上傳者提供了哪些語言。
 */
export function lyricsLanguage(title: string, marked: unknown,
  { japanese = false, langs = [] as string[] } = {}): string | undefined {
  if (KANA.test(title)) return "ja";
  const han = HAN.test(title);
  let language = typeof marked === "string" && marked ? base(marked) : undefined;
  // 影片語言多半是機器聽出來的，華語歌常被標成泰文、越南文之類。
  if (han && language && !["zh", "ja", "en"].includes(language)) language = undefined;
  // 漢字歌名卻標成英文：只附中文字幕時是標錯；兩種都有就分不出哪個是翻譯。
  if (language === "en" && han) return langs.includes("zh") && !langs.includes("en") ? "zh" : undefined;
  if (language) return language;
  // 日文歌的歌名常只有漢字或英文。英文歌名又同時附英日字幕時無從判斷。
  if (japanese) return han || (langs.includes("ja") && !langs.includes("en")) ? "ja" : undefined;
  return han ? "zh" : "en";
}

/** 說明欄只夾幾個假名（歌手名、引用）不算日文影片。 */
const JAPANESE_KANA = 30;

/** 從影片資訊挑一條人工字幕。自動字幕放在 automatic_captions，這裡完全不看。 */
export function pickSubtitle(info: unknown, title: string): string | undefined {
  const { subtitles, language, channel, description } = (info ?? {}) as Record<string, unknown>;
  if (!subtitles || typeof subtitles !== "object") return;
  // live_chat 不是字幕。
  const entries = Object.entries(subtitles as Record<string, unknown>).filter(([lang]) => lang !== "live_chat");
  const japanese = (typeof channel === "string" && KANA.test(channel)) ||
    (typeof description === "string" && [...description].filter(char => KANA.test(char)).length >= JAPANESE_KANA);
  const wanted = lyricsLanguage(title, language, { japanese, langs: entries.map(([lang]) => base(lang)) });
  const rank = (lang: string) => {
    const at = wanted === "zh" ? ZH.indexOf(lang.toLowerCase()) : lang.toLowerCase() === wanted ? 0 : -1;
    return at < 0 ? ZH.length : at;
  };
  return entries
    .filter(([lang, formats]) => base(lang) === wanted &&
      Array.isArray(formats) && formats.some(format => format?.ext === "vtt"))
    .map(([lang]) => lang).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
}

const CUE = /^\s*(?:(\d+):)?([0-5]?\d):([0-5]\d)\.(\d{3})\s+-->\s+(?:(\d+):)?([0-5]?\d):([0-5]\d)\.(\d{3})/;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", lrm: "", rlm: "" };
// 圓括號也會用在和聲歌詞上，只去掉看得出是音效或段落說明的。
const SOUND = /[(（][^()（）]*(?:music|applause|instrumental|interlude|intro|outro|chorus|verse|cheer|laugh|sound|音樂|音乐|音楽|掌聲|掌声|拍手|間奏|间奏|前奏|尾奏|笑聲|笑声|歡呼|欢呼)[^()（）]*[)）]/gi;
const SPEAKER = /^\s*[(（][^()（）]{1,12}[)）]\s*[:：]?\s*(?=\S)/;

function cueText(line: string) {
  const plain = line.replace(/<[^<>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, name: string) => {
      if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? all;
      const code = Number(name[1]?.toLowerCase() === "x" ? "0" + name.slice(1) : name.slice(1));
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/\[[^[\]]*\]|【[^【】]*】|［[^［］]*］/g, " ").replace(SOUND, " ").replace(SPEAKER, "")
    .replace(/[♩♪♫♬🎵🎶]/gu, " ");
  return cleanText(plain);
}

const SUBTITLE_CREDIT = /^\s*(?:字幕|翻[譯译]|[時时]間軸|subtitles?|captions?|translat(?:ion|ed))\s*(?:by)?\s*[:：]/i;

/** 解析 WebVTT。一個時間段的多行併成一句；滾動字幕重複的行只算一次。 */
export function parseVtt(vtt: string): LyricLine[] {
  const cues: { from: number; to: number; rows: string[] }[] = [];
  const time = (h: string | undefined, m: string, s: string, ms: string) =>
    ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);
  for (const block of vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const rows = block.split("\n");
    const at = rows.findIndex(row => CUE.test(row));
    if (at < 0) continue;
    const m = CUE.exec(rows[at]!)!;
    const cue = {
      from: time(m[1], m[2]!, m[3]!, m[4]!), to: time(m[5], m[6]!, m[7]!, m[8]!),
      rows: rows.slice(at + 1).map(cueText)
        .filter(row => /[\p{L}\p{N}]/u.test(row) && !CREDIT.test(row) && !SUBTITLE_CREDIT.test(row)),
    };
    if (cue.to > cue.from && cue.rows.length) cues.push(cue);
  }
  cues.sort((a, b) => a.from - b.from);
  const lines: LyricLine[] = [];
  let shown: string[] = [], until = -Infinity;
  for (const { from, to, rows } of cues) {
    const rolling = from <= until + 50;
    // 滾動字幕會把上一段的末行留在這一段開頭。
    const fresh = rolling && rows.length > 1 && rows[0] === shown[shown.length - 1] ? rows.slice(1) : rows;
    const previous = lines[lines.length - 1];
    const text = cleanText(fresh.join(" "));
    if (previous && rolling && text === previous.text) previous.d = Math.max(previous.d!, to - previous.t);
    else if (previous && previous.t === from) {
      previous.text = cleanText(previous.text + " " + text);
      previous.d = Math.max(previous.d!, to - from);
    } else lines.push({ t: from, text, d: to - from });
    shown = rows;
    until = to;
  }
  return localize(lines);
}

/** 字幕掛錯語言標籤時，文字本身會對不上。 */
function inLanguage(lines: LyricLine[], lang: string) {
  const share = (pattern: RegExp) => lines.filter(line => pattern.test(line.text)).length / lines.length;
  switch (base(lang)) {
    case "ja": return share(KANA) >= 0.3;
    case "zh": return share(HAN) >= 0.5 && share(KANA) < 0.1;
    case "en": return share(LATIN) >= 0.8;
    default: return true;
  }
}

/** 字幕時間本來就對著這支影片，只容許這麼小的修正。 */
const MAX_SHIFT_MS = 1500;
/**
 * 顯示區間與人聲的相關係數下限，以及可落後最佳位移多少。以實際影片量測：正確的字幕在 0.41 以上且峰值就在原位，
 * 配到別首歌或整體錯開 3 秒以上的幾乎都過不了。
 */
const MIN_OVERLAP = 0.35, OVERLAP_SLACK = 0.03;
const SEARCH = 20000 / VOCAL_FRAME_MS;

/**
 * 字幕顯示的時段是否就是有人唱的時段。連續唱、饒舌的歌沒有清楚的樂句起點，句首對齊認不出正確的字幕，
 * 但字幕另有結束時間，可以整段比對；整體平移後反而更吻合，代表時間不屬於這份音訊。
 */
function followsVocals(lines: LyricLine[], levels: Float32Array) {
  const length = levels.length;
  const sung = new Float64Array(length + 1);
  voicedFrames(levels).forEach((voiced, i) => { sung[i + 1] = sung[i]! + Number(voiced); });
  const spans: [number, number][] = [];
  for (const { t, d } of lines) {
    const from = Math.round(t / VOCAL_FRAME_MS), to = Math.round((t + d!) / VOCAL_FRAME_MS);
    const last = spans.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else spans.push([from, to]);
  }
  const voiced = sung[length]!;
  const clamp = (i: number) => Math.min(length, Math.max(0, i));
  let near = -1, top = -1;
  for (let shift = -SEARCH; shift <= SEARCH; shift++) {
    let shown = 0, both = 0;
    for (const [from, to] of spans) {
      const a = clamp(from + shift), b = clamp(to + shift);
      shown += b - a;
      both += sung[b]! - sung[a]!;
    }
    const spread = Math.sqrt(voiced * (length - voiced) * shown * (length - shown));
    const overlap = spread ? (both * length - voiced * shown) / spread : 0;
    top = Math.max(top, overlap);
    if (Math.abs(shift) <= MAX_SHIFT_MS / VOCAL_FRAME_MS) near = Math.max(near, overlap);
  }
  return near >= MIN_OVERLAP && near >= top - OVERLAP_SLACK;
}

export interface SubtitleLyrics { offsetMs: number; confidence: number; lines: LyricLine[] }

/**
 * 字幕不一定是歌詞（旁白、註解、製作名單），要和人聲對得上才採用。
 * 沒有人聲音量檔時無從檢查，時間又本來就屬於這支影片，原樣採用。
 */
export function subtitleLyrics(vtt: string, lang: string, seconds: number, levels?: Float32Array): SubtitleLyrics | undefined {
  const parsed = parseVtt(vtt);
  if (parsed.length < MIN_LINES || !inLanguage(parsed, lang)) return;
  // 句首對得上時順便得到小幅修正；對不上再看整段時間，此時照字幕原本的時間。
  // 歌詞不用句號；整段敘述句是上傳者的旁白或訪談，時間再吻合也不是歌詞。
  if (parsed.filter(line => line.text.includes("。")).length > parsed.length * 0.1) return;
  const alignment = !levels ? { offsetMs: 0, confidence: 0 }
    : alignLyrics(parsed.map(line => line.t), levels, MAX_SHIFT_MS) ??
      (followsVocals(parsed, levels) ? { offsetMs: 0, confidence: 0 } : undefined);
  if (!alignment) return;
  const lines = parsed.map(line => ({ ...line, t: line.t + alignment.offsetMs, d: Math.min(line.d!, 600000) }))
    .filter(line => line.t >= 0 && line.t < seconds * 1000).slice(0, 400);
  if (validLyrics(lines)) return { ...alignment, lines };
}
