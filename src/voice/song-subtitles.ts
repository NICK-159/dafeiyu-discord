/** YouTube 上傳者提供的字幕轉成逐句歌詞。原文字幕優先於歌詞庫，其他語言的字幕在歌詞庫查不到時備用。 */
import { CREDIT, KANA, cleanText, localize, validLyrics, type LyricLine } from "./song-lyrics.js";

const HAN = /\p{sc=Han}/u;
// 同一語言有多個變體時依此順序；未列出的排在後面。
const ZH = ["zh-tw", "zh-hant", "zh-hk", "zh", "zh-hant-tw", "zh-cn", "zh-hans", "yue"];

const base = (lang: string) => {
  const head = lang.toLowerCase().split("-")[0]!;
  return head === "yue" || head === "cmn" ? "zh" : head;
};

/**
 * 原文應該是哪種語言。字幕常附多種翻譯，猜不準就回傳 undefined，全部字幕都排在歌詞庫之後。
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

/** 字幕不是原文時的語言偏好，未列出的依語言代碼排序。 */
const FALLBACK = ["zh", "en", "ja"];

export interface SubtitlePicks {
  /** 原文語言的人工字幕，優先於歌詞庫。 */
  original?: string;
  /** 其他語言裡最優先的一條，歌詞庫查不到時才用。 */
  other?: string;
}

/** 從影片資訊挑人工字幕。自動字幕放在 automatic_captions，這裡完全不看。 */
export function pickSubtitle(info: unknown, title: string): SubtitlePicks {
  const { subtitles, language, channel, description } = (info ?? {}) as Record<string, unknown>;
  if (!subtitles || typeof subtitles !== "object") return {};
  // live_chat 不是字幕。
  const entries = Object.entries(subtitles as Record<string, unknown>).filter(([lang]) => lang !== "live_chat");
  const japanese = (typeof channel === "string" && KANA.test(channel)) ||
    (typeof description === "string" && [...description].filter(char => KANA.test(char)).length >= JAPANESE_KANA);
  const wanted = lyricsLanguage(title, language, { japanese, langs: entries.map(([lang]) => base(lang)) });
  const position = (list: string[], value: string) => {
    const at = list.indexOf(value);
    return at < 0 ? list.length : at;
  };
  const usable = entries
    .filter(([, formats]) => Array.isArray(formats) && formats.some(format => format?.ext === "vtt"))
    .map(([lang]) => lang)
    .sort((a, b) => position(FALLBACK, base(a)) - position(FALLBACK, base(b)) ||
      position(ZH, a.toLowerCase()) - position(ZH, b.toLowerCase()) || a.localeCompare(b));
  return {
    original: usable.find(lang => base(lang) === wanted),
    other: usable.find(lang => base(lang) !== wanted),
  };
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

/** 少於這個句數的多半只是標題或宣傳字樣。 */
const MIN_CUES = 4;

export interface SubtitleLyrics { offsetMs: number; confidence: number; lines: LyricLine[] }

/** 上傳者放的字幕直接採用，時間本來就屬於這支影片，原樣照用。 */
export function subtitleLyrics(vtt: string, seconds: number): SubtitleLyrics | undefined {
  const lines = parseVtt(vtt).map(line => ({ ...line, d: Math.min(line.d!, 600000) }))
    .filter(line => line.t < seconds * 1000).slice(0, 400);
  if (lines.length >= MIN_CUES && validLyrics(lines)) return { offsetMs: 0, confidence: 0, lines };
}
