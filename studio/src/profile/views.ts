import type { DatabaseSync } from "node:sqlite";
import { fieldNames, fields } from "./schema.ts";
import { retiredFields, stateSchema } from "./state.ts";

// 欄位定義與寫入方式互相獨立。分類取自同一份 schema，無需複製記憶。
export function installMemoryViews(db:DatabaseSync) {
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
  const archive=tables.has("channel_messages");
  const legacy=tables.has("facts");
  const fixed=fieldNames.map(key=>"('"+key+"','"+fields[key].group+"',"+fields[key].limit+")").join(",");
  const definitions=`CREATE VIEW working_memory_fields AS
    WITH fixed(欄位,分類,容量) AS (VALUES ${fixed})
    SELECT 欄位,分類,容量,'固定' AS 欄位類型 FROM fixed
    ${legacy?`UNION SELECT DISTINCT key,'自訂',1,'動態自訂' FROM facts
      WHERE key NOT IN (SELECT 欄位 FROM fixed) AND (expires_at=0 OR expires_at>unixepoch()*1000)`:""}`;
  const facts=`CREATE VIEW working_memory_facts AS
    SELECT m.id AS 成員識別碼, ${archive?"c.speaker":"NULL"} AS 發言者,
      d.分類,d.欄位,d.欄位類型,
      CASE v.value->>'$.source' WHEN 'manual' THEN '手動' ELSE '自動' END AS 寫入方式,
      v.value->>'$.value' AS 內容, ${archive?"c.content":"NULL"} AS 原始發言,
      datetime((v.value->>'$.updatedAt')/1000,'unixepoch','+8 hours') AS 更新時間,
      datetime((v.value->>'$.expiresAt')/1000,'unixepoch','+8 hours') AS 到期時間,
      'mastra_resources' AS 資料表
    FROM mastra_resources m JOIN json_each(m.workingMemory,'$.profile') f
    JOIN json_each(f.value) v JOIN working_memory_fields d ON d.欄位=f.key AND d.欄位類型='固定'
    ${archive?"LEFT JOIN channel_messages c ON c.message_id=(v.value->>'$.messageId')":""}
    WHERE m.id GLOB 'discord:*' AND json_valid(m.workingMemory)
      AND ((v.value->>'$.expiresAt') IS NULL OR (v.value->>'$.expiresAt')>unixepoch()*1000)
    ${legacy?`UNION ALL SELECT l.scope||':'||l.owner,l.owner_name,d.分類,l.key,d.欄位類型,
      CASE l.source WHEN 'manual' THEN '手動' ELSE '自動' END,l.value,NULL,
      datetime(l.updated_at/1000,'unixepoch','+8 hours'),datetime(NULLIF(l.expires_at,0)/1000,'unixepoch','+8 hours'),'facts'
      FROM facts l JOIN working_memory_fields d ON d.欄位=l.key
      WHERE l.expires_at=0 OR l.expires_at>unixepoch()*1000`:""}`;
  const current=db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name=?");
  if (current.get("working_memory_fields")?.sql===definitions && current.get("working_memory_facts")?.sql===facts) return;
  db.exec("DROP VIEW IF EXISTS working_memory_facts; DROP VIEW IF EXISTS working_memory_fields;");
  db.exec(definitions);
  db.exec(facts);
}

export function configureProfiles(db:DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const update=db.prepare("UPDATE mastra_resources SET workingMemory=? WHERE id=?");
    const keys=[...retiredFields].map(key=>JSON.stringify(key));
    const rows=db.prepare(`SELECT id,workingMemory FROM mastra_resources
      WHERE id GLOB 'discord:*' AND (${keys.map(()=>"instr(workingMemory,?)>0").join(" OR ")})`).all(...keys);
    for (const row of rows) {
      const raw=JSON.parse(String(row.workingMemory));
      const clean=stateSchema.parse(raw);
      if (JSON.stringify(raw)!==JSON.stringify(clean)) update.run(JSON.stringify(clean),String(row.id));
    }
    installMemoryViews(db);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
