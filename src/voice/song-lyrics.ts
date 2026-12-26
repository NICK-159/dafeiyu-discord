import { setTimeout as sleep } from "node:timers/promises";
import { toSimplifiedChinese, toTraditionalTaiwan } from "../core/traditional.js";
import { VOCAL_FRAME_MS } from "./vocal-envelope.js";

/**
 * 一句歌詞。t 為這句開始的時間，距時間原點的毫秒數；切片後的第一句可能早於原點而為負數。
 * d 為顯示長度（毫秒），只有字幕來源知道；沒有時由舞台依字數估計。
 */
export interface LyricLine { t: number; text: string; d?: number }

const MAX_LINES = 400, MAX_TEXT = 200, MAX_SHOWN_MS = 600000;
const copy = ({ t, text, d }: LyricLine): LyricLine => d === undefined ? { t, text } : { t, text, d };

/** 與播放緩衝區同壽命。 */
const tracks = new WeakMap<Buffer, LyricLine[]>();

export function validLyrics(lines: unknown): lines is LyricLine[] {
  return Array.isArray(lines) && lines.length > 0 && lines.length <= MAX_LINES && lines.every((line, i) =>
    Number.isInteger(line?.t) && (i === 0 || (line.t >= 0 && line.t > lines[i - 1].t)) &&
    typeof line.text === "string" && line.text.length > 0 && [...line.text].length <= MAX_TEXT &&
    (line.d === undefined || (Number.isInteger(line.d) && line.d > 0 && line.d <= MAX_SHOWN_MS)));
}

export function attachLyrics(pcm: Buffer, lines: LyricLine[]): boolean {
  if (!validLyrics(lines)) return false;
  tracks.set(pcm, lines.map(copy));
  return true;
}

/**
 * 依播放位置切片：回傳從該位置起算的歌詞，時間減去位移。
 * 位置之前的最後一句保留原本起點（t 為負），舞台才能分辨它是剛開始還是早已唱完。
 */
export function lyricsAt(pcm: Buffer, seconds: number): LyricLine[] | undefined {
  const lines = tracks.get(pcm);
  if (!lines) return;
  // 切點與 vocalAt、performanceAt 相同，三條時間軸的原點才一致。
  const offset = Math.floor(Math.max(0, seconds * 1000) / VOCAL_FRAME_MS) * VOCAL_FRAME_MS;
  const next = lines.findIndex(line => line.t > offset);
  const current = Math.max(0, (next < 0 ? lines.length : next) - 1);
  return lines.slice(current).map(line => ({ ...line, t: line.t - offset }));
}

const TIME_TAG = /^\s*\[(\d{1,3}):([0-5]?\d)(?:[.:](\d{1,3}))?\]/;
export const CREDIT = /^\s*(?:(?:作?[詞词]|作?曲|[編编]曲|[製制]作人?|混音|母[帶带]|和[聲声]|[錄录]音|吉他|[貝贝]斯|鼓|[監监][製制]|出品|[發发]行|[統统][籌筹]|OP|SP)(?:\s*[\/&、]\s*(?:作?[詞词]|作?曲|[編编]曲))*|(?:lyrics?|music|composer|arranger|producer)(?:\s+by)?)\s*[:：]/i;
export const KANA = /[\u{3041}-\u{30fa}\u{31f0}-\u{31ff}\u{ff66}-\u{ff9f}]/u;

export function cleanText(text: string) {
  const plain = text
    // 逐字時間標記與 HTML 樣式的標籤。
    .replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, "").replace(/<\/?[a-zA-Z][^<>]*>/g, "")
    .replace(/\t/g, " ").replace(/[\p{Cc}\p{Cs}\u{200b}\u{200e}\u{200f}\u{202a}-\u{202e}\u{2060}-\u{2069}\u{feff}]/gu, "")
    .replace(/\s+/g, " ").trim();
  return [...plain].slice(0, MAX_TEXT).join("").trim();
}

/** 解析 LRC。空行與製作資訊不是唱出來的字，留著會干擾顯示與對齊，一併去除。 */
export function parseLrc(lrc: string): LyricLine[] {
  // LRC 慣例：offset 為正表示歌詞提早出現。
  const shift = Number(/^\s*\[offset:\s*([+-]?\d+)\s*\]/im.exec(lrc)?.[1] ?? 0);
  const found: LyricLine[] = [];
  for (let line of lrc.split(/\r\n?|\n/)) {
    const times: number[] = [];
    for (let tag; (tag = TIME_TAG.exec(line)); line = line.slice(tag[0].length)) {
      times.push(Number(tag[1]) * 60000 + Number(tag[2]) * 1000 + Number((tag[3] ?? "").padEnd(3, "0")));
    }
    const text = cleanText(line);
    if (!times.length || !/[\p{L}\p{N}]/u.test(text) || CREDIT.test(text)) continue;
    for (const time of times) found.push({ t: Math.max(0, time - shift), text });
  }
  // 同一時間的多行多半是翻譯，只留第一行。
  found.sort((a, b) => a.t - b.t);
  const lines = found.filter((line, i) => i === 0 || line.t !== found[i - 1]!.t).slice(0, MAX_LINES);
  return localize(lines);
}

/** 簡體轉臺灣繁體。只要有假名就當日文歌：漢字行本身沒有假名，逐行判斷會把它轉掉。 */
export function localize(lines: LyricLine[]): LyricLine[] {
  if (lines.some(line => KANA.test(line.text))) return lines;
  return lines.map(line => ({ ...line, text: cleanText(toTraditionalTaiwan(line.text)) }));
}

export interface LyricsQuery { track?: string; artist?: string; q?: string }

/** 影片資訊裡能幫忙認歌的欄位。YouTube 只對部分影片提供歌名與歌手，其餘只有頻道名稱。 */
export interface SongMeta { track?: string; artist?: string; channel?: string }

export function songMeta(info: unknown): SongMeta | undefined {
  const data = (info ?? {}) as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value.replace(/\p{C}/gu, "").trim().slice(0, 100) : "";
  // artist 是所有參與者用逗號串起來的字串，歌詞庫多半只登錄主要歌手，優先取清單的第一位。
  const first = (value: unknown) => Array.isArray(value) ? text(value[0]) : "";
  const fields = [
    ["track", text(data.track)],
    ["artist", first(data.artists) || first(data.creators) || text(data.artist) || text(data.creator)],
    ["channel", text(data.channel) || text(data.uploader)],
  ].filter(([, value]) => value);
  if (fields.length) return Object.fromEntries(fields) as SongMeta;
}

const NOISE = /official|video|audio|lyrics?|歌詞|歌词|字幕|官方|完整|高音質|高畫質|\bhd\b|\b4k\b|1080p|\bm\/?v\b|\bpv\b|karaoke|ktv|teaser|動態|动态|首播|cover|翻唱|オリジナル|原創|原创|\boriginal\b|\bdemo\b|^(?:ed|op)$/i;
const NATIVE = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]/u;

/** 中英並列的名稱（夜曲 Nocturne、射手Marksman）只取中日文部分，歌詞庫多半只登錄其中一種。 */
function nativePart(text: string) {
  if (!NATIVE.test(text)) return text;
  const words = text.split(/\s+/).filter(word => NATIVE.test(word)).join(" ") || text;
  return words.replace(/(?<=\p{sc=Han})[A-Za-z]+$/u, "");
}

const tidy = (text: string) => text
  .replace(/〖[^〖〗]*〗|\S*(?:主題曲|主题曲|插曲|片頭曲|片尾曲)\S*/g, " ")
  .replace(/\b(?:feat|ft)\b\.?[^-–—|\/()【】「」《》]*/gi, " ")
  // 翻唱者的名字不是歌名。
  .replace(/\bcover(?:ed)?\s+by\b.*|\sby(?=\p{sc=Han}).*/giu, " ")
  .replace(/official\s*(?:music|lyrics?)?\s*(?:video|audio|mv)?|music\s*video|lyrics?\s*video|\bm\/?v\b|官方(?:完整版|版)?(?:\s*mv)?(?:首播)?|動態歌詞|动态歌词|高畫質|高音質|完整版|完整放映|正式版|現場版|现场版|純享版?|纯享版?|歌詞版?|\bhd\b|\b4k\b/gi, " ")
  .replace(/\bfull\s+(?:song|clip)\b|\bsing\s+along\b|\bwith\s+translation\b|\bcollaboration\b|\blong\s+version\b/gi, " ")
  // 「Live」單獨可能是歌名的一部分，只有接場地或版本時才當現場版標示。
  .replace(/\blive\s+(?:in|at|ver(?:sion)?\b).*/i, " ")
  // 動畫、電影宣傳影片的標示。
  .replace(/\btheme\s+(?:for|of)\b.*|ノンクレジット(?:OP|ED)?(?:映像)?|オープニングムービー|公開記念|\bPV\b|主題歌\s*:?|\b(?:ending|opening)\s*theme\b\s*:?|\b(?:opening|lyric)\s+movie\b/gi, " ")
  .replace(/\bfrom\s+(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]).*/iu, " ")
  .replace(/(?<=\S)\s+[\w-]+\s+records\s*$/i, "")
  .replace(/\s+/g, " ").replace(/^[\s\-–—|\/:,.]+|[\s\-–—|\/:,]+$/g, "");

const bare = (value: string) => tidy(value
  .replace(/【[^【】]*】|\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}/g, " ")
  .replace(/[「」『』《》〈〉【】“”"]/g, " "));

// 中日文之間的連字號沒有空白也是分隔；英文的連字號（Roll-Cigg）不是。
const SEPARATOR = /\s+[-|\/]\s*|\s*[-|\/]\s+|[|\/–—]|(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])-(?=\p{L})|(?<=\p{L})-(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])/u;
const split = (text: string) => text.split(SEPARATOR).map(tidy).filter(Boolean);

/** 引號裡是一整句話（多半是歌詞摘句），不是歌名。 */
function sentence(text: string) {
  const native = [...text].filter(char => NATIVE.test(char)).length;
  return native > 12 || (native >= 8 && /[,。!?、…]/.test(text)) || text.length > 60;
}

const QUOTED = /[「『《〈【“"]([^「」『』《》〈〉【】“”"]+)[」』》〉】”"]/g;

/** 找出框住歌名的引號。回傳的 text 已去掉作品名稱與只是裝飾的引號，供分隔符號拆解。 */
function quotedTitle(title: string) {
  let text = title
    // 前後有空白的單引號才是引號，I'm 之類的撇號不動。
    .replace(/(?<=^|\s)['‘]([^'‘’]+)['’](?=\s|$)/g, "「$1」")
    // 動畫、電影名稱常比歌名先出現在引號裡。
    .replace(/(?:(?:TV)?アニメ|劇場版|映画|ドラマ|ゲーム)\s*(?:「[^「」]*」|『[^『』]*』|《[^《》]*》)/g, " ");
  // 開頭的【】是分類、頻道或歌手標籤，後面還有字時不當歌名。
  const lead = /^\s*【([^【】]*)】(.*)$/s.exec(text);
  let tag: string | undefined;
  if (lead && bare(lead[2]!)) {
    if (!NOISE.test(lead[1]!)) tag = tidy(lead[1]!);
    text = lead[2]!;
  }
  // 括號裡的引號多半是附註（手遊主題曲之類）。
  const outside = text.replace(/\([^()]*\)/g, part => " ".repeat(part.length));
  for (const match of outside.matchAll(QUOTED)) {
    const name = match[1]!, end = match.index + match[0].length;
    if (NOISE.test(name)) continue;
    const before = text.slice(0, match.index).split(/[|\/]/).at(-1)!;
    // 前面已經是「歌手 - 歌名」、引號又在最後，裡面多半是摘句或宣傳詞。
    if (sentence(nativePart(tidy(name))) || (split(bare(before)).length > 1 && !bare(text.slice(end)))) {
      text = text.slice(0, match.index) + " " + text.slice(end);
      return { text, tag };
    }
    return { text, tag, name, before };
  }
  return { text, tag };
}

/** 頻道名稱去掉官方字樣後當歌手線索。 */
const channelArtist = (channel: string) => nativePart(tidy(channel.normalize("NFKC").split(/[|\/]/)[0]!
  .replace(/-\s*Topic\s*$|VEVO\s*$|\b(?:official|channel)\b|官方(?:專屬)?(?:頻道|频道)?|公式|チャンネル|^\s*release\s*$/gi, " ")));

/** 同一查詢的另一種字形。日文漢字轉了反而查不到，含假名的不動。 */
function otherScript(query: LyricsQuery): LyricsQuery | undefined {
  if (Object.values(query).some(value => KANA.test(value))) return;
  for (const convert of [toSimplifiedChinese, toTraditionalTaiwan]) {
    const other = Object.fromEntries(Object.entries(query).map(([name, value]) => [name, convert(value)]));
    if (JSON.stringify(other) !== JSON.stringify(query)) return other;
  }
}

// 歌詞庫是公益服務，每首歌的請求數要有上限。
const MAX_PLAIN = 6, MAX_QUERIES = 8;

/** 影片標題與影片資訊清成查詢，依把握程度排序。 */
export function lyricsQueries(title: string, meta?: SongMeta): LyricsQuery[] {
  const normalized = title.normalize("NFKC").replace(/#[^\s#]+|[\p{Extended_Pictographic}\u{fe0f}\u{fffc}]/gu, " ");
  const { text, tag, name, before } = quotedTitle(normalized);
  const queries: LyricsQuery[] = [];
  // 「八方來財·因果」這類副題，歌詞庫多半只登錄主歌名。
  const mainTitle = (track: string) => /^(\p{sc=Han}{2,})·/u.exec(track)?.[1];
  const pair = (track: string, artist: string) => {
    if (track && artist) queries.push({ track, artist });
  };
  const listed = meta?.track ? bare(meta.track) : "";
  if (listed) pair(listed, meta?.artist ?? channelArtist(meta?.channel ?? ""));
  const track = name ? nativePart(tidy(name)) : "";
  if (track) {
    pair(track, nativePart(bare(before!)));
    queries.push({ track });
  }
  const whole = bare(text);
  const parts = split(whole);
  // 翻唱常寫成「歌名 / 翻唱者」。
  const likely = parts.length > 1 ? nativePart(parts[whole.includes("/") ? 0 : 1]!) : "";
  if (parts.length > 1) {
    const [first, second] = [nativePart(parts[0]!), nativePart(parts[1]!)];
    pair(second, first);
    pair(first, second);
  } else {
    // 沒有分隔符號的華語寫法：「歌手 Artist 歌名 Title」或「歌手 歌名」。
    const spaced = /^(\p{sc=Han}{2,}) [A-Za-z' ]+ (\p{sc=Han}{2,}) [A-Za-z' ]+$/u.exec(whole) ??
      /^(\p{sc=Han}{2,4}) (\p{sc=Han}{2,})$/u.exec(whole);
    if (spaced) pair(spaced[2]!, spaced[1]!);
  }
  // 開頭標籤常是歌手（【AKASAKI】Bunny Girl）。
  if (tag) pair(track || likely || nativePart(whole), tag);
  const uploader = meta?.channel ? channelArtist(meta.channel) : "";
  pair(track || likely || nativePart(whole), uploader);
  if (whole) queries.push({ q: whole });
  // 帶歌手查不到時只用歌名再試。
  if (listed) queries.push({ track: listed });
  if (likely) queries.push({ track: mainTitle(likely) ?? likely });
  const seen = new Set<string>();
  const fresh = (query: LyricsQuery) => {
    const id = JSON.stringify(query).toLowerCase();
    return !seen.has(id) && !!seen.add(id);
  };
  const plain = queries.filter(query => Object.values(query).every(Boolean) && fresh(query)).slice(0, MAX_PLAIN);
  // 華語歌多登錄簡體。原字形全部查完才換字形，多數歌用不到。
  const converted = plain.flatMap(query => otherScript(query) ?? []).filter(fresh);
  return [...plain, ...converted].slice(0, MAX_QUERIES);
}

interface Candidate { id: number; track: string; artist: string; duration: number; synced: string }

// 只用於比對：繁簡、全半形、大小寫與標點的差異不算不同。
const spaced = (text: string) => toSimplifiedChinese(text.normalize("NFKC")).toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const fold = (text: string) => spaced(text).replace(/ /g, "");
/** 影片標示用的字，當成歌名會比中一堆不相干的歌。 */
const NOT_A_TITLE = new Set(["ed", "op", "mv", "pv", "live", "official", "video", "music"]);

/** 只留有同步歌詞、歌名出現在標題或影片資訊裡、長度夠接近的候選；歌手相符者優先，其次比長度。 */
export function lyricsCandidates(records: unknown, title: string, seconds: number, tolerance: number,
  meta?: SongMeta): Candidate[] {
  if (!Array.isArray(records)) return [];
  // 歌名只能出自標題或影片標的歌名；頻道與歌手名只用來排序，否則和歌手同名的曲子也會算數。
  const mentions = (...texts: (string | undefined)[]) => {
    const text = texts.filter(Boolean).join(" | ");
    const words = " " + spaced(text) + " ", joined = fold(text);
    return (name: string) => {
      const main = name.replace(/\([^()]*\)|（[^（）]*）|\[[^[\]]*\]|【[^【】]*】/g, " ").trim();
      return [main, nativePart(main)].map(spaced).some(key => {
        if (NOT_A_TITLE.has(key)) return false;
        // 英文要整個詞相符，否則 Ed、Air 這類短歌名會比中其他單字的一部分。
        if (/^[a-z0-9 ]+$/.test(key)) return words.includes(" " + key + " ");
        const packed = key.replace(/ /g, "");
        return packed.length > 1 ? joined.includes(packed) : packed === joined;
      });
    };
  };
  const isTitle = mentions(title, meta?.track), isArtist = mentions(title, meta?.artist, meta?.channel);
  return records.flatMap(record => {
    const { id, trackName, artistName, duration, syncedLyrics, instrumental } = record ?? {};
    if (instrumental || typeof syncedLyrics !== "string" || !syncedLyrics || typeof trackName !== "string" ||
        typeof duration !== "number" || !(Math.abs(duration - seconds) <= tolerance) || !isTitle(trackName)) return [];
    return [{ id: Number(id), track: trackName, artist: String(artistName ?? ""), duration, synced: syncedLyrics }];
  }).sort((a, b) => Number(isArtist(b.artist)) - Number(isArtist(a.artist)) ||
    Math.abs(a.duration - seconds) - Math.abs(b.duration - seconds));
}

export interface Alignment { offsetMs: number; confidence: number }

const SEARCH_FRAMES = 20000 / VOCAL_FRAME_MS;
// 少於這個句數時，任何位移都可能碰巧對上。
export const MIN_LINES = 8;
const MIN_CONFIDENCE = 0.25, MIN_HITS = 0.35, MIN_HALF_HITS = 0.25;

/** 每格是否有人聲。門檻隨整首的響度走。 */
export function voicedFrames(levels: Float32Array) {
  const sorted = Float32Array.from(levels).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  return Array.from(levels, value => loud > 0 && value > loud * 0.12);
}

/** 人聲由靜到響的位置（樂句起點），major 為長間奏之後的起點。 */
function vocalOnsets(levels: Float32Array) {
  const voiced = voicedFrames(levels);
  const onsets: number[] = [], major: number[] = [];
  let quiet = 1000;
  for (let i = 0; i < voiced.length; i++) {
    if (!voiced[i]) { quiet++; continue; }
    // 前面至少靜 250 ms、之後持續 150 ms，避開氣音與單格雜訊。
    if (quiet >= 5 && voiced[i + 1] && voiced[i + 2]) {
      onsets.push(i);
      if (quiet >= 30) major.push(i);
    }
    quiet = 0;
  }
  return { voiced, onsets, major };
}

/** 每格到最近標記的吻合度：100 ms 內滿分，600 ms 外為零。 */
function nearness(marks: number[], length: number) {
  const out = new Float32Array(length);
  for (const mark of marks) {
    for (let d = -12; d <= 12; d++) {
      const i = mark + d;
      if (i >= 0 && i < length) out[i] = Math.max(out[i]!, Math.min(1, (12 - Math.abs(d)) / 10));
    }
  }
  return out;
}

/** 各種位移的分數。獨立匯出供調整門檻時檢視。 */
export function scoreOffsets(times: number[], levels: Float32Array) {
  const length = levels.length;
  const starts = times.map(t => Math.round(t / VOCAL_FRAME_MS));
  const { voiced, onsets, major } = vocalOnsets(levels);
  if (onsets.length < 4) return;
  const onsetNear = nearness(onsets, length);
  const lineNear = nearness(starts, starts.reduce((max, start) => Math.max(max, start), 0) + 13);
  const sung = new Float32Array(length + 1);
  for (let i = 0; i < length; i++) sung[i + 1] = sung[i]! + Number(voiced[i]);
  const hits = (offset: number, from = 0, to = starts.length) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += onsetNear[starts[i]! + offset] ?? 0;
    return sum / (to - from);
  };
  const scores = new Float64Array(SEARCH_FRAMES * 2 + 1);
  for (let offset = -SEARCH_FRAMES; offset <= SEARCH_FRAMES; offset++) {
    let after = 0, entries = 0;
    for (const start of starts) {
      const at = Math.min(length, Math.max(0, start + offset)), end = Math.min(length, Math.max(0, start + offset + 20));
      after += (sung[end]! - sung[at]!) / 20;
    }
    for (const onset of major) entries += lineNear[onset - offset] ?? 0;
    scores[offset + SEARCH_FRAMES] = 0.5 * hits(offset) +
      0.25 * (major.length ? entries / major.length : 0) + 0.25 * after / starts.length;
  }
  return { scores, hits };
}

/**
 * 在 ±20 秒內找整體位移，讓歌詞起點最貼近人聲樂句起點。對不上時回傳 undefined。
 * limitMs 給時間本來就對著這份音訊的來源（影片字幕）：只在這個範圍內取位移，可信度仍與全部位移比較。
 * 分數由三項組成：句首落在樂句起點、長間奏後的起點有歌詞、句首之後確實有人聲。
 * 任意位移都能拿到一些分數，因此可信度是最佳分數高出中位數（碰運氣水準）多少。
 */
export function alignLyrics(times: number[], levels: Float32Array, limitMs?: number): Alignment | undefined {
  if (times.length < MIN_LINES || !levels.length) return;
  const scored = scoreOffsets(times, levels);
  if (!scored) return;
  const { scores, hits } = scored;
  const median = Float64Array.from(scores).sort()[SEARCH_FRAMES]!;
  let best = 0, near = SEARCH_FRAMES;
  for (let i = 1; i < scores.length; i++) if (scores[i]! > scores[best]!) best = i;
  // 規律的曲子平移一整句也會高分。影片版多半只差一點前奏，分數相近時取靠近原位的。
  const reach = limitMs === undefined ? 30 : Math.floor(limitMs / VOCAL_FRAME_MS);
  for (let i = SEARCH_FRAMES - reach; i <= SEARCH_FRAMES + reach; i++) if (scores[i]! > scores[near]!) near = i;
  if (limitMs !== undefined) {
    // 別處明顯更吻合，代表範圍內的分數只是碰巧。
    if (scores[near]! < scores[best]! - 0.05) return;
    best = near;
  } else if (scores[near]! >= scores[best]! - 0.03) best = near;
  else {
    // 遠處的位移必須明顯勝過其他位置，兩個差不多高的峰代表分不出來。
    const rival = scores.reduce((max, score, i) => Math.abs(i - best) > 30 && score > max ? score : max, 0);
    if (scores[best]! - rival < 0.02) return;
  }
  const offset = best - SEARCH_FRAMES;
  const confidence = (scores[best]! - median) / (1 - median);
  const half = Math.floor(times.length / 2);
  // 前後半都要對得上：中段多一節或少一節的版本只有一半會準。
  if (!(confidence >= MIN_CONFIDENCE) || hits(offset) < MIN_HITS ||
      Math.min(hits(offset, 0, half), hits(offset, half)) < MIN_HALF_HITS) return;
  return { offsetMs: offset * VOCAL_FRAME_MS, confidence: Math.round(confidence * 1000) / 1000 };
}

/** 位移多半來自多出的前奏，不該遠超過兩個版本的長度差；超出多半是錯開了一整句。 */
export function plausibleOffset(offsetMs: number, longerSeconds: number) {
  return offsetMs >= (Math.min(0, longerSeconds) - 6) * 1000 && offsetMs <= (Math.max(0, longerSeconds) + 6) * 1000;
}

export interface FoundLyrics { id: number; offsetMs: number; confidence: number; lines: LyricLine[] }

/** 對方要求稍後再試。 */
export class LyricsBusy extends Error {
  constructor(readonly retryMs: number) { super("歌詞庫限流"); }
}

// 只報用戶端名稱與版本，不帶任何使用者或專案資訊。
const USER_AGENT = "SongLyricsClient/1.0";

/**
 * 到 LRCLIB 查同步歌詞。查無合適結果回傳 undefined；連線、限流或伺服器錯誤往外拋。
 * 沒有人聲音量檔時無法校正，只接受長度幾乎相同的版本。
 */
export async function findLyrics(title: string, seconds: number, levels: Float32Array | undefined,
  signal: AbortSignal, request: typeof fetch = fetch, meta?: SongMeta): Promise<FoundLyrics | undefined> {
  const tried = new Set<string>();
  for (const [i, query] of lyricsQueries(title, meta).entries()) {
    // 文件要求請求循序並稍微間隔。
    if (i) await sleep(300, undefined, { signal });
    const url = new URL("https://lrclib.net/api/search");
    for (const [name, value] of [["track_name", query.track], ["artist_name", query.artist], ["q", query.q]] as const) {
      if (value) url.searchParams.set(name, value.slice(0, 100));
    }
    const response = await request(url, {
      headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 429 || response.status === 503) {
      throw new LyricsBusy((Number(response.headers.get("retry-after")) || 60) * 1000);
    }
    if (!response.ok) throw new Error("歌詞庫回應 " + response.status);
    const candidates = lyricsCandidates(await response.json(), title, seconds, levels ? 30 : 2, meta);
    let found: FoundLyrics | undefined;
    // 全部比過再取最高分：只看前幾筆時，錯開一句的版本可能剛好過關。
    for (const candidate of candidates) {
      if (tried.has(candidate.synced)) continue;
      tried.add(candidate.synced);
      // 開頭常有一行「歌手 - 歌名」，不是唱出來的字。
      const parsed = parseLrc(candidate.synced).filter(line => !(line.t < 5000 &&
        fold(line.text).includes(fold(candidate.track)) && fold(line.text).includes(fold(candidate.artist))));
      const alignment = levels ? alignLyrics(parsed.map(line => line.t), levels)
        : parsed.length >= MIN_LINES ? { offsetMs: 0, confidence: 0 } : undefined;
      if (!alignment || (found && alignment.confidence <= found.confidence) ||
          (levels && !plausibleOffset(alignment.offsetMs, seconds - candidate.duration))) continue;
      const lines = parsed.map(({ t, text }) => ({ t: t + alignment.offsetMs, text }))
        .filter(line => line.t >= 0 && line.t < seconds * 1000);
      if (validLyrics(lines)) found = { id: candidate.id, ...alignment, lines };
    }
    if (found) return found;
  }
}

/** 查不到的紀錄在這段期間內不重查。 */
export const LYRICS_RETRY_MS = 7 * 24 * 60 * 60 * 1000;

export interface LyricsRecord {
  lines?: LyricLine[];
  /** 查詢時間。 */
  checkedAt?: number;
  /** 影片字幕已有定論（用了、沒有或不合格），不再向 YouTube 要。 */
  subtitlesChecked?: boolean;
}

/** 快取檔內容。回傳 undefined 代表需要查詢。 */
export function readLyricsRecord(json: string, now = Date.now()): LyricsRecord | undefined {
  try {
    const data = JSON.parse(json);
    if (data?.version !== 1) return;
    const subtitlesChecked = data.source === "youtube" || data.subtitlesChecked === true;
    if (validLyrics(data.lines)) return { lines: data.lines, checkedAt: data.checkedAt, subtitlesChecked };
    if (data.lines === undefined && now - data.checkedAt < LYRICS_RETRY_MS) {
      return { checkedAt: data.checkedAt, subtitlesChecked };
    }
  } catch {
    return;
  }
}

export function lyricsRecord(found: Omit<FoundLyrics, "id"> & { id?: number } | undefined, now = Date.now(),
  { source = "lrclib", subtitlesChecked }: { source?: "lrclib" | "youtube"; subtitlesChecked?: boolean } = {}) {
  return JSON.stringify({ version: 1, source, checkedAt: now, subtitlesChecked, ...found });
}
