import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { LibSQLStore } from "@mastra/libsql";
import { directory, cancellable } from "./env.js";
import { ProfileLab } from "../src/profile/working.js";
import { InferenceQueue } from "./priority.js";

const messages: Record<string,string> = {
  saved:"已更新", forgotten:"已移除", review:"有待確認項目", ignored:"未更新",
  missing:"沒有符合項目", stale:"舊訊息已略過", full:"欄位已滿", show:"查詢完成",
  dismissed:"已略過候選", restored:"已還原上一筆自動變更", unavailable:"沒有可安全還原的自動變更",
};
async function run() {
  mkdirSync(directory,{recursive:true});
  const storage=new LibSQLStore({id:"personal-preview",url:process.argv.includes("--volatile")?":memory:":pathToFileURL(join(directory,"lab.db")).href});
  await storage.init();
  const queue=new InferenceQueue();
  const lab=new ProfileLab(storage,queue.auxiliary(cancellable));
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  console.log("C 方案獨立測試。只用虛構範例，請勿輸入敏感資料。輸入「我的記憶」「待確認」「記憶歷史」「還原上一筆」「結束」。");
  try {
    for await (const line of lines) {
      const text=line.trim();
      if (!text) continue;
      if (text==="結束") break;
      try {
        const role=text.startsWith("/bot ")? "assistant":text.startsWith("/other ")? "other":"self";
        const result=await lab.turn("local-preview",{text:role==="self"?text:text.slice(text.indexOf(" ")+1),role,id:randomUUID(),at:Date.now()});
        if (role!=="self") continue;
        if (text==="我的記憶") {
          const entries=Object.entries(result.profile);
          if (!entries.length) console.log("個人檔案是空的");
          for (const [name,items] of entries)
            console.log(name,items.map(e=>e.value+(e.source==="manual"?"（手動）":"")).join("、"));
        } else if (text==="待確認") {
          if (!result.pending.length) console.log("沒有待確認項目");
          for (const p of result.pending) console.log("記住 "+p.field+"="+p.value+"　或　略過 "+p.field);
        } else if (text==="記憶歷史") {
          if (!result.history.length) console.log("尚無變更紀錄");
          for(const entry of result.history) {
            const names=new Set([...Object.keys(entry.before),...Object.keys(entry.after)]);
            for(const name of names) {
              const list=(p:typeof entry.before)=>Object.entries(p).find(([key])=>key===name)?.[1].map(e=>e.value).join("、")??"無";
              console.log(new Date(entry.at).toLocaleString("zh-TW",{timeZone:"Asia/Taipei"}),entry.reason,entry.actions.join("、"),name,list(entry.before),"→",list(entry.after));
            }
          }
        } else console.log(messages[result.status]??"未更新",result.decisions.map(d=>[d.op,d.field].join(" ")).join("、"));
      } catch {
        console.error("無法完成記憶處理，請用「我的記憶」核對狀態。");
        process.exitCode=1;
      }
    }
  } finally {
    lines.close();
    await storage.close();
  }
}
run().catch(()=>{console.error("無法開啟獨立記憶測試。");process.exitCode=1;});
