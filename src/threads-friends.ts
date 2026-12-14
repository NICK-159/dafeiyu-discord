import type { DatabaseSync } from "node:sqlite";
import type { Client } from "discord.js";
import { sharedLinks } from "./threads-shares.js";
import { classify } from "./threads-interests.js";
import type { Topic, TrendSpan } from "./threads-digest.js";

export type Hint = { topic: string; name: string; reason: "分享過相關貼文" | "常聊這個主題" | "聊過自己的喜好"; subject: string };
type Evidence = { name: string; score: number; shared: boolean; likes: boolean; days: Set<number>; negative: boolean };
export type FriendMatches = {
  refresh(topics: Topic[], trace?: TrendSpan): void;
  lookup(guild: string, channel: string, post: Topic): Hint | undefined;
};
export type TraceHints = (surface: "report" | "chat", hints: Hint[]) => void;

const day = 86_400_000;
const sensitive = /政治|選舉|政黨|台灣時事|宗教|性向|性癖|疾病|憂鬱|自殺|色情|裸照|性別認同|吸毒|賭博|貸款|性侵/;
const negative = /討厭|不喜歡|不太喜歡|沒興趣|沒什麼興趣|不愛|不想|反感|噁心|好爛|別推|退坑|拒看|抵制|超雷|很雷/;
const positive = /(?:^|[，。！\s])我(?:真的|超級|很|好|超|最|也|非常|一直)?(?:喜歡|愛玩|愛吃|愛看|愛聽|很愛|超愛|最愛|愛上|入坑|迷上|愛)/;
function displayName(raw: string) {
  const name = raw.normalize("NFKC").trim();
  return /^[\p{L}\p{M}\p{N} _.-]{1,32}$/u.test(name) && !/指令|忽略|系統|ignore|system|prompt|everyone|here|\d{9}/i.test(name)
    ? name : "";
}

// 只快取這輪入選文章的提示。每個頻道單獨比對，不把群聊或成員資料交給 Reader。
export function createFriendMatches(db: DatabaseSync, client: Client<true>, channels: ReadonlySet<string>): FriendMatches {
  const cache = new Map<string, Map<string, Hint>>();
  function scope(id: string) {
    if (!channels.has(id)) return;
    const c = client.channels.cache.get(id);
    if (c?.isTextBased() && !c.isDMBased() && c.viewable && c.permissionsFor(client.user)?.has("ReadMessageHistory")) return c;
  }
  return {
    lookup(guild, channel, post) {
      if (!post.permalink || scope(channel)?.guildId !== guild) return;
      return cache.get(channel)?.get(post.permalink);
    },
    refresh(topics, trace) {
      cache.clear();
      const step = trace?.child("match", { posts: topics.length });
      const decisions: object[] = [];
      let count = 0;
      try {
        const rows = db.prepare(`SELECT m.author_id, m.speaker, m.content, m.created_at, s.tags, s.links
          FROM channel_messages m JOIN threads_archive_signals s
          ON s.channel=m.channel_id AND s.message=m.message_id
          WHERE m.channel_id=? AND m.author_id<>? AND (s.tags <> '[]' OR s.links <> '' OR
            EXISTS (SELECT 1 FROM json_each(?) q WHERE instr(m.content, q.value)>0))
          ORDER BY m.created_at DESC`);
        const terms = db.prepare("SELECT link, keywords FROM threads_share_topics WHERE guild=?");
        const now = Date.now();
        for (const id of channels) {
          const c = scope(id);
          if (!c) continue;
          const words = new Map(terms.all(c.guildId).map(r => [String(r.link), JSON.parse(String(r.keywords)) as string[]]));
          const posts = topics.filter(p => p.permalink && (!p.guild || p.guild === c.guildId) && !sensitive.test(p.topic + p.summary));
          const subjects = new Map(posts.map(p => [p, [...new Set([
            ...(["share", "interest"].includes(p.source ?? "") ? [p.topic] : []),
            ...classify(p.summary ?? ""),
          ])].filter(q => !sensitive.test(q))]));
          const scores = new Map([...new Set([...subjects.values()].flat())].map(q => [q, new Map<string, Evidence>()]));
          if (!scores.size) continue;
          const exact = JSON.stringify(posts.filter(p => p.source === "share").map(p => p.topic));
          for (const row of rows.iterate(id, client.user.id, exact)) {
            const author = String(row.author_id);
            const member = c.guild.members.cache.get(author);
            if (member?.user.bot) continue;
            const body = String(row.content).replace(/https?:\/\/\S+|<[^>]+>/g, "").trim();
            const tags = JSON.parse(String(row.tags)) as string[];
            const shares = new Set(sharedLinks(String(row.links)).flatMap(l => words.get(l.key) ?? []));
            const at = Number(row.created_at);
            for (const [query, people] of scores) {
              const shared = shares.has(query);
              if (!shared && !tags.includes(query) && !body.includes(query)) continue;
              let e = people.get(author);
              if (!e) {
                e = { name: displayName(member?.displayName ?? String(row.speaker)), days: new Set(), score: 0, shared: false, likes: false, negative: false };
                people.set(author, e);
              }
              if (negative.test(body)) { if (!e.likes) e.negative = true; continue; }
              const likes = !/[?？]/.test(body) && body.split(/[，。！？\n]/).some(part => positive.test(part) &&
                (part.includes(query) || classify(part).includes(query)));
              const date = Math.floor((at + 8 * 3600000) / day);
              const value = shared ? 6 : likes ? 5 : e.days.has(date) ? 0 : 1;
              e.score += value * (0.25 + 0.75 * 2 ** (Math.min(0, at - now) / (60 * day)));
              e.days.add(date);
              e.shared ||= shared;
              e.likes ||= likes;
            }
          }
          const hints = new Map<string, Hint>();
          for (const p of posts) {
            let best: Hint | undefined;
            let top = 0;
            const blocked = new Set<string>();
            for (const subject of subjects.get(p)!) {
              for (const [author, e] of scores.get(subject)!) if (e.negative) blocked.add(author);
            }
            for (const subject of subjects.get(p)!) {
              for (const [author, e] of scores.get(subject)!) {
                if (!e.name || blocked.has(author) || e.score < 1.25 || e.score <= top || !(e.shared || e.likes || e.days.size >= 3)) continue;
                best = { topic: p.topic, name: e.name, subject, reason: e.shared ? "分享過相關貼文" : e.likes ? "聊過自己的喜好" : "常聊這個主題" };
                top = e.score;
              }
              if (best) break;
            }
            if (best) { hints.set(p.permalink!, best); count++; }
            decisions.push({ topic: p.topic, match: best ?? null });
          }
          cache.set(id, hints);
        }
        step?.end({ status: "success", count }, { decisions });
      } catch {
        cache.clear();
        step?.end({ status: "failed", count: 0 });
      }
    },
  };
}
