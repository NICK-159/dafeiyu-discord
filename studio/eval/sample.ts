import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { botId, database, directory } from "./env.js";
import { fieldNames, valueSchema } from "../src/profile/schema.js";
import type { Example } from "./cases.js";

// 只重播事先人工選定並標註的短句，DB 唯讀，報表只保留彙總。
export function sample(): Example[] {
  const labels = z.array(z.strictObject({
    digest: z.string().regex(/^[a-f0-9]{64}$/), expected: z.array(z.tuple([z.enum(fieldNames),valueSchema])),
  })).min(1).parse(JSON.parse(readFileSync(join(directory,"labels.json"),"utf8")));
  const db = new DatabaseSync(database,{readOnly:true});
  const lookup = new Map(labels.map(l=>[l.digest,""]));
  try {
    const rows = db.prepare("SELECT content FROM channel_messages WHERE author_id <> ? AND length(content) BETWEEN 5 AND 48");
    for (const {content} of rows.iterate(botId)) {
      const text = String(content).trim();
      if (!valueSchema.safeParse(text).success || /[<>@#:\/\\=]|\d{6}/u.test(text)) continue;
      const hash = createHash("sha256").update(text).digest("hex");
      if (lookup.has(hash)) lookup.set(hash,text);
    }
  } finally { db.close(); }
  return labels.map(({digest,expected},i)=>{
    const text = lookup.get(digest);
    if (!text || lookup.size!==labels.length) throw new Error("樣本不符，取消整批評測");
    return { id:"h"+i, text, before:[], expected, manual:false };
  });
}
