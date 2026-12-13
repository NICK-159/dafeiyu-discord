import { DatabaseSync } from "node:sqlite";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { risky } from "../src/profile/extract.ts";
import { valid } from "../src/profile/replay.ts";
import { database, botId, archiveChannels } from "./env.ts";

export type Line = { at: number; speaker: string; text: string };
export function archive(before: number, identities?: WeakMap<Line,string>) {
  // 舊封存沒有 guild，跨段只能在同一頻道內核對成員。每次重播使用不同的記憶體代碼。
  const key=randomBytes(32);
  const channels = [...archiveChannels()];
  if (!valid(botId) || !channels.length || !channels.every(valid)) throw new Error("缺少記憶頻道或機器人身分");
  const db = new DatabaseSync(database, { readOnly:true });
  const episodes: Line[][] = [];
  try {
    const sql = "SELECT channel_id, author_id, created_at, content, message_id FROM channel_messages WHERE channel_id IN (" +
      channels.map(() => "?").join(",") + ") AND created_at < ? ORDER BY channel_id, created_at, length(message_id), message_id";
    let channel = "";
    let lines: Line[] = [];
    const names = new Map<string,string>();
    for (const row of db.prepare(sql).iterate(...channels, before)) {
      const author = String(row.author_id);
      const text = String(row.content ?? "").trim();
      const at = Number(row.created_at);
      // 不跨頻道、機器人發言、遮蔽內容或長停頓拼接對話。
      if (author === botId || !valid(author) || !valid(String(row.message_id)) || !Number.isSafeInteger(at) || at <= 0 ||
          !text || text.length > 90 || risky.test(text.normalize("NFKC")) ||
          /[<>@#:\/\\=]|\d{6}|帳號|住址|信箱|個資|電話|真名|本名|身分證|私訊|聯絡|薪水|密鑰|刪除記憶|不要記住|別記住|忘記/u.test(text)) {
        lines = [];
        continue;
      }
      if (!lines.length || channel !== row.channel_id || at - lines.at(-1)!.at > 120000 || lines.length >= 7) {
        channel = String(row.channel_id);
        lines = [];
        episodes.push(lines);
        names.clear();
      }
      if (!names.has(author)) names.set(author, String.fromCharCode(65 + names.size));
      const line={ at, speaker:names.get(author)!, text };
      identities?.set(line,createHmac("sha256",key).update(channel+":"+author).digest("hex"));
      lines.push(line);
    }
  } finally { db.close(); }
  return episodes;
}
export function digest(lines: Line[]) {
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex");
}
