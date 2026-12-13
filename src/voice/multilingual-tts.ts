import { Converter, type ConverterFunction } from "opencc-js/t2cn";
import {
  SPEECH_EMOTION_RESET_NAME,
  hasSpeechLanguageTags,
  parseSpeechLanguageTags,
  scanSpeechEmotionTags,
  stripSpeechEmotionTags,
  type SpeechLanguageTag,
} from "../core/text.js";
import { PCM_BYTES_PER_SECOND } from "./voice.js";

export type TtsLanguage = SpeechLanguageTag;

/** 注入給主模型的語音多語標記指引（僅在 TTS Provider 宣告 speechLangTags 時附於語音請求，解析後系統自動剝除絕不外露）。 */
export const SPEECH_LANG_TAG_PROMPT_SECTION = [
  "【語音多語標記規則（系統解析後自動隱藏，聽眾與字幕都看不到標籤）】",
  "- 純中文回覆請照常寫，完全不要加任何標籤。",
  "- 只要回覆裡實際出現日文或英文句子／詞彙，請用對應標籤包住：",
  "  - 日文用 [ja]...[/ja]，例如：會一些啦，像是[ja]こんにちは[/ja]、[ja]ありがとう[/ja]都可以。或 [ja]短い日常会話はバッチリですよ！[/ja]",
  "  - 英文句子或長片語用 [en]...[/en]，例如：[en]Nice to meet you![/en]（常見短縮寫如 API、Discord、RTX 4070 Ti 不必包）。",
  "- 不要使用其他標籤，也不要巢狀包覆。",
].join("\n");

/**
 * 注入給主模型的語音語氣標記指引（僅在 TTS Provider 宣告 speechEmotions 且清單非空時附於語音請求）。
 * 只列出實際可用的情緒；同一份清單永遠產生同一段文字，可安全放在 system prompt 的固定段落。
 * 清單為空時回傳 undefined（不附任何指引）。
 */
export function buildSpeechEmotionPromptSection(emotions: readonly string[]): string | undefined {
  const names = emotions.map((name) => name.trim()).filter(Boolean);
  if (names.length === 0) return undefined;
  const tags = names.map((name) => `[tone:${name}]`).join("、");
  const first = names[0]!;
  return [
    "【語音語氣標記規則（系統解析後自動隱藏，聽眾與字幕都看不到標籤）】",
    "- 不加標記時用的是你的預設語氣。沒有明顯情緒的句子（一般聊天、回答問題、開玩笑、吐槽、鬥嘴）都不要加語氣標記；大多數回覆應該完全沒有語氣標記。",
    `- 只有當某一句話的情緒明顯是下列其中一種時，才在那句話的最前面加上對應標記：${tags}。`,
    `- 標記從它所在的那一句開始生效，持續到下一個語氣標記或回覆結束；情緒過了、要回到預設語氣時寫 [tone:${SPEECH_EMOTION_RESET_NAME}]。`,
    `- 格式範例：[tone:${first}]第一句話。[tone:${SPEECH_EMOTION_RESET_NAME}]第二句話。`,
    ...(names.includes("生氣") ? ["- 真的被糾纏到發火時才用 [tone:生氣]，心情標記無法切換聲線。對方道歉或換人就恢復自然語氣。"] : []),
    "- 語氣要符合那句話實際的內容，不要為了有變化而加，也不要整段回覆都用同一種強烈語氣（例如每句都生氣）。",
    "- 只能使用上面列出的名稱，不要自創其他名稱；語氣標記可以和其他標記並用，放在那句話的最前面即可。",
  ].join("\n");
}

export interface LanguagePitchMap {
  zh: number;
  en: number;
  ja: number;
}

/**
 * B 版基準音高：以「預設參考音訊」量測而得（zh=0、en=+4、ja=+6）。
 * RVC 音高偏移與 Fish Speech 的參考音訊綁定：參考音訊的基頻不同，Fish 輸出的基頻就不同，
 * 因此某語言改用專屬參考（TTS_FISH_REF_AUDIO_<語言>）時，該語言的 TTS_FISH_PITCH_* 必須重新量測，不能沿用這組數值。
 */
export const DEFAULT_B_VERSION_PITCH_MAP: LanguagePitchMap = {
  zh: 0,
  en: 4,
  ja: 6,
};

export interface MultilingualTtsSegment {
  lang: TtsLanguage;
  /** 保留給日誌與除錯的原始分段文字（維持原文）。 */
  originalText: string;
  /** 實際送進 Fish Speech 的文字（僅中文段正規化為簡體，並可選擇套用台灣語氣詞換字；不改動聊天顯示文字）。 */
  ttsText: string;
  /** 本段交給 RVC 的半音偏移量（B 版基準 zh=0, en=+4, ja=+6 僅適用預設參考音訊；換參考須重新量測）。 */
  pitchSemitones: number;
}

let cachedT2Cn: ConverterFunction | null = null;

/** 僅在送進 Fish Speech 中文段與參考逐字稿時，將台灣繁體正規化為簡體（保留英文與數字原樣）。 */
export function toSimplifiedChinese(text: string): string {
  if (!text) return text;
  if (!cachedT2Cn) {
    cachedT2Cn = Converter({ from: "tw", to: "cn" });
  }
  return cachedT2Cn(text);
}

const LUO_PARTICLE_CHARS = "啰囉喽嘍";
/** 「啰／喽」後面若接這些語氣詞（含疊字的啰／喽本身），仍視為語氣詞位置（例如「好啰喔」「好啰啰」）。 */
const PARTICLE_FOLLOWER_CHARS = `哦喔啦吧呢嘛呀啊耶欸诶哟唷${LUO_PARTICLE_CHARS}`;
const LUO_BOUNDARY_RE = /[\s\p{P}\p{S}]/u;

/**
 * 台灣語氣詞換字（只用在送進 Fish Speech 的中文段文字，以繁轉簡之後的簡體字為鍵）：
 * - 喔→哦、欸→诶：一律替換。
 * - 啰→咯、喽→咯：只在語氣詞位置替換（其後為字串結尾、標點、空白或其他語氣詞）；
 *   疊字（「好啰啰」）整串一起換；「來囉來囉」這種夾在句中的不處理。
 *   「哈啰」「啰嗦」「啰唆」「啰啰嗦嗦」「喽啰」等詞彙內的字一律不換；
 *   但「哈哈啰」的「啰」是笑聲後的語氣詞，照換。
 * 純函式；不得用於分段前的原文（會影響語系判定）、字幕、聊天文字或參考逐字稿。
 */
export function swapTaiwanParticles(text: string): string {
  if (!text) return text;
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === "喔") {
      out.push("哦");
      continue;
    }
    if (ch === "欸") {
      out.push("诶");
      continue;
    }
    if (!LUO_PARTICLE_CHARS.includes(ch)) {
      out.push(ch);
      continue;
    }
    const prev = i > 0 ? chars[i - 1]! : "";
    const prevPrev = i > 1 ? chars[i - 2]! : "";
    const next = i + 1 < chars.length ? chars[i + 1]! : "";
    // 疊字（啰啰…）之後第一個不是啰／喽的字：用來辨識「啰啰嗦嗦」這類詞彙
    let runEnd = i + 1;
    while (runEnd < chars.length && LUO_PARTICLE_CHARS.includes(chars[runEnd]!)) runEnd += 1;
    const afterRun = runEnd < chars.length ? chars[runEnd]! : "";
    const isLou = ch === "喽" || ch === "嘍";
    const inWord =
      (prev === "哈" && prevPrev !== "哈") || // 哈啰（「哈哈啰」是笑聲＋語氣詞，不算）
      afterRun === "嗦" ||
      afterRun === "唆" || // 啰嗦／啰唆／啰啰嗦嗦
      (isLou && (next === "啰" || next === "囉")) || // 喽啰（前字）
      (!isLou && (prev === "喽" || prev === "嘍")); // 喽啰（後字）
    const atParticlePosition =
      next === "" || LUO_BOUNDARY_RE.test(next) || PARTICLE_FOLLOWER_CHARS.includes(next);
    out.push(!inWord && atParticlePosition ? "咯" : ch);
  }
  return out.join("");
}

export interface SegmentMultilingualTtsOptions {
  /** 是否對中文段的 ttsText 套用台灣語氣詞換字（預設關閉）。 */
  taiwanParticles?: boolean;
  /**
   * 是否把中文段的 ttsText 轉成簡體（預設開啟，Fish Speech 需要）。
   * 關閉時中文段的 ttsText 與 originalText 相同，供自帶繁轉簡文字前端的引擎（GPT-SoVITS）使用。
   */
  simplifyChinese?: boolean;
}

const KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const CJK_RE = /[\u4E00-\u9FFF]/;
const LATIN_RE = /[A-Za-z]/;
const SPEAKABLE_RE = /[\p{L}\p{N}]/u;

/**
 * 純中文語氣詞、代詞與簡體專屬字（排除「會／學／國／對／裏／個」等日文常用或舊字體漢字，
 * 避免日文句出現「裏話」「短い日常會話はバッチリですよ！」時被誤切回中文）。
 */
const CHINESE_ONLY_CHAR_RE =
  /[這这沒没們们裡麼么怎哪嗎吗呢啦喔哦嘛囉啰咧啥咱很跟吧啊幫帮为还个该刚换认]/;

/** 明確屬於中文語境的詞彙（出現在含假名的句子內時，代表該句以中文為主、夾雜引用日文）。 */
const CHINESE_EMBED_HINT_RE =
  /(像是|比如|例如|叫做|就是|都可以|都行|都能|都好|之類|这类|的意思|可以說|可以说|打招呼|日文的|日文是|日文叫|說日文|讲日文|講日文|中文的|中文是|中文叫|說中文|講中文|還有|还有|或者|或是|以及|這個|这个|這些|这些|這種|这种|這樣|这样)/;

/** 中文句內緊接在未加引號日文之前的常見中文引導詞（用於切分「或者今日はいい天気ですね」這類含漢字日文）。 */
const CHINESE_INTRODUCER_RE =
  /^(.*?(?:像是|比如說|比如|例如說|例如|叫做|就是說|就是|可以說|可以说|或者|或是|還有|还有|以及|中文是|日文是|日語是|日语是|代表))([\s\S]+)$/;

/** 緊跟在日文後的常見中文結尾詞（用於切分「今日はいい天気ですね喔！」或「ありがとう都可以。」）。 */
const CHINESE_TRAILER_RE =
  /^([\s\S]*[\u3040-\u309F\u30A0-\u30FFー])((?:都可以|都行|都能|都好|之類的|之類|这类|等等|的意思|喔|哦|啦|嗎|吗|呢|吧|呀|嘛|啊)[。！？!?～~]*)$/;

function hasChineseMatrixSignal(text: string): boolean {
  return CHINESE_ONLY_CHAR_RE.test(text) || CHINESE_EMBED_HINT_RE.test(text);
}

/**
 * 拆開「中文為主體、句內無空白直接夾雜日文假名」的子句
 * （例如「像是こんにちは、」「ありがとう都可以。」「日文的『今日はいい天気ですね』就是…」），
 * 避免中文與日文黏在同一段送進 Fish Speech 導致語系混亂。
 */
function splitChineseMatrixWithKana(clause: string): RawPiece[] {
  const pieces: RawPiece[] = [];
  const pushNonKana = (text: string): void => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!SPEAKABLE_RE.test(trimmed)) {
      pieces.push({ lang: "neutral", text: trimmed });
      return;
    }
    const lang = detectSegmentLanguage(trimmed);
    if (lang === "zh") {
      pieces.push(...splitEmbeddedLongEnglish(trimmed, "zh"));
    } else {
      pieces.push({ lang, text: trimmed });
    }
  };

  // 先處理引號包裹的日文片語（允許含日文漢字，例如「今日はいい天気ですね」）
  const quoteRe = /([「『"“])([^「」『』"“”]+)([」』"”])/g;
  const splitUnquoted = (fragment: string): void => {
    // 若符合「中文引導詞 + 完整日文（含漢字與假名）+ 選填中文結尾」，整段保留日文漢字不拆碎
    let working = fragment;
    let trailerText = "";
    const trailerMatch = CHINESE_TRAILER_RE.exec(working);
    if (trailerMatch && trailerMatch[1] && trailerMatch[2]) {
      working = trailerMatch[1];
      trailerText = trailerMatch[2];
    }

    const introMatch = CHINESE_INTRODUCER_RE.exec(working);
    if (introMatch && introMatch[1] && introMatch[2]) {
      const prefix = introMatch[1];
      const afterIntro = introMatch[2].trim();
      if (KANA_RE.test(afterIntro) && !hasChineseMatrixSignal(afterIntro)) {
        pushNonKana(prefix);
        pieces.push({ lang: "ja", text: afterIntro });
        if (trailerText) pushNonKana(trailerText);
        return;
      }
    }

    // 整個未加引號區塊若已無中文訊號但含假名（例如剝掉中文結尾後的「今日はいい天気ですね」），整段視為日文
    if (KANA_RE.test(working) && !hasChineseMatrixSignal(working)) {
      const cleaned = working.trim();
      if (cleaned) pieces.push({ lang: "ja", text: cleaned });
      if (trailerText) pushNonKana(trailerText);
      return;
    }

    const kanaRunRe = /[\u3040-\u309F\u30A0-\u30FFー]+(?:[、・\s]+[\u3040-\u309F\u30A0-\u30FFー]+)*/g;
    let cursor = 0;
    for (const match of working.matchAll(kanaRunRe)) {
      const idx = match.index ?? 0;
      const before = working.slice(cursor, idx);
      if (before) pushNonKana(before);
      const jaRun = match[0].trim();
      if (jaRun) pieces.push({ lang: "ja", text: jaRun });
      cursor = idx + match[0].length;
    }
    const rest = working.slice(cursor);
    if (rest) pushNonKana(rest);
    if (trailerText) pushNonKana(trailerText);
  };

  let cursor = 0;
  for (const match of clause.matchAll(quoteRe)) {
    const inner = match[2] ?? "";
    if (!KANA_RE.test(inner) || CHINESE_ONLY_CHAR_RE.test(inner)) continue;
    const idx = match.index ?? 0;
    const before = clause.slice(cursor, idx);
    if (before) splitUnquoted(before);
    const cleanedInner = inner.trim();
    if (cleanedInner) pieces.push({ lang: "ja", text: cleanedInner });
    cursor = idx + match[0].length;
  }

  const tail = clause.slice(cursor);
  if (tail) splitUnquoted(tail);
  return pieces;
}

/** 判定單一段落的主要語系（含假名即判定為日文，含漢字無假名為中文，含拉丁字母為英文）。 */
export function detectSegmentLanguage(text: string): TtsLanguage | "neutral" {
  if (KANA_RE.test(text)) return "ja";
  if (CJK_RE.test(text)) return "zh";
  if (LATIN_RE.test(text)) return "en";
  return "neutral";
}

function countEnglishWords(fragment: string): number {
  const matches = fragment.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g);
  return matches ? matches.length : 0;
}

interface RawPiece {
  lang: TtsLanguage | "neutral";
  text: string;
}

/**
 * 在包含中文或日文的子句內，僅於出現明顯獨立英文片語（>= 3 個英文單字）時切出英文段；
 * 短英文縮寫、型號、專名與數字（例如 API、Node.js、RTX 4070 Ti、Discord）保留在原段中不切碎。
 */
function splitEmbeddedLongEnglish(clause: string, baseLang: "zh" | "ja"): RawPiece[] {
  const latinSpanRe = /[A-Za-z][A-Za-z0-9'’._:+/,-]*(?:\s+[A-Za-z0-9][A-Za-z0-9'’._:+/,-]*)*/g;
  const pieces: RawPiece[] = [];
  let cursor = 0;

  for (const match of clause.matchAll(latinSpanRe)) {
    const span = match[0];
    const idx = match.index ?? 0;
    if (countEnglishWords(span) < 3) continue;

    const before = clause.slice(cursor, idx).trim();
    if (before) pieces.push({ lang: baseLang, text: before });
    pieces.push({ lang: "en", text: span.trim() });
    cursor = idx + span.length;
  }

  if (pieces.length === 0) {
    return [{ lang: baseLang, text: clause }];
  }
  const rest = clause.slice(cursor).trim();
  if (rest) pieces.push({ lang: baseLang, text: rest });
  return pieces;
}

/**
 * 處理沒有標點但以空白隔開的「中文 + 日文」混合子句（例如「早安 おはようございます」），
 * 以及中文句內無空白直接夾雜日文假名（例如「像是こんにちは、ありがとう都可以。」），
 * 同時避免拆開合法的日文漢字假名詞（例如「今日はいい天気ですね」）。
 */
function splitMixedClause(clause: string, chineseMatrixContext: boolean = false): RawPiece[] {
  const lang = detectSegmentLanguage(clause);
  if (lang === "en" || lang === "neutral") {
    return [{ lang, text: clause }];
  }
  if (lang === "zh") {
    return splitEmbeddedLongEnglish(clause, "zh");
  }

  // 含假名：若內部以空白切成多塊且前／後塊為純漢字不含假名，則依空白分開各塊語系。
  if (/\s+/.test(clause)) {
    const tokens = clause.split(/\s+/).filter(Boolean);
    const hasNonJaBlock = tokens.some((tok) => {
      const l = detectSegmentLanguage(tok);
      return l === "zh" || (l === "en" && countEnglishWords(tok) >= 1);
    });
    if (hasNonJaBlock) {
      const pieces: RawPiece[] = [];
      for (const tok of tokens) {
        const tl = detectSegmentLanguage(tok);
        if (tl === "ja" && CJK_RE.test(tok) && (chineseMatrixContext || hasChineseMatrixSignal(tok))) {
          pieces.push(...splitChineseMatrixWithKana(tok));
        } else {
          pieces.push({ lang: tl, text: tok });
        }
      }
      // 把短於 3 字且被日文包夾的英文單字併回日文，但完整英文句保留 en
      const merged: RawPiece[] = [];
      let i = 0;
      while (i < pieces.length) {
        const cur = pieces[i]!;
        if (cur.lang === "en") {
          const enRun: string[] = [cur.text];
          let j = i + 1;
          while (j < pieces.length && (pieces[j]!.lang === "en" || pieces[j]!.lang === "neutral")) {
            enRun.push(pieces[j]!.text);
            j += 1;
          }
          const joinedEn = enRun.join(" ");
          const prev = merged[merged.length - 1];
          const next = pieces[j];
          const isShortEmbedded =
            countEnglishWords(joinedEn) < 3 && prev?.lang === "ja" && next?.lang === "ja";
          if (isShortEmbedded) {
            prev.text = `${prev.text} ${joinedEn}`;
          } else {
            merged.push({ lang: "en", text: joinedEn });
          }
          i = j;
          continue;
        }
        if (cur.lang === "ja" && merged[merged.length - 1]?.lang === "ja") {
          merged[merged.length - 1]!.text = `${merged[merged.length - 1]!.text} ${cur.text}`;
        } else if (cur.lang === "zh" && merged[merged.length - 1]?.lang === "zh") {
          merged[merged.length - 1]!.text = `${merged[merged.length - 1]!.text} ${cur.text}`;
        } else {
          merged.push({ ...cur });
        }
        i += 1;
      }
      return merged;
    }
  }

  // 無空白但句內同時有漢字與假名，且具備明確中文語境訊號：拆開中文主幹與嵌入的日文假名
  if (CJK_RE.test(clause) && (chineseMatrixContext || hasChineseMatrixSignal(clause))) {
    return splitChineseMatrixWithKana(clause);
  }

  return splitEmbeddedLongEnglish(clause, "ja");
}

function joinSameLanguage(a: string, b: string, lang: TtsLanguage): string {
  if (lang === "en") {
    return `${a.trimEnd()} ${b.trimStart()}`;
  }
  const needsSpace = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b);
  return needsSpace ? `${a} ${b}` : `${a}${b}`;
}

/** 拆解不含語系標記的純文字為細粒度語系片段（規則保底）。 */
function splitUntaggedToRawPieces(text: string): RawPiece[] {
  const normalized = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!normalized) return [];
  if (!SPEAKABLE_RE.test(normalized)) {
    return [{ lang: "neutral", text: normalized }];
  }

  // 先以句末強標點與換行切出句群，再對跨語句內依逗號／冒號切分，保留原標點與順序。
  const coarseUnits = normalized
    .split(/(?<=[。！？!?；;\n])/)
    .map((s) => s.trim())
    .filter(Boolean);

  const finePieces: RawPiece[] = [];
  for (const unit of coarseUnits) {
    const hasKana = KANA_RE.test(unit);
    const hasCjk = CJK_RE.test(unit);
    const hasLatin = LATIN_RE.test(unit);
    const chineseMatrixContext = hasKana && hasCjk && hasChineseMatrixSignal(unit);
    const maybeMultilingual =
      (hasKana && hasLatin) ||
      (hasCjk && hasLatin) ||
      (hasKana && /[，,]/.test(unit)) ||
      chineseMatrixContext;

    if (!maybeMultilingual) {
      finePieces.push(...splitMixedClause(unit, false));
      continue;
    }

    const subClauses = unit
      .split(/(?<=[，,、：])/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sub of subClauses) {
      const subHasChinese = hasChineseMatrixSignal(sub);
      const pos = unit.indexOf(sub);
      const afterColon = pos > 0 && unit.slice(0, pos).trimEnd().endsWith("：");
      const useChineseMatrix = subHasChinese || (chineseMatrixContext && !afterColon);
      finePieces.push(...splitMixedClause(sub, useChineseMatrix));
    }
  }
  return finePieces;
}

/**
 * 將中英日與混合語句分段並保留原文順序：
 * - 若文字帶有 LLM 輸出的 [ja]...[/ja]／[en]...[/en]／[zh]...[/zh] 明確語系標記，優先完全信任標記
 * - 未標記區段自動退回規則判別（zh / en / ja）作保底
 * - 相鄰同語系且長度在上限內的段落自動合併，減少推論次數並維持自然語調
 * - 僅對中文段做繁轉簡（送 TTS 用），聊天顯示文字不受影響
 * - options.taiwanParticles 開啟時，再對中文段的 ttsText 套用台灣語氣詞換字（在繁轉簡之後；
 *   originalText 與日文、英文段不受影響，也不在分段前換字以免影響語系判定）
 */
export function segmentMultilingualTts(
  rawText: string,
  pitchMap: LanguagePitchMap = DEFAULT_B_VERSION_PITCH_MAP,
  maxCharsPerSegment: number = 90,
  options: SegmentMultilingualTtsOptions = {},
): MultilingualTtsSegment[] {
  // 語氣標記不屬於任何一段要念的文字：不論呼叫端有沒有先處理，這裡一律剝除
  const normalized = stripSpeechEmotionTags(rawText)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!normalized || !SPEAKABLE_RE.test(normalized)) return [];

  const finePieces: RawPiece[] = [];
  if (hasSpeechLanguageTags(normalized)) {
    for (const span of parseSpeechLanguageTags(normalized)) {
      const trimmed = span.text.trim();
      if (!trimmed) continue;
      if (span.lang !== null) {
        if (!SPEAKABLE_RE.test(trimmed)) {
          finePieces.push({ lang: "neutral", text: trimmed });
        } else {
          finePieces.push({ lang: span.lang, text: trimmed });
        }
      } else {
        finePieces.push(...splitUntaggedToRawPieces(trimmed));
      }
    }
  } else {
    finePieces.push(...splitUntaggedToRawPieces(normalized));
  }

  // 將純數字／標點（neutral）併入相鄰有語系的段落
  const resolved: Array<{ lang: TtsLanguage; text: string }> = [];
  let pendingNeutral = "";
  for (const piece of finePieces) {
    if (!piece.text) continue;
    if (piece.lang === "neutral") {
      if (resolved.length > 0) {
        const last = resolved[resolved.length - 1]!;
        last.text = joinSameLanguage(last.text, piece.text, last.lang);
      } else {
        pendingNeutral = pendingNeutral ? `${pendingNeutral} ${piece.text}` : piece.text;
      }
      continue;
    }
    const text = pendingNeutral ? joinSameLanguage(pendingNeutral, piece.text, piece.lang) : piece.text;
    pendingNeutral = "";
    resolved.push({ lang: piece.lang, text });
  }
  if (pendingNeutral && SPEAKABLE_RE.test(pendingNeutral)) {
    resolved.push({ lang: "zh", text: pendingNeutral });
  }

  // 合併相鄰同語系段落（限制單段上限避免 Fish Speech 生成過長）
  const merged: Array<{ lang: TtsLanguage; text: string }> = [];
  for (const item of resolved) {
    if (!SPEAKABLE_RE.test(item.text)) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.lang === item.lang && prev.text.length + item.text.length + 1 <= maxCharsPerSegment) {
      prev.text = joinSameLanguage(prev.text, item.text, item.lang);
    } else {
      merged.push({ lang: item.lang, text: item.text });
    }
  }

  return merged.map((item) => {
    const originalText = item.text.trim();
    let ttsText = originalText;
    if (item.lang === "zh") {
      if (options.simplifyChinese !== false) ttsText = toSimplifiedChinese(originalText);
      if (options.taiwanParticles) ttsText = swapTaiwanParticles(ttsText);
    }
    return {
      lang: item.lang,
      originalText,
      ttsText,
      pitchSemitones: pitchMap[item.lang],
    };
  });
}

export interface TaggedSpokenSentence {
  /** 給 OBS 字幕與日誌顯示的乾淨純文字（不含任何語系標籤）。 */
  displayText: string;
  /** 給多語 TTS 的含語系標籤文字（保留 [ja]/[en] 標記；不含語氣標記）。 */
  ttsInput: string;
  /** 這一句要用的情緒（設定檔裡的原名）；預設語氣時沒有這個欄位。 */
  emotion?: string;
}

/** 回傳首段結束的 UTF-16 位置。只依已收到的前綴決定，避免後文改變已播放的切點。 */
export function firstSpeechBreak(text: string): number {
  let count = 0;
  let previousPause = 0;
  let language = "";
  for (const match of text.matchAll(/\[[^\]\n]*\]|./gsu)) {
    const token = match[0];
    const end = match.index + token.length;
    if (token.startsWith("[")) {
      const tag = /^\[(\/?)(zh|ja|en)\]$/i.exec(token);
      if (tag) language = tag[1] ? "" : tag[2]!;
      else if (/^\[(?:tone:[^\]]*|\/tone)\]$/i.test(token)) {
        if (!language && count >= 6) return match.index;
      } else return 0;
      continue;
    }
    if (/[。！？!?\n]/u.test(token)) return end;
    if (/[\p{L}\p{N}]/u.test(token)) count++;
    if (language) continue;
    if (token === "～" && count >= 6) return end;
    if (/[，；;]/u.test(token)) {
      if (count >= 12) return end;
      if (count >= 8) previousPause = end;
    }
    if (count >= 24 && previousPause) return previousPause;
  }
  return 0;
}

/** 串流預覽和本機測速共用同一個首段判斷，避免把尚未完整的標記送入合成。 */
export function firstPlayableSpeech(text: string, speechEmotions: readonly string[]) {
  const boundary = firstSpeechBreak(text);
  if (!boundary) return;
  const prefix = text.slice(0, boundary);
  // 只提前播放能確定標記已完整的第一句，其他控制指令交由完整回覆處理。
  const plain = prefix.replace(/\[(?:tone:[^\]]*|\/tone|\/?(?:zh|ja|en))\]/gi, "");
  if (/[\[\]［］<>]|https?:|\x60/u.test(plain)) return;
  if (["ja", "en", "zh"].some(lang => prefix.includes("[" + lang + "]") && !prefix.includes("[/" + lang + "]"))) return;
  const sentence = splitTaggedSpeechSentences(prefix, 45, speechEmotions)[0];
  if (!sentence) return;
  return { prefix, sentence };
}

/** 分句期間暫時代替語氣標記的私用區字元（不會出現在任何輸出）。 */
const EMOTION_MARK_OPEN = "\u{E000}";
const EMOTION_MARK_CLOSE = "\u{E001}";
const EMOTION_MARK_RE = /\u{E000}(\d+)\u{E001}/gu;
const EMOTION_MARK_CHARS_RE = /[\u{E000}\u{E001}]/gu;

function cleanSpokenSpanText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<a?:\w+:\d+>/g, " ")
    .replace(/[*_~>#|]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[ \t]+/g, " ");
}

function serializeSpokenSpans(spans: ReadonlyArray<{ lang: TtsLanguage | null; text: string }>): TaggedSpokenSentence | null {
  const merged: Array<{ lang: TtsLanguage | null; text: string }> = [];
  for (const span of spans) {
    if (!span.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.lang === span.lang) {
      prev.text += span.text;
    } else {
      merged.push({ lang: span.lang, text: span.text });
    }
  }

  const displayText = merged.map((s) => s.text).join("").replace(/\s+/g, " ").trim();
  if (!displayText || !SPEAKABLE_RE.test(displayText)) return null;

  const ttsInput = merged
    .map((s) => {
      const piece = s.text.replace(/\s+/g, " ");
      if (!piece.trim()) return piece;
      return s.lang ? `[${s.lang}]${piece}[/${s.lang}]` : piece;
    })
    .join("")
    .trim();

  return { displayText, ttsInput };
}

/**
 * 將可能帶有 [ja]/[en] 語系標記與 [tone:名稱] 語氣標記的語音回覆切成自然短句：
 * - 每個短句同時產出乾淨的 displayText（供字幕顯示）與保留語系標記的 ttsInput（供 TTS 合成）
 * - 若斷句剛好發生在 [ja]...[/ja] 中間，切開後的每一句會自動補上成對標籤
 * - 語氣標記一律剝除，不論 emotions 有沒有給。emotions 是可用的情緒名稱：
 *   標記以「句」為單位生效——一句裡只要出現標記，整句就用那個情緒（一句有多個時取第一個），
 *   並延續到後面的句子，直到下一個標記為止（延續的是該句最後一個標記）；
 *   不認得的名稱、保留名稱（平常／預設…）與 [/tone] 都是回到預設語氣；
 *   沒有右括號的殘缺標記只會被剝除，不套用情緒（剝除規則見 scanSpeechEmotionTags，與對話引擎的剝除結果相同）。
 *   一句只會有一種情緒，所以不會為了換語氣把句子切成零碎片段。
 */
export function splitTaggedSpeechSentences(
  taggedText: string,
  maxCharsPerSentence: number = 45,
  emotions: readonly string[] = [],
): TaggedSpokenSentence[] {
  // 先把語氣標記換成不會被後續清理動到的暫時記號，等切好句子再判定每句的情緒
  const scanned = scanSpeechEmotionTags(taggedText.replace(EMOTION_MARK_CHARS_RE, ""), emotions);
  let marked = "";
  let scanCursor = 0;
  // 網址先在各區段內移除，避免網址的非空白比對把緊鄰的記號一起吃掉
  const stripUrls = (chunk: string): string => chunk.replace(/https?:\/\/\S+/g, " ");
  scanned.marks.forEach((mark, i) => {
    marked += `${stripUrls(scanned.text.slice(scanCursor, mark.index))}${EMOTION_MARK_OPEN}${i}${EMOTION_MARK_CLOSE}`;
    scanCursor = mark.index;
  });
  marked += scanned.marks.length > 0 ? stripUrls(scanned.text.slice(scanCursor)) : scanned.text;

  const rawSpans = hasSpeechLanguageTags(marked)
    ? parseSpeechLanguageTags(marked)
    : [{ lang: null as TtsLanguage | null, text: marked }];

  const cleanedSpans = rawSpans
    .map((span) => ({ lang: span.lang, text: cleanSpokenSpanText(span.text) }))
    .filter((span) => span.text.length > 0);

  // 先依強標點與換行切成自然句
  const sentenceSpanGroups: Array<Array<{ lang: TtsLanguage | null; text: string }>> = [];
  let current: Array<{ lang: TtsLanguage | null; text: string }> = [];

  const flushCurrent = (): void => {
    if (current.length > 0) {
      sentenceSpanGroups.push(current);
      current = [];
    }
  };

  for (const span of cleanedSpans) {
    const parts = span.text.split(/(?<=[。！？!?\n])/);
    for (const part of parts) {
      if (!part) continue;
      const endsSentence = /[。！？!?\n]$/.test(part);
      const textPart = part.replace(/\n+/g, " ");
      if (textPart) current.push({ lang: span.lang, text: textPart });
      if (endsSentence) flushCurrent();
    }
  }
  flushCurrent();

  // 若單句可見字數超過上限，再依子句標點（，,、；;）切分
  const results: TaggedSpokenSentence[] = [];
  let carriedEmotion: string | null = null;
  const pushResult = (spans: Array<{ lang: TtsLanguage | null; text: string }>, emotion: string | null): void => {
    const serialized = serializeSpokenSpans(spans);
    if (!serialized) return;
    results.push(emotion ? { ...serialized, emotion } : serialized);
  };
  for (const group of sentenceSpanGroups) {
    // 取出這一句裡的語氣記號並移除：整句用第一個，往後延續最後一個
    const marksInSentence: Array<string | null> = [];
    for (const span of group) {
      for (const match of span.text.matchAll(EMOTION_MARK_RE)) {
        marksInSentence.push(scanned.marks[Number(match[1])]?.emotion ?? null);
      }
      span.text = span.text.replace(EMOTION_MARK_RE, "");
    }
    const sentenceEmotion: string | null = marksInSentence.length > 0 ? marksInSentence[0]! : carriedEmotion;
    if (marksInSentence.length > 0) carriedEmotion = marksInSentence[marksInSentence.length - 1]!;
    const visibleLen = group.reduce((acc, s) => acc + s.text.trim().length, 0);
    if (visibleLen <= maxCharsPerSentence) {
      pushResult(group, sentenceEmotion);
      continue;
    }

    let bucket: Array<{ lang: TtsLanguage | null; text: string }> = [];
    let bucketLen = 0;
    const flushBucket = (): void => {
      pushResult(bucket, sentenceEmotion);
      bucket = [];
      bucketLen = 0;
    };

    for (const span of group) {
      const subParts = span.text.split(/(?<=[，,、；;])/);
      for (const sub of subParts) {
        if (!sub) continue;
        const subLen = sub.trim().length;
        if (bucketLen > 0 && bucketLen + subLen > maxCharsPerSentence) {
          flushBucket();
        }
        bucket.push({ lang: span.lang, text: sub });
        bucketLen += subLen;
      }
    }
    flushBucket();
  }

  return results;
}

/** 對單段 48kHz stereo 16-bit LE PCM 加上極短起尾淡入淡出，避免段間拼接產生爆音。 */
function applyShortEdgeFades(pcm: Buffer, fadeInMs: number = 4, fadeOutMs: number = 6): Buffer {
  if (pcm.length < 8) return pcm;
  const out = Buffer.from(pcm);
  const fadeInBytes = Math.min(out.length, Math.floor((fadeInMs / 1000) * PCM_BYTES_PER_SECOND) & ~3);
  const fadeOutBytes = Math.min(out.length, Math.floor((fadeOutMs / 1000) * PCM_BYTES_PER_SECOND) & ~3);

  for (let i = 0; i < fadeInBytes; i += 4) {
    const gain = i / fadeInBytes;
    out.writeInt16LE(Math.round(out.readInt16LE(i) * gain), i);
    out.writeInt16LE(Math.round(out.readInt16LE(i + 2) * gain), i + 2);
  }
  const tailStart = out.length - fadeOutBytes;
  for (let i = 0; i < fadeOutBytes; i += 4) {
    const pos = tailStart + i;
    const gain = Math.max(0, 1 - i / fadeOutBytes);
    out.writeInt16LE(Math.round(out.readInt16LE(pos) * gain), pos);
    out.writeInt16LE(Math.round(out.readInt16LE(pos + 2) * gain), pos + 2);
  }
  return out;
}

/** 將多段 48kHz stereo 16-bit LE PCM 以短暫自然停頓拼接成單一無爆音緩衝區。 */
export function concatPcmSegmentsWithGap(segments: readonly Buffer[], gapMs: number = 110): Buffer {
  const nonEmpty = segments.filter((buf) => buf.length >= 4);
  if (nonEmpty.length === 0) return Buffer.alloc(0);
  if (nonEmpty.length === 1) return applyShortEdgeFades(nonEmpty[0]!);

  const gapBytes = Math.max(0, Math.floor((gapMs / 1000) * PCM_BYTES_PER_SECOND) & ~3);
  const gapBuf = gapBytes > 0 ? Buffer.alloc(gapBytes) : null;
  const parts: Buffer[] = [];
  for (let i = 0; i < nonEmpty.length; i++) {
    parts.push(applyShortEdgeFades(nonEmpty[i]!));
    if (gapBuf && i < nonEmpty.length - 1) {
      parts.push(gapBuf);
    }
  }
  return Buffer.concat(parts);
}

const PCM_FRAME_BYTES = 4;

export interface TrimPcmSilenceOptions {
  /** 是否修掉開頭／結尾的靜音（預設都修）。 */
  head?: boolean;
  tail?: boolean;
  /** 低於這個均方根振幅（0～1）的音框視為靜音。 */
  thresholdRms?: number;
  /** 在有聲音的部分前後各保留多少毫秒，避免切到氣音與尾音。 */
  keepMs?: number;
}

/**
 * 修掉 48kHz stereo 16-bit LE PCM 開頭與結尾的靜音（以 10ms 音框的均方根振幅判定）。
 * 整段都是靜音時原樣回傳（交給呼叫端決定要不要用）。不改動輸入的緩衝區。
 */
export function trimPcmSilence(pcm: Buffer, options: TrimPcmSilenceOptions = {}): Buffer {
  const thresholdRms = options.thresholdRms ?? 0.005;
  const keepMs = options.keepMs ?? 15;
  const frameBytes = Math.floor(PCM_BYTES_PER_SECOND / 100) & ~3;
  const total = pcm.length - (pcm.length % PCM_FRAME_BYTES);
  if (total < frameBytes) return pcm;

  const isActive = (start: number): boolean => {
    const end = Math.min(total, start + frameBytes);
    let sumSq = 0;
    for (let i = start; i < end; i += 2) {
      const v = pcm.readInt16LE(i) / 32768;
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / ((end - start) / 2)) >= thresholdRms;
  };

  let first = -1;
  for (let pos = 0; pos < total; pos += frameBytes) {
    if (isActive(pos)) {
      first = pos;
      break;
    }
  }
  if (first < 0) return pcm;
  let lastEnd = total;
  for (let pos = first + Math.floor((total - 1 - first) / frameBytes) * frameBytes; pos >= first; pos -= frameBytes) {
    if (isActive(pos)) {
      lastEnd = Math.min(total, pos + frameBytes);
      break;
    }
  }

  const keepBytes = Math.max(0, Math.floor((keepMs / 1000) * PCM_BYTES_PER_SECOND) & ~3);
  const start = options.head === false ? 0 : Math.max(0, first - keepBytes);
  const end = options.tail === false ? pcm.length : Math.min(total, lastEnd + keepBytes);
  if (start === 0 && end === pcm.length) return pcm;
  return pcm.subarray(start, end);
}

/**
 * 接合同一句話裡分開合成的各段（多語句子的分段合成路徑）：
 * 每一段朝向接縫的那一側先修掉靜音（合成引擎補在段尾的固定空白、各段自己的頭尾靜音），
 * 再以一個短間隔接起來；整句最前面與最後面的靜音保留（句與句之間的停頓不變）。
 */
export function concatPcmSegmentsTrimmed(segments: readonly Buffer[], gapMs: number = 40): Buffer {
  const nonEmpty = segments.filter((buf) => buf.length >= 4);
  if (nonEmpty.length <= 1) return concatPcmSegmentsWithGap(nonEmpty, gapMs);
  const trimmed = nonEmpty.map((buf, i) =>
    trimPcmSilence(buf, { head: i > 0, tail: i < nonEmpty.length - 1 }),
  );
  return concatPcmSegmentsWithGap(trimmed, gapMs);
}
