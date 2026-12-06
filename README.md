# 大肥魚 Discord 機器人

大肥魚是使用繁體中文互動的 Discord AI 夥伴，可自訂角色個性與說話風格。

## 功能說明

- 只在**明確列入白名單的伺服器頻道**中運作，被標記（mention）或被回覆（reply）時才會回應。
- 忽略所有機器人、Webhook、系統訊息與私訊。
- 多則提問同時到達時會依序處理，等待數量設有上限；單一請求失敗不會影響後續對話。
- 每個頻道分別保留近期對話，重啟後清空；對話過多時先移除較舊內容，單則問題過長時會截短。
- 長回覆會自動分成多則訊息傳送。
- 呼叫模型逾時或發生錯誤時，回覆友善的繁體中文提示。
- 所有回覆關閉標記通知（不會觸發 @everyone、@here、使用者或身分組通知）。
- 支援終端機聊天，不需要 Discord Token 即可對話，並可透過指令保存、更新、查看與刪除記憶（不會自動記錄整段聊天）。

## 需求

- Node.js 24 以上
- 可存取的模型服務，提供 OpenAI 相容的 Chat Completions API

終端機記憶使用 Node.js 內建的 SQLite，直接存成單一檔案，不需要另外安裝或啟動資料庫服務。

## 安裝與設定

```sh
npm ci
```

安裝專案所需的套件。

```sh
cp .env.example .env
```

複製設定檔範本，準備填入環境設定。

編輯 `.env`，依下表填入設定。

| 變數 | 說明 | 設定方式／預設值 |
| --- | --- | --- |
| `LLM_API_URL` | 完整 Chat Completions 端點網址 | 必填 |
| `LLM_MODEL` | 服務提供的模型 ID | 必填 |
| `LLM_API_KEY` | 模型服務的 API 金鑰 | 服務需要認證時填入，否則留空 |
| `LLM_CONTEXT_TOKENS` | 模型一次能處理的文字總量，包含角色設定、對話與回答；依模型設定填寫 | `4096` |
| `LLM_MAX_OUTPUT_TOKENS` | 每次回答的長度上限，不可超過 `LLM_CONTEXT_TOKENS` 的一半 | `512` |
| `LLM_TIMEOUT_MS` | API 逾時（毫秒） | `60000` |
| `LLM_TEMPERATURE` | 取樣溫度 | `0.8` |
| `PERSONA_PATH` | 人設檔，相對路徑以專案根目錄為基準 | `personas/dafeiyu.md` |
| `HISTORY_MAX_MESSAGES` | 每頻道保留訊息數 | `16` |
| `QUEUE_MAX_PENDING` | 等待回覆的請求上限（含處理中） | `8` |
| `CONVERT_TO_TRADITIONAL` | 自動將模型回覆的簡體字與慣用語轉為台灣繁體（跳過程式碼區塊） | `true` |
| `MEMORY_ENABLED` | 終端機聊天是否啟用明確記憶 | `true` |
| `MEMORY_DB_PATH` | 記憶檔路徑，以專案根目錄為基準 | `data/memories.sqlite` |
| `MEMORY_TTL_DAYS` | `0` 為永久保存；也可填入保存天數，更新同名項目重新起算 | `0` |
| `DISCORD_TOKEN` | 官方 Bot Token（僅 Discord 模式） | 無 |
| `ALLOWED_CHANNELS` | 允許的頻道 ID，逗號分隔（Discord 模式必填） | 無 |

環境變數優先於 `.env`。`.env` 固定從專案根目錄讀取，不受目前工作目錄影響。

`LLM_CONTEXT_TOKENS` 限制模型一次可處理的文字量（token 是模型計算文字長度的單位，不等於字數）。程式會先留出回答空間，再依序加入角色設定、這次的問題、放得下的參考記憶與近期對話；較舊的對話會優先捨棄。

## 終端機聊天

```sh
npm run chat
```

啟動終端機聊天，直接在終端機輸入文字即可與大肥魚對話，不經過 Discord，也不需要 Discord Token。

```sh
npm run chat:dist
```

自動建置後啟動終端機聊天，不需要另外執行 build。

```text
/help
```

查看所有可用的終端機指令。

```text
/reset
```

清除這次執行的短期對話，保留已儲存的記憶。

```text
/exit
```

結束聊天並關閉程式。

### 終端機記憶指令

```text
/remember 暱稱=小明
```

儲存一項記憶，格式為 `/remember 名稱=內容`。再次使用相同名稱會更新原本的內容。

```text
/memories
```

查看已儲存的全部記憶。

```text
/forget 喜好
```

刪除指定名稱的記憶；這個例子會刪除「喜好」。

```text
/forget-all
```

刪除已儲存的全部記憶，並清除這次的對話內容。

修改記憶後，大肥魚會從新的對話開始，避免繼續使用舊資訊。其他已儲存的記憶仍會保留。

記憶預設永久保留，直到你更新或刪除。若想自動到期，可將 `MEMORY_TTL_DAYS` 設成保存天數。

記憶檔儲存在執行程式的電腦或伺服器上，位置由 `MEMORY_DB_PATH` 指定。終端機聊天使用固定的程式內身分，使用同一份記憶檔的人都會讀取同一組記憶，不會依電腦登入帳號分開。

需要備份時，先關閉聊天程式，再複製記憶檔。還原時也先關閉程式，再換回備份檔。記憶檔未加密，請勿存入密碼或 API 金鑰。

## 啟動 Discord 機器人

1. 到 Discord Developer Portal 建立應用程式與官方 Bot 帳號。
2. 在 Bot 設定中啟用 **Message Content Intent**（特權 Intent）。
3. 以 OAuth2 邀請機器人進伺服器，權限至少需要：檢視頻道、傳送訊息、讀取訊息歷史。
4. 開啟 Discord 開發者模式，複製要開放的頻道 ID，填入 `.env` 的 `ALLOWED_CHANNELS`，並填入 `DISCORD_TOKEN`。
5. 啟動：

   ```sh
   npm start
   ```

   自動建置後啟動 Discord 機器人。開發時可改用 `npm run dev`，直接執行原始碼。

未設定 `ALLOWED_CHANNELS` 或 `DISCORD_TOKEN` 時，程式會直接中止並說明原因，不會登入。

討論串有獨立的頻道 ID，需另外填入 `ALLOWED_CHANNELS`。多人對話會附上發言者的顯示名稱，協助模型辨認說話者。

## 測試與建置

```sh
npm test
```

執行自動化測試。

```sh
npm run typecheck
```

檢查 TypeScript 型別。

```sh
npm run build
```

將程式建置到 `dist/` 目錄。

## 疑難排解

- 機器人不回應：確認頻道 ID 在 `ALLOWED_CHANNELS`、有標記機器人或回覆其訊息，且已啟用 Message Content Intent。
- 回覆「無法連線」：確認模型服務可存取，且 `LLM_API_URL` 正確。
- 回覆「模型服務回報錯誤」：確認 `LLM_MODEL` 與 `LLM_API_KEY` 正確。
- 回覆「逾時」：調高 `LLM_TIMEOUT_MS`，或降低 `LLM_MAX_OUTPUT_TOKENS`。
