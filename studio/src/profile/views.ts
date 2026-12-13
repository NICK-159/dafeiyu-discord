import type { DatabaseSync } from "node:sqlite";
import { fixedNames, fields, relationship } from "./schema.ts";
import { serializeState, stateSchema } from "./state.ts";

// 固定欄位、關係和摘要可直接查詢。摘要依據另列原文及引用狀態，不複製成第二份事實。
export function installMemoryViews(db:DatabaseSync) {
  const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name));
  const archive=tables.has("channel_messages");
  const legacy=tables.has("facts");
  const fixed=fixedNames.map(key=>"('"+key+"','"+fields[key].group+"',"+(key==="稱呼"?1:"NULL")+",'固定')").join(",");
  const definitions=`CREATE VIEW working_memory_fields AS
    WITH known(欄位,分類,容量,欄位類型) AS (VALUES ${fixed},
      ('${relationship}','與大肥魚的互動',NULL,'關係'),('個人摘要','個人摘要',1,'摘要'))
    SELECT * FROM known
    UNION SELECT DISTINCT f.key,'自訂',NULL,'動態自訂' FROM mastra_resources m
      JOIN json_each(m.workingMemory,'$.summaryEvidence') f JOIN json_each(f.value) v
      WHERE m.id GLOB 'discord:*' AND v.value->>'$.source'='manual'
      AND COALESCE(v.value->>'$.expiresAt',9223372036854775807)>unixepoch()*1000
    ${legacy?`UNION SELECT DISTINCT key,'自訂',NULL,'動態自訂' FROM facts
      WHERE key NOT IN (SELECT 欄位 FROM known) AND (expires_at=0 OR expires_at>unixepoch()*1000)`:""}`;
  const speaker=archive?"c.speaker":"NULL";
  const content=archive?"c.content":"NULL";
  const join=archive?"LEFT JOIN channel_messages c ON c.message_id=(v.value->>'$.messageId')":"";
  const active=`m.id GLOB 'discord:*' AND json_valid(m.workingMemory)
    AND ((v.value->>'$.expiresAt') IS NULL OR (v.value->>'$.expiresAt')>unixepoch()*1000)`;
  const evidence=`CREATE VIEW working_memory_evidence AS
    SELECT m.id AS 成員識別碼,${speaker} AS 發言者,f.key AS 依據類型,
      CASE v.value->>'$.source' WHEN 'manual' THEN '手動' ELSE '自動' END AS 寫入方式,
      CAST(v.value->>'$.value' AS TEXT) AS 內容, v.value->>'$.messageId' AS 訊息ID, ${content} AS 原始發言,
      datetime((v.value->>'$.updatedAt')/1000,'unixepoch','+8 hours') AS 更新時間,
      datetime((v.value->>'$.expiresAt')/1000,'unixepoch','+8 hours') AS 到期時間,
      EXISTS(SELECT 1 FROM json_each(m.workingMemory,'$.summary.parts') p,json_each(p.value,'$.ids') i
        WHERE i.value=v.value->>'$.messageId' AND
        COALESCE(m.workingMemory->>'$.summary.expiresAt',9223372036854775807)>unixepoch()*1000) AS 摘要引用
    FROM mastra_resources m JOIN json_each(m.workingMemory,'$.summaryEvidence') f JOIN json_each(f.value) v
    ${join} WHERE ${active}`;
  const facts=`CREATE VIEW working_memory_facts AS
    SELECT m.id AS 成員識別碼, ${speaker} AS 發言者,
      d.分類,d.欄位,d.欄位類型,
      CASE v.value->>'$.source' WHEN 'manual' THEN '手動' ELSE '自動' END AS 寫入方式,
      CAST(v.value->>'$.value' AS TEXT) AS 內容, ${content} AS 原始發言,
      datetime((v.value->>'$.updatedAt')/1000,'unixepoch','+8 hours') AS 更新時間,
      datetime((v.value->>'$.expiresAt')/1000,'unixepoch','+8 hours') AS 到期時間,
      'mastra_resources' AS 資料表
    FROM mastra_resources m JOIN working_memory_fields d ON d.欄位類型 IN ('固定','關係')
    JOIN json_each(m.workingMemory,CASE d.欄位類型 WHEN '固定' THEN '$.profile.'||d.欄位 ELSE '$.relationship' END) v
    ${join} WHERE ${active}
    UNION ALL SELECT 成員識別碼,發言者,'自訂',依據類型,'動態自訂',寫入方式,內容,原始發言,更新時間,到期時間,'mastra_resources'
      FROM working_memory_evidence WHERE 寫入方式='手動'
    UNION ALL SELECT m.id,(SELECT 發言者 FROM working_memory_evidence e WHERE e.成員識別碼=m.id AND 發言者 IS NOT NULL LIMIT 1),
      '個人摘要','個人摘要','摘要',m.workingMemory->>'$.summary.mode',
      (SELECT group_concat(p.value->>'$.text','') FROM json_each(m.workingMemory,'$.summary.parts') p),NULL,
      datetime((m.workingMemory->>'$.summary.updatedAt')/1000,'unixepoch','+8 hours'),
      datetime((m.workingMemory->>'$.summary.expiresAt')/1000,'unixepoch','+8 hours'),'mastra_resources'
      FROM mastra_resources m WHERE m.id GLOB 'discord:*' AND json_type(m.workingMemory,'$.summary')='object'
      AND COALESCE(m.workingMemory->>'$.summary.expiresAt',9223372036854775807)>unixepoch()*1000
    ${legacy?`UNION ALL SELECT l.scope||':'||l.owner,l.owner_name,d.分類,l.key,d.欄位類型,
      CASE l.source WHEN 'manual' THEN '手動' ELSE '自動' END,l.value,NULL,
      datetime(l.updated_at/1000,'unixepoch','+8 hours'),datetime(NULLIF(l.expires_at,0)/1000,'unixepoch','+8 hours'),'facts'
      FROM facts l JOIN working_memory_fields d ON d.欄位=l.key
      WHERE l.expires_at=0 OR l.expires_at>unixepoch()*1000`:""}`;
  const style=`CREATE VIEW working_memory_style_evidence AS
    SELECT m.id AS 成員識別碼, ${speaker} AS 發言者,CAST(f.key AS TEXT) AS 欄位,
      CAST(v.value->>'$.value' AS TEXT) AS 內容,v.value->>'$.observation.channel' AS 頻道ID,
      CAST(v.value->>'$.observation.kind' AS TEXT) AS 類型,
      date((v.value->>'$.observation.since')/1000,'unixepoch','+8 hours') AS 首次出現,
      date((v.value->>'$.updatedAt')/1000,'unixepoch','+8 hours') AS 最後出現,
      v.value->>'$.observation.days' AS 跨日天數,v.value->>'$.observation.hits' AS 出現則數,v.value->>'$.observation.total' AS 本人總則數,
      v.value->>'$.observation.recent' AS 統計時近一年則數,
      v.value->>'$.observation.matchedHits' AS 同日本人則數,v.value->>'$.observation.matchedTotal' AS 同日本人總數,
      v.value->>'$.observation.peerHits' AS 同日他人則數,v.value->>'$.observation.peerTotal' AS 同日他人總數,
      r.value AS 訊息ID, ${content} AS 原始發言
    FROM mastra_resources m JOIN json_each(m.workingMemory,'$.profile') f JOIN json_each(f.value) v
    JOIN json_each(v.value,'$.observation.refs') r
    ${archive?"LEFT JOIN channel_messages c ON c.message_id=r.value AND c.channel_id=(v.value->>'$.observation.channel')":""}
    WHERE ${active} AND f.key IN ('說話習慣','專屬玩笑')`;
  const current=db.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name=?");
  if (current.get("working_memory_fields")?.sql===definitions && current.get("working_memory_facts")?.sql===facts &&
      current.get("working_memory_evidence")?.sql===evidence && current.get("working_memory_style_evidence")?.sql===style) return;
  db.exec("DROP VIEW IF EXISTS working_memory_style_evidence");
  db.exec("DROP VIEW IF EXISTS working_memory_facts; DROP VIEW IF EXISTS working_memory_fields; DROP VIEW IF EXISTS working_memory_evidence;");
  db.exec(definitions);
  db.exec(evidence);
  db.exec(facts);
  db.exec(style);
}

export function configureProfiles(db:DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const update=db.prepare("UPDATE mastra_resources SET workingMemory=? WHERE id=?");
    const rows=db.prepare(`SELECT id,workingMemory FROM mastra_resources
      WHERE id GLOB 'discord:*' AND workingMemory IS NOT NULL AND workingMemory<>''`).all();
    for (const row of rows) {
      const clean=serializeState(stateSchema.parse(JSON.parse(String(row.workingMemory))),Date.now());
      if (row.workingMemory!==clean) update.run(clean,String(row.id));
    }
    installMemoryViews(db);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
