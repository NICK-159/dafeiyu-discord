import { setImmediate as yieldToChat } from "node:timers/promises";
import { sharedLinks } from "./threads-shares.js";
import type { Client } from "discord.js";
import type { DatabaseSync } from "node:sqlite";

// 日常聊天僅用這份字典在本機計分。分享延伸詞彙另從公開 Threads 貼文提取。
const categories: [string, RegExp][] = [
  ["生成式AI", /\b(?:AI|LLM|GPT|Claude|Gemini|DeepSeek|Codex|ChatGPT|OpenAI)\b|人工智慧|大語言模型|生成式/i],
  ["動漫", /動漫|動畫|漫畫|二次元|新番|輝耀姬|咒術迴戰|cosplay/i],
  ["遊戲", /遊戲|電玩|打團|副本|手遊|電競|\b(?:steam|switch|PS5|GTA|任天堂)\b/i],
  ["迷因", /迷因|地獄梗|諧音梗|梗圖|meme/i],
  ["電腦硬體", /顯卡|顯示卡|記憶體|主機板|處理器|\b(?:CPU|GPU|RTX|AMD|NVIDIA)\d*/i],
  ["程式設計", /程式|寫扣|開源|除錯|gitHub|python|javascript|typescript|docker/i],
  ["美食", /美食|好吃|餐廳|火鍋|拉麵|便當|甜點|宵夜|燒肉|珍奶/],
  ["日本旅遊", /日本旅遊|東京|大阪|京都|北海道|沖繩|日旅/],
  ["台灣旅遊", /旅遊|景點|露營|爬山|登山|一日遊|環島/],
  ["音樂", /音樂|演唱會|唱歌|樂團|新歌|吉他|鋼琴|作曲|歌手/],
  ["影劇", /電影|影集|戲劇|台劇|韓劇|日劇|追劇|netflix/i],
  ["貓咪", /貓咪|喵星人|貓貓|養貓|橘貓|我家貓/],
  ["狗狗", /狗狗|汪星人|柴犬|柯基|養狗|我家狗/],
  ["棒球", /棒球|中職|大聯盟|全壘打|投手|大谷翔平|MLB/i],
  ["籃球", /籃球|灌籃|NBA|三分球/i],
  ["攝影", /攝影|鏡頭|相機|拍照|拍片/],
  ["汽車", /汽車|電動車|特斯拉|跑車|試駕|新車/],
  ["手機", /手機|iphone|android|pixel|三星/i],
  ["台灣時事", /立法院|選舉|總統|政策|政治/],
];

export type Interest = { query: string; weight: number; shared?: boolean; originals?: ReadonlySet<string> };
export type Profiles = Map<string, Interest[]>;
export type Sample = { tags?: string[]; mentioned?: boolean; id: string; author: string; at: number; text: string; parent?: string; reactions?: number };
const day = 86400000;

export function classify(text: string) {
  const body = text.replace(/https?:\/\/\S+|<[^>]+>/gi, "");
  return categories.filter(([, pattern]) => pattern.test(body)).map(([query]) => query);
}

// 每則封存訊息都保留完成標記，無興趣的訊息也不用在重啟後重新分析。
// 僅索引分類和已去除追蹤參數的公開連結，不複製 Discord 原文。
export async function archiveSignals(db: DatabaseSync, channel: string, bot: string, signal: AbortSignal,
  log?: (line: string) => void) {
  signal.throwIfAborted();
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads_archive_signals (
      channel TEXT, message TEXT, tags TEXT NOT NULL, links TEXT NOT NULL, PRIMARY KEY(channel,message)
    );
    CREATE TRIGGER IF NOT EXISTS threads_archive_edit AFTER UPDATE OF content ON channel_messages
      WHEN new.content <> old.content BEGIN
        DELETE FROM threads_archive_signals WHERE channel=old.channel_id AND message=old.message_id;
      END;
    CREATE TRIGGER IF NOT EXISTS threads_archive_delete AFTER DELETE ON channel_messages BEGIN
      DELETE FROM threads_archive_signals WHERE channel=old.channel_id AND message=old.message_id;
    END;
  `);
  const page = db.prepare("SELECT m.rowid AS seq,m.message_id AS id,m.content FROM channel_messages m " +
    "WHERE m.channel_id=? AND m.author_id<>? AND m.rowid>? AND NOT EXISTS " +
    "(SELECT 1 FROM threads_archive_signals s WHERE s.channel=m.channel_id AND s.message=m.message_id) " +
    "ORDER BY m.rowid LIMIT 400");
  const save = db.prepare("INSERT OR IGNORE INTO threads_archive_signals VALUES (?,?,?,?)");
  let after = 0, processed = 0;
  for (;;) {
    signal.throwIfAborted();
    db.exec("BEGIN IMMEDIATE");
    let size = 0;
    try {
      const rows = page.all(channel, bot, after);
      size = rows.length;
      for (const row of rows) {
        const text = String(row.content);
        save.run(channel, row.id!, JSON.stringify(classify(text)), sharedLinks(text).map(link => link.url).join(" "));
        after = Number(row.seq);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    processed += size;
    if (size < 400) break;
    if (processed % 2000 === 0) log?.("[threads] 歷史興趣整理中｜本次已處理 " + processed + " 則");
    await yieldToChat(undefined, { signal });
  }
  const rows = db.prepare("SELECT m.message_id id,m.author_id author,m.created_at atTime,m.reply_to_id parent,s.tags,s.links " +
    "FROM channel_messages m JOIN threads_archive_signals s ON s.channel=m.channel_id AND s.message=m.message_id " +
    "WHERE m.channel_id=? AND m.author_id<>? AND (s.tags<>'[]' OR s.links<>'' OR m.reply_to_id IS NOT NULL)").all(channel, bot);
  log?.("[threads] 歷史興趣索引完成｜新處理 " + processed + " 則｜含分享 " + rows.filter(r => r.links).length + " 則");
  return rows.map(row => ({ id: String(row.id), author: String(row.author), at: Number(row.atTime),
    parent: row.parent ? String(row.parent) : undefined, text: String(row.links), tags: JSON.parse(String(row.tags)) as string[] }));
}

export function rankInterests(messages: Sample[], now: number): Interest[] {
  const replies = new Map<string, Set<string>>();
  const recent = messages.filter(m => m.at <= now);
  for (const m of recent) {
    if (!m.parent) continue;
    const authors = replies.get(m.parent) ?? new Set<string>();
    authors.add(m.author);
    replies.set(m.parent, authors);
  }
  const scores = new Map<string, Map<string, number>>();
  for (const m of recent) {
    const shared = /https?:\/\/(?:www\.)?threads\.(?:net|com)\//i.test(m.text);

    const people = replies.get(m.id);
    people?.delete(m.author);
    const engagement = 1 + Math.min(3, people?.size ?? 0) + Math.min(3, m.reactions ?? 0) + (shared ? 2 : 0);
    const value = engagement * Math.max(0.02, 2 ** ((m.at - now) / (3 * day)));
    for (const query of m.tags ?? classify(m.text)) {
      const authors = scores.get(query) ?? new Map<string, number>();
      authors.set(m.author, (authors.get(m.author) ?? 0) + value);
      scores.set(query, authors);
    }
  }
  return Array.from(scores, ([query, authors]) => ({
    query, weight: [...authors.values()].reduce((sum, n) => sum + Math.log1p(n), 0),
  })).filter(item => item.weight >= 0.5).sort((a, b) => b.weight - a.weight);
}

export async function guildInterests(client: Client<true>, db: DatabaseSync, channels: ReadonlySet<string>, signal: AbortSignal,
  shares?: import("./threads-shares.js").ShareLearning) {
  const groups = new Map<string, Sample[]>();

  const now = Date.now();
  for (const id of channels) {
    signal.throwIfAborted();
    const channel = client.channels.cache.get(id);
    if (!channel?.isTextBased() || channel.isDMBased() || !channel.viewable ||
        !channel.permissionsFor(client.user)?.has("ReadMessageHistory")) continue;
    const messages = new Map<string, Sample>();
    const saved = await archiveSignals(db, id, client.user.id, signal, shares?.log);
    for (const row of saved) messages.set(row.id, row);
    // 歷史表沒有反應和連結預覽。只補最近一頁，不另存訊息或成員身分。
    const page = await channel.messages.fetch({ limit: 100, cache: false }).catch(() => undefined);
    for (const m of page?.values() ?? []) {
      if (m.author.bot || m.system || m.webhookId) continue;
      const embeds = m.embeds.filter(e => /^https?:\/\/(?:www\.)?threads\.(com|net)\//i.test(e.url ?? ""));
      messages.set(m.id, { id: m.id, author: m.author.id, at: m.createdTimestamp, parent: m.reference?.messageId, mentioned: m.mentions?.users.has(client.user.id),
        text: [m.content, ...embeds.map(e => e.description)].join(" "),
        reactions: m.reactions.cache.reduce((sum, r) => sum + Math.max(0, r.count - Number(r.me)), 0) });
    }
    const group = groups.get(channel.guildId) ?? [];
    group.push(...messages.values());
    groups.set(channel.guildId, group);
  }
  const profiles: Profiles = new Map();
  for (const [guild, messages] of groups) {
    signal.throwIfAborted();
    const learned = await shares?.profile(guild, messages, signal).catch(() => []);
    profiles.set(guild, [...(learned ?? []), ...rankInterests(messages, now)]);
  }
  return profiles;
}
