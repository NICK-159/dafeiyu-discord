/** YouTube 上傳者提供的字幕轉成逐句歌詞。LRCLIB 查不到時的備援。 */
import {
  CREDIT, KANA, MIN_LINES, alignLyrics, cleanText, localize, validLyrics, type LyricLine,
} from "./song-lyrics.js";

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
 * 歌名含假名一定是日文歌；其次相信影片標示的語言；沒有標示才看歌名有沒有漢字。
 */
export function lyricsLanguage(title: string, marked: unknown): string | undefined {
  if (KANA.test(title)) return "ja";
  const language = typeof marked === "string" && marked ? base(marked) : undefined;
  // 漢字歌名卻標成英文，可能是標錯，也可能是英文歌附中譯，兩邊都不能賭。
  if (language === "en" && HAN.test(title)) return;
  return language ?? (HAN.test(title) ? "zh" : "en");
}

/** 從影片資訊挑一條人工字幕。自動字幕放在 automatic_captions，這裡完全不看。 */
export function pickSubtitle(info: unknown, title: string): string | undefined {
  const { subtitles, language } = (info ?? {}) as { subtitles?: unknown; language?: unknown };
  if (!subtitles || typeof subtitles !== "object") return;
  const wanted = lyricsLanguage(title, language);
  const rank = (lang: string) => {
    const at = wanted === "zh" ? ZH.indexOf(lang.toLowerCase()) : lang.toLowerCase() === wanted ? 0 : -1;
    return at < 0 ? ZH.length : at;
  };
  // live_chat 不是字幕。
  return Object.entries(subtitles as Record<string, unknown>)
    .filter(([lang, formats]) => lang !== "live_chat" && base(lang) === wanted &&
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

export interface SubtitleLyrics { offsetMs: number; confidence: number; lines: LyricLine[] }

/**
 * 字幕不一定是歌詞（旁白、註解、製作名單），要和人聲對得上才採用。
 * 沒有人聲音量檔時無從檢查，時間又本來就屬於這支影片，原樣採用。
 */
export function subtitleLyrics(vtt: string, lang: string, seconds: number, levels?: Float32Array): SubtitleLyrics | undefined {
  const parsed = parseVtt(vtt);
  if (parsed.length < MIN_LINES || !inLanguage(parsed, lang)) return;
  const alignment = levels ? alignLyrics(parsed.map(line => line.t), levels, MAX_SHIFT_MS) : { offsetMs: 0, confidence: 0 };
  if (!alignment) return;
  const lines = parsed.map(line => ({ ...line, t: line.t + alignment.offsetMs, d: Math.min(line.d!, 600000) }))
    .filter(line => line.t >= 0 && line.t < seconds * 1000).slice(0, 400);
  if (validLyrics(lines)) return { ...alignment, lines };
}
