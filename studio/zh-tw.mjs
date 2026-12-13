import { existsSync, readFileSync, readdirSync, writeFileSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { traceGallery } from "./trace-gallery.mjs";
import { join } from "node:path";


const labels = new Map(`
Open navigation menu|開啟導覽選單
Close navigation menu|關閉導覽選單
Search and navigate|搜尋與導覽
Switch agent|切換助理
Agent views|助理檢視
Breadcrumb|導覽路徑
Trace filters|追蹤篩選
Time range|時間範圍
Add filter|新增篩選
Columns|欄位
Start|開始時間
End|結束時間
Primitive type|元件類型
Primitive name|元件名稱
Primitive ID|元件 ID
Outcome|執行結果
Stop reason|結束原因
Tags|標籤
Environment|環境
Service Name|服務名稱
Trace ID|追蹤 ID
Thread ID|對話 ID
Run ID|執行 ID
Duration (ms)|耗時（毫秒）
Time to first chunk (ms)|首段等待（毫秒）
Time to first token (ms)|首個 Token 等待（毫秒）
Agents|AI 助理
Agent|助理
Primitives|開發元件
Prompts|提示詞
Workflows|工作流程
Processors|處理器
MCP Servers|MCP 伺服器
Tools|工具
Connections|連線
Workspaces|工作區
Knowledge|知識庫
Evaluation|評估
Scorers|評分器
Datasets|資料集
Experiments|實驗
Review Queue|待審核
Observability|監控
Metrics|效能指標
Traces|執行追蹤
Trace|追蹤紀錄
Logs|日誌
Settings|設定
Resources|資源
Chat|對話
Threads|對話紀錄
Thread|對話串
New thread|新增對話
New Thread|新增對話
New chat|新增對話
New Chat|新增對話
Start new chat|開始新對話
Delete thread|刪除對話
Search threads|搜尋對話
No threads yet|目前沒有對話
Config|設定
Editor|編輯器
Playground|測試區
Enter your message|輸入訊息
Start dictation|開始語音輸入
Stop dictation|停止語音輸入
Start voice call|開始語音通話
Add attachment|新增附件
Attach files|附加檔案
Request context|請求上下文
Request Context|請求上下文
Run options|執行選項
Run Options|執行選項
Model settings|模型設定
Model Settings|模型設定
Copy session URL|複製工作階段網址
Send|傳送
Stop|停止
Generating…|生成中…
Retry|重試
Regenerate|重新生成
Memory|記憶
Instructions|指令
Description|說明
Name|名稱
Model|模型
Models|模型
Provider|供應商
Temperature|溫度
Max tokens|最大 Token 數
Max Tokens|最大 Token 數
Max steps|最大步數
Max Steps|最大步數
Advanced|進階
General|一般
Appearance|外觀
Theme|主題
Dark|深色
Light|淺色
System|系統
Search|搜尋
Search...|搜尋…
Search…|搜尋…
Filter|篩選
Filters|篩選條件
Clear filters|清除篩選
Reset filters|重設篩選
Last 24 hours|過去 24 小時
Last 7 days|過去 7 天
Last 30 days|過去 30 天
Today|今天
Yesterday|昨天
All|全部
All agents|所有助理
All types|所有類型
Status|狀態
Duration|耗時
Latency|延遲
Time|時間
Timestamp|時間戳記
Started at|開始時間
Start time|開始時間
End time|結束時間
Input|輸入
Output|輸出
Inputs|輸入
Outputs|輸出
Details|詳細資料
Overview|總覽
Metadata|中繼資料
Usage|用量
Token usage|Token 用量
Token Usage|Token 用量
Cost|費用
Total cost|總費用
Spans|執行區段
Tool calls|工具呼叫
Tool Calls|工具呼叫
Tool|工具
Type|類型
Actions|操作
Run|執行
Execute|執行
Test|測試
Create|建立
Add|新增
Edit|編輯
Save|儲存
Save changes|儲存變更
Cancel|取消
Close|關閉
Delete|刪除
Remove|移除
Clear|清除
Copy|複製
Copied|已複製
Refresh|重新整理
Reset|重設
Apply|套用
Back|返回
Next|下一頁
Previous|上一頁
Loading...|載入中…
Loading…|載入中…
No results found|找不到結果
Expand|展開
Collapse|收合
Toggle sidebar|切換側欄
Documentation|使用文件
`.trim().split("\n").map(row => row.split("|")));

const restore = process.argv.includes("--restore");
for (const folder of ["node_modules/mastra/dist/studio", ".mastra/output/studio"]) {
  const dir = fileURLToPath(new URL("./" + folder + "/assets/", import.meta.url));
  if (!existsSync(dir)) continue;
  const files = readdirSync(dir).filter(name => /^main-[\w-]+\.js$/.test(name));
  if (!files.length) console.warn("找不到 Studio 主程式，請確認新版檔案結構。");
  for (const name of files) {
    const file = join(dir, name);
    const backup = file + ".original";
    if (restore) {
      if (existsSync(backup)) copyFileSync(backup, file);
      continue;
    }
    const current = readFileSync(file, "utf8");
    if (!current.includes("/* dafeiyu-zh-TW */")) copyFileSync(file, backup);
    if (!existsSync(backup)) continue;
    const source = readFileSync(backup, "utf8");
    let count = 0;
    // 僅處理靜態顯示屬性，避免改動 API 識別字、動態資料或對話。
    const result = source.replace(/(\b(?:children|tooltip|label|heading|placeholder|title|long|leftDrawerLabel|rootEntityType|entityName|entityId|status|outcome|stopReason|tags|environment|serviceName|traceId|threadId|runId|durationMs|timeToFirstChunkMs|timeToFirstTokenMs|startedAt|startTime|name):|"aria-label":|(?:shareLabel|shareTooltip|label|"aria-label"):\w+=)\x60([^\x60$\n]{1,64})\x60/g,
      (all, prop, key, pos) => {
        if (!labels.has(key)) return all;
        if (prop === "name:" && !source.startsWith(",url:", pos + all.length)) return all;
        count++;
        return prop + JSON.stringify(labels.get(key));
      })
      .replaceAll('?`Enter your message`', '?"輸入訊息"')
      .replaceAll('children:[`What can `,', 'children:["今天想請",')
      .replaceAll('` do for you today?`', '"幫你做什麼？"')
      .replaceAll('?`Stop dictation`:`Start dictation`', '?"停止語音輸入":"開始語音輸入"')
      .replaceAll('?`Send`', '?"傳送"')
      .replaceAll(':`Send`', ':"傳送"')
      .replaceAll('children:`Model: `', 'children:"模型："');
    if (!count) { console.warn("未找到可翻譯的顯示屬性，沿用原版。"); continue; }
    const input = /children:\[(\(0,(\w+)\.jsx\)\(\w+,\{label:(?:"輸入"|\x60Input\x60),raw:(\w+)\.input,hasPreview:)/g;
    const matches = [...result.matchAll(input)];
    if (matches.length !== 1) console.warn("未找到唯一的 Trace Input 元件，略過圖片預覽。");
    const ui = matches.length === 1 ? result.replace(input, (_, child, runtime, span) =>
      "children:[(" + traceGallery.toString() + ")(" + runtime + ".jsx," + span + ")," + child) : result;
    const patched = "/* dafeiyu-zh-TW */\n" + ui;
    if (current !== patched) writeFileSync(file, patched);
    console.log("Studio 繁中介面：" + count + " 個顯示文字位置");
  }
}
