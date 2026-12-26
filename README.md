# 大肥魚 Discord 機器人

大肥魚是使用繁體中文互動的 Discord AI 夥伴，可自訂角色個性與說話風格。

## 功能說明

- 公開文字回覆依 **Discord 頻道權限**（檢視頻道與傳送訊息）運作，被標記（mention）、被回覆（reply）或點到名字時才會回應；歷史存檔與自動記憶由 `MEMORY_CHANNELS` 獨立控制，斜線指令則支援黑／白名單模式。
- 忽略所有機器人、Webhook、系統訊息與私訊。
- 多則提問同時到達時會依序處理，等待數量設有上限；單一請求失敗不會影響後續對話。
- 每個頻道分別參考近期對話；Discord 模式會同時讀取頻道最新既有訊息，並在啟用歷史資料庫時從過往紀錄檢索相關內容，重啟後仍能銜接。
- 支援個人記憶（終端機聊天與 Discord 斜線指令皆可使用），除了手動新增、查看與刪除，也會在啟動同步頻道歷史及每次回覆後於背景自動整理個人記憶；Discord 個人記憶依伺服器與個人隔離，指令回覆僅本人可見。
- 支援工具呼叫（預設啟用目前台灣日期時間查詢），可依設定切換 Tavily 或自架 SearXNG 進行即時聯網搜尋。
- 支援 Discord 圖片理解（共用同一組模型服務；可由設定開關，並限制圖片格式、張數、大小與下載逾時）。
- 支援 Discord 語音頻道連線與中文雙向語音對話（支援 DAVE 端對端加密、本機 CPU 語音辨識與可切換語音合成，支援喚醒詞、按句播放、插話中止與聲線試聽；收音僅於記憶體處理，預設不保存原始錄音）。
- 支援 Live2D（VTube Studio 本機 API 轉接層），可依實際播放語音驅動嘴型、於停止或斷線時歸零閉合，並支援待機眨眼微動與表情切換；另可啟用 OBS 透明即時字幕與狀態疊加頁。換模與本機試配請看 [Live2D 換模指南](docs/live2d.md)。
- 長回覆會自動分成多則訊息傳送。
- 呼叫模型逾時或發生錯誤時，回覆友善的繁體中文提示。
- 所有回覆關閉標記通知（不會觸發 @everyone、@here、使用者或身分組通知）。
- 支援終端機聊天，不需要 Discord Token 即可對話。
- 提供模擬成員的本機唯讀 Debug 模式（`npm run debug:chat`），可在不連線 Discord、不寫入資料庫的前提下測試大肥魚對不同成員或陌生人的回話（僅通過單元測試與本機整合測試，未經真實 Discord 驗收）。

## 需求

- Node.js 24 以上
- 可存取的模型服務，提供 OpenAI 相容的 Chat Completions API

個人記憶與 Discord 頻道歷史皆使用 Node.js 內建的 SQLite，直接存成單一檔案，不需要另外安裝或啟動資料庫服務。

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
| `LLM_KEEPALIVE_MS` | 模型 API 閒置連線的保持時間（毫秒，`1000`～`3600000`）；保持連線可省去每輪對話重新握手的延遲，連線若已被對端關閉會自動重試一次 | `600000`（10 分鐘） |
| `LLM_TEMPERATURE` | 取樣溫度 | `0.8` |
| `LLM_REASONING_EFFORT` | 選填，主對話思考強度（`none`、`low`、`medium`、`high`） | 留空（由模型服務決定） |
| `LLM_AUX_REASONING_EFFORT` | 選填，背景輔助任務（記憶整理、RAG 判斷、頻道小日記）思考強度（`none`、`low`、`medium`、`high`） | 留空（主對話有開思考時自動用 `none`） |
| `PERSONA_PATH` | 人設檔，相對路徑以專案根目錄為基準 | `personas/dafeiyu.md` |
| `HISTORY_MAX_MESSAGES` | 每頻道帶入的近期訊息數（整批重建 prompt 時的則數；延續期間只會更多） | `16` |
| `MASTRA_TRACE_CONTENT` | 開啟時，Bot 會在本機追蹤庫保留遮罩後的提問、回覆、模型輸入、工具參數和結果。設為 `false` 僅保留步驟和用量。切換設定不會改寫既有追蹤 | `true` |
| `MASTRA_BOT_ENABLED` | Discord 主對話使用 Mastra Workflow 與 Agent。請先執行 `npm --prefix studio ci`，初始化失敗會警告並沿用原流程 | `true` |
| `MASTRA_STUDIO_AUTOSTART` | Windows 的 Discord Bot 啟用 Mastra 時會一併啟動本機 [Studio](studio/README.md)，就緒後會在終端機顯示管理介面及執行追蹤網址 | `true` |
| `PROMPT_CACHE_LAYOUT` | 是否採用利於模型服務對話快取的「逐字稿追加」版面：同一頻道每輪沿用上一輪實際送出的內容，只往後追加新的部分（詳見下方「模型輸入組成」）。`false` 完全回到舊順序（每輪重組整份 prompt，變動內容在最前面，模型服務每輪都要重讀整段） | `true` |
| `QUEUE_MAX_PENDING` | 等待回覆的請求上限（含處理中） | `8` |
| `CONVERT_TO_TRADITIONAL` | 自動將模型回覆的簡體字與慣用語轉為台灣繁體（跳過程式碼區塊） | `true` |
| `BUDGET_USER_MAX_PCT` | 本次提問可佔剩餘空間的上限百分比（10～80；短問句只用實際長度） | `40` |
| `BUDGET_MEMORY_PCT` | 個人記憶的空間比例（與下兩項總和須為 100） | `30` |
| `BUDGET_ARCHIVE_PCT` | 歷史與成員 RAG 檢索的空間比例 | `25` |
| `BUDGET_HISTORY_PCT` | 近期頻道對話的空間比例 | `45` |
| `DB_PATH` | SQLite 資料庫路徑（個人記憶與頻道歷史共用，以專案根目錄為基準） | `data/dafeiyu.sqlite` |
| `MEMORY_ENABLED` | 是否啟用個人記憶（終端機與 Discord 共用） | `true` |
| `MASTRA_WORKING_MEMORY_ENABLED` | 開啟 Discord 結構化個人記憶（需要 Mastra 與個人記憶）。[使用說明](studio/README.md#discord-個人記憶) | `true` |
| `AUTO_MEMORY_ENABLED` | 是否背景整理個人記憶（需同時啟用 `MEMORY_ENABLED`） | `true` |
| `MASTRA_MEMORY_AUTO_REPLAY` | 啟動時自動整理已同步的記憶頻道歷史。需要 Working Memory、`AUTO_MEMORY_ENABLED` 及 `ARCHIVE_ENABLED`。關閉後仍可整理即時文字對話 | `true` |
| `AUTO_MEMORY_CONCURRENCY` | 歷史記憶背景整理時同時處理的成員數（1～8；單槽本機模型建議維持 `1`，雲端或多併發服務可調至 `2`～`4`） | `1` |
| `MEMORY_TTL_DAYS` | `0` 為永久保存；也可填入保存天數，更新同名項目重新起算 | `0` |
| `MEMORY_MAX_FACTS_PER_USER` | 每位使用者在單一伺服器最多可保存的個人記憶筆數（1～500；超出對話預算時優先帶入手動與最新記憶） | `50` |
| `MEMORY_MAX_KEY_CHARS` / `MEMORY_MAX_VALUE_CHARS` | 單筆記憶名稱（5～60 字）與內容（20～1000 字）的字數上限 | `20` / `160` |
| `ARCHIVE_ENABLED` | Discord 是否將記憶頻道（`MEMORY_CHANNELS`）歷史存入資料庫供檢索 | `true` |
| `ARCHIVE_MAX_BACKFILL` | 啟動時每個記憶頻道最多往回同步的既有訊息數（`0` 為全部同步） | `2000` |
| `DISCORD_TOKEN` | 官方 Bot Token（僅 Discord 模式） | 無 |
| `DISCORD_ACTIVITY_AWARENESS_ENABLED` | 將當前頻道可見成員的遊戲／螢幕分享狀態加入文字與語音回答；需先開啟 Presence Intent | `false` |
| `MEMORY_CHANNELS` | 允許同步歷史、自動整理個人記憶與撰寫小日記的頻道 ID，逗號分隔（選填；舊版 `ALLOWED_CHANNELS` 仍會向下相容） | 留空（不自動存檔） |
| `COMMAND_CHANNEL_MODE` | 斜線指令頻道控管模式：`blacklist`（預設，排除清單外全開）或 `whitelist`（僅開清單內頻道） | `blacklist` |
| `COMMAND_CHANNELS` | 搭配 `COMMAND_CHANNEL_MODE` 的斜線指令黑／白名單頻道 ID，逗號分隔 | 留空 |
| `USER_COOLDOWN_MS` | 同一使用者在 Discord 重複觸發的冷卻時間（毫秒，`0` 為不限制） | `3000` |
| `TOOLS_ENABLED` | 是否啟用模型工具呼叫（含目前日期時間與聯網搜尋） | `true` |
| `THREADS_ACCESS_TOKEN` | 選填。填入取得 `threads_basic`、`threads_keyword_search` 權限的 Meta Threads 使用者存取權杖，重啟後可問「幫我查脆上最近怎麼討論台北捷運」。需開啟 `TOOLS_ENABLED`，可與一般網搜並用，共用搜尋筆數與逾時設定。查詢關鍵字會送到 Meta，只讀取公開貼文。權杖僅存本機，失效時需更新。 | 留空（停用） |
| `SEARCH_PROVIDER` | 聯網搜尋服務：`tavily`、`searxng`，或留空停用 | 留空（停用） |
| `TAVILY_API_KEY` | Tavily API 金鑰（`SEARCH_PROVIDER=tavily` 時必填） | 無 |
| `SEARXNG_URL` | 自架 SearXNG 網址（`SEARCH_PROVIDER=searxng` 時必填） | 無 |
| `SEARCH_MAX_RESULTS` | 每次聯網搜尋最多回傳幾筆結果（1～8） | `4` |
| `SEARCH_TIMEOUT_MS` | 聯網搜尋逾時（毫秒） | `15000` |
| `VISION_ENABLED` | 是否啟用 Discord 圖片理解（共用上方同一組 `LLM_*` 模型，需確認模型支援視覺） | `false` |
| `VISION_MAX_IMAGES` | 每次提問最多同時讀取幾張圖（1～4） | `2` |
| `VISION_MAX_IMAGE_MB` | 單張圖片大小上限（MB，1～20） | `5` |
| `VISION_DOWNLOAD_TIMEOUT_MS` | 下載 Discord 圖片附件的逾時（毫秒） | `15000` |
| `VOICE_ENABLED` | 是否啟用 Discord 語音連線與收放音指令（支援 DAVE 加密） | `false` |
| `VOICE_DYNAMIC_ENDPOINT` | 啟用 Silero 人聲偵測和暫稿句尾規則。`VOICE_SILENCE_MS` 為等待上限，建議 1000；設為 200 將無法延長等待。`VOICE_VAD_MODEL` 可指定 [Silero 模型](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx) 路徑，Windows 預設 `%LOCALAPPDATA%/Dafeiyu/silero_vad.onnx`。缺少模型時回到固定停頓。 | `false` |
| `VOICE_SILENCE_MS` | 語音停頓多久判定為一句話結束（毫秒，200～5000） | `1000` |
| `VOICE_MAX_SEGMENT_SEC` | 單段收音最長秒數（5～120，僅記憶體處理不存檔） | `30` |
| `VOICE_WAKE_WORDS` | 語音喚醒詞，逗號分隔（留空為開口直聊，例如 `大肥魚,肥魚`） | 留空（直聊） |
| `VOICE_SINGING_CONFIG` | 選用的本機點歌設定，檔案不存在時停用 | `data/singing/config.json` |
| `GEMINI_API_KEY` | 選用 `gemini-live` 時必填。每段發話會透過 FFmpeg SoXR 轉成 16 kHz 單聲道，串流傳送至 Google Gemini Transcribe Live 1，自動辨識語言。連線設定階段遇到 WebSocket 1011 時用同一模型重試一次，仍無定稿就捨棄該段，不切換模型。 | 空 |
| `GEMINI_ASR_DYNAMIC_VOCABULARY` | Gemini 每次發話會附上同語音頻道真人暱稱、已啟用活動感知時的可見遊戲名稱，以及同伺服器近 10 分鐘文字互動命中的內建遊戲詞彙。僅在本機比對聊天文字。設為 `false` 只送手動詞彙。 | `true` |
| `GEMINI_ASR_CUSTOM_VOCABULARY` | 以逗號分隔遊戲術語與暱稱，最多 1,000 個，會隨連線送至 Google。 | `大肥魚,Discord` |
| `ASR_PROVIDER` | 語音辨識來源：`gemini-live`、`sherpa`（本機 CPU SenseVoice，需執行 `npm run download:asr`）、`sherpa-qwen3`（本機 CPU Qwen3-ASR 0.6B，較準但較慢，需執行 `npm run download:asr:qwen3`，見下方「語音辨識模型取捨」）、`openai` 或 `none` | `sherpa` |
| `ASR_MODEL_DIR` | 本機 SenseVoice 模型目錄（`ASR_PROVIDER=sherpa`） | `data/models/sense-voice` |
| `ASR_QWEN3_MODEL_DIR` | 本機 Qwen3-ASR 模型目錄（`ASR_PROVIDER=sherpa-qwen3`） | `data/models/qwen3-asr-0.6b` |
| `ASR_QWEN3_HOTWORDS` | Qwen3-ASR 熱詞，以逗號分隔（例：`大肥魚,肥魚`），僅 `ASR_PROVIDER=sherpa-qwen3` 時生效。用來提高機器人名字等專有名詞的辨識率，見下方「語音辨識模型取捨」 | 空（不使用） |
| `ASR_LANGUAGE` | 辨識語言提示：`zh`、`en`、`ja`、`ko`、`yue` 或 `auto`。僅為偏好提示，設 `zh` 時整句日文／英文通常仍會照原語言輸出；`auto` 對很短的句子較容易誤判語言，同一句內混講仍不可靠。`sherpa-qwen3` 另接受其他 Qwen3-ASR 語言代碼（如 `fr`、`de`）或英文全名，建議用 `auto` 讓模型自行判斷中英日 | `zh`（`sherpa-qwen3` 為 `auto`） |
| `ASR_THREADS` | 本機 CPU 辨識執行緒數（1～16） | `4` |
| `ASR_API_URL` / `ASR_MODEL` / `ASR_API_KEY` | `ASR_PROVIDER=openai` 時的轉錄端點、模型與選填金鑰 | 無 |
| `TTS_PROVIDER` | 語音合成來源：`edge`、`openai`、`fish-rvc`（本機常駐 Fish Speech + RVC 多語聲線）、`gpt-sovits`（本機常駐 GPT-SoVITS 多語聲線，不經 RVC，見下方「GPT-SoVITS 本機語音合成」）或 `none` | `edge` |
| `TTS_VOICE` | 語音聲線（預設 `zh-TW-HsiaoYuNeural`，另可選 `zh-TW-HsiaoChenNeural`、`zh-CN-YunxiNeural`、`zh-CN-YunjianNeural` 或自訂） | `zh-TW-HsiaoYuNeural` |
| `TTS_RATE` / `TTS_PITCH` | Edge-TTS 語速與音調微調 | `+0%` / `+0Hz` |
| `TTS_API_URL` / `TTS_MODEL` / `TTS_API_KEY` | `TTS_PROVIDER=openai` 時的語音合成端點、模型與選填金鑰 | 無 |
| `TTS_FISH_*` / `TTS_RVC_*` | `TTS_PROVIDER=fish-rvc` 時的兩個 Python 環境、Fish Speech 與 RVC 模型／參考音訊路徑、各語系音高偏移、預熱開關與可選的 `TTS_FISH_COMPILE` 編譯加速（詳見 `.env.example`） | 留空 |
| `TTS_FISH_REF_AUDIO_ZH` / `TTS_FISH_REF_TEXT_ZH`、`TTS_FISH_REF_AUDIO_JA` / `TTS_FISH_REF_TEXT_JA` | 選填的中文、日文專屬參考音訊與逐字稿（須成對設定）；未設定的語言沿用 `TTS_FISH_REF_AUDIO`。音高偏移與參考音訊綁定，換參考後須重新量測該語言的 `TTS_FISH_PITCH_*`（例：台灣腔女聲參考可試 zh `+6`、日文參考可試 ja `+3`，請依實際音高調整） | 留空 |
| `TTS_FISH_TW_PARTICLES` | 送進 Fish Speech 前替換中文段的台灣語氣詞（喔→哦、欸→诶、句尾的囉／嘍→咯；哈囉、囉嗦等詞彙不換），只影響語音合成文字 | `false` |
| `TTS_GSV_PYTHON` / `TTS_GSV_REPO` | `TTS_PROVIDER=gpt-sovits` 時必填：GPT-SoVITS 專用 Python 直譯器與原始碼目錄 | 留空 |
| `TTS_GSV_VERSION` | GPT-SoVITS 模型版本（大小寫須一致；目前只有 `v2ProPlus` 做過本機整合測試） | `v2ProPlus` |
| `TTS_GSV_REF_AUDIO` / `TTS_GSV_REF_TEXT` / `TTS_GSV_REF_LANG` | `TTS_PROVIDER=gpt-sovits` 時必填的參考音訊（3～10 秒）與 UTF-8 逐字稿，以及逐字稿語言（`zh`、`ja`、`en`） | 留空 / 留空 / `zh` |
| `TTS_GSV_READINGS` | 選填的自訂中文讀音表（JSON）；留空使用內建的 `scripts/tts/gsv-readings.zh-tw.json` | 留空 |
| `TTS_GSV_DEVICE` / `TTS_GSV_SEED` / `TTS_GSV_SPEED` | 推論裝置（`cuda`、`cpu`）、隨機種子與語速倍率（0.5～2） | `cuda` / `42` / `1.0` |
| `TTS_GSV_TOP_K` / `TTS_GSV_TOP_P` / `TTS_GSV_TEMPERATURE` / `TTS_GSV_REPETITION_PENALTY` | 語意取樣參數（1～100、0.05～1、0.05～2、1～2）；調低可減少吞音與發音模糊 | `15` / `1` / `1` / `1.35` |
| `TTS_GSV_CLARITY_EQ` / `TTS_GSV_CLARITY_EQ_PROFILE` | 語音清晰度等化強度（0～1，0 為關閉）與曲線（`v1`、`claude`、`claude-noshelf`、`natural`、`natural-noshelf`）；在音量正規化前衰減悶濁並微提子音清晰頻段 | `0` / `v1` |
| `TTS_GSV_EMOTIONS` / `TTS_GSV_EMOTION_MODE` | 選填：依情緒切換的參考音清單（`名稱=參考音路徑[,text=…][,mode=…][,speed=…]`，以分號分隔），以及預設的音色來源（`self`、`anchor`、`blend`）；詳見下方「依情緒切換參考音」 | 留空 / `self` |
| `TTS_GSV_MIXED_LANG` | 一句話裡有多種語言時的合成方式：`single`（整句一次念完，失敗時該句自動改用分段）或 `segments`（各段分開合成，修掉接縫的空白）；單一語言的句子不受影響 | `single` |
| `TTS_GSV_PAUSE_REPAIR` | v2ProPlus 中文輕聲「的」後疑似多餘的句內停頓修正；依模型對齊訊號刪除候選語音代碼再解碼，最多三次，不跨標點與已知語言邊界。可設 `false` 保留原始節奏；自然度需自行試聽 | `true` |
| `TTS_GSV_TARGET_RMS` | 輸出音量目標（有聲音框的 RMS，0～0.5；`0` 表示不調整），調整後保證不削波 | `0.1` |
| `TTS_GSV_MAX_PENDING` / `TTS_GSV_STARTUP_TIMEOUT_MS` / `TTS_GSV_WARMUP` | 合成佇列上限、worker 啟動逾時（毫秒）與是否在機器人啟動時就先載入模型 | `6` / `120000` / `false` |
| `VTS_ENABLED` | 是否啟用 VTube Studio Live2D 轉接層（註冊 `/live2d` 指令並連動語音嘴型） | `false` |
| `VTS_WS_URL` | VTube Studio 本機 WebSocket API 位址 | `ws://127.0.0.1:8001` |
| `VTS_TOKEN_PATH` | 外掛認證權杖存檔路徑（放本機，不提交） | `data/vts-token.txt` |
| `VTS_IDLE_MOTION` | 是否啟用待機自然呼吸微動與眨眼 | `true` |
| `VTS_LIPSYNC_GAIN` | 語音驅動嘴型的靈敏度（0.5～15） | `7.5` |
| `VTS_EXPRESSION_AUTO_RESET_MS` | 切換表情後自動淡出恢復預設的毫秒數（`0` 為停用自動恢復） | `18000` |
| `VTS_AUTO_DISCOVER` | 是否探索 VTS 目前模型的表情與動畫快捷鍵，供通用行為比對。換模型時自動重掃 | `true` |
| `VTS_EXCLUDE_ACTIONS` | 選填，排除不想讓模型觸發的表情或快捷鍵關鍵字（逗號分隔） | 留空 |
| `VTS_EXPRESSIONS` | 選填，表情中文別名與 `.exp3.json` 對應表（`VTS_AUTO_DISCOVER=false` 時作為嚴格白名單） | 留空 |
| `OVERLAY_ENABLED` | 是否啟用 OBS 透明即時字幕與狀態疊加頁（本機 HTTP＋SSE，網址可附 `?scale=1.5`、`?font=56`、`?width=1600` 調整尺寸） | `false` |
| `OVERLAY_HOST` | 疊加頁監聽位址（預設僅限本機存取） | `127.0.0.1` |
| `OVERLAY_PORT` | 疊加頁監聽埠號（1024～65535） | `3030` |
| `OVERLAY_FADE_MS` | 說完後字幕自動淡出毫秒數（1000～60000） | `6000` |
| `ACTIVITY_ENABLED` | 是否啟用 Discord Activity 多語音房內嵌舞台與點歌控制列（各伺服器獨立 Live2D／字幕，不需開 VTube Studio 或 OBS） | `false` |
| `ACTIVITY_HOST` / `ACTIVITY_PORT` | Activity 舞台伺服器本機監聽位址與埠號（搭配 Cloudflare Tunnel 轉發，免對外開 Port） | `127.0.0.1` / `3031` |
| `ACTIVITY_FADE_MS` | Activity 舞台字幕自動淡出毫秒數（1000～60000） | `6000` |
| `DISCORD_CLIENT_ID` / `DISCORD_CLIENT_SECRET` | Discord App OAuth2 編號與密鑰（`ACTIVITY_ENABLED=true` 時必填） | 留空 |
| `ACTIVITY_MODEL_DIR` | 單一 Live2D 模型資料夾或指定 `.model3.json`，留空使用動態語音舞台 | 留空 |
| `ACTIVITY_VENDOR_DIR` | 網頁 Live2D 前端元件目錄（可執行 `npm run download:activity` 自動下載） | `data/activity-vendor` |
| `ACTIVITY_STRICT_VOICE_CHECK` | 是否限制觀看者必須正在對應語音頻道內才能加入該房推播；啟用時離開語音頻道會即時中斷舞台連線（舞台憑證到期一律中斷並自動重新驗證） | `true` |
| `ACTIVITY_DEV_PREVIEW` | 僅供本機瀏覽器預覽用（`ACTIVITY_HOST` 必須為 loopback，只接受本機直連、不經 Tunnel 的請求，且只能看到 `dev:` 預覽房），正式對外應維持關閉 | `false` |
| `DISCORD_BURST_REPLY` | 短篇文字回覆拆成 2～3 則短訊並搭配「正在輸入…」停頓（不拆程式碼區塊） | `true` |
| `DISCORD_REACTIONS_ENABLED` | 允許模型偶爾對原訊息加一個 Unicode 或本伺服器自訂表情。與 `VISION_ENABLED` 同時開啟時，會將伺服器表情拼圖交給已設定的模型做背景辨識 | `true` |
| `DISCORD_PRESENCE_ENABLED` | 依台灣時段自動同步 Discord 線上狀態與作息 | `true` |
| `LIVENESS_MOOD_ENABLED` | 同頻道依成員延續心情，火氣最多保留 5 分鐘，多人語音同輪不共用 | `true` |
| `DIARY_ENABLED` | 啟用每日頻道觀察小日記（背景閒置寫入資料庫） | `true` |
| `FOLLOWUP_ENABLED` | 允許偶發補話（受每頻道冷卻保護） | `true` |
| `FOLLOWUP_COOLDOWN_MS` | 偶發補話每頻道最小間隔（毫秒） | `300000` |
| `NAME_TRIGGER_WORDS` | 白名單頻道中未標記也自動回嘴的稱呼詞（逗號分隔，留空停用） | `大肥魚,肥魚` |
| `NAME_TRIGGER_COOLDOWN_MS` | 未標記名字插嘴的每頻道最小間隔（毫秒） | `45000` |

環境變數優先於 `.env`。`.env` 固定從專案根目錄讀取，不受目前工作目錄影響。

### Discord 自訂表情

Bot 上線後會同步所在伺服器的自訂表情。視覺辨識在前景佇列閒置時開始，每批最多九個，動圖取最多三幀。描述和情境按伺服器與表情 ID 快取於主資料庫，重啟沿用。已開始的推論可能與新對話共用模型。關閉視覺後不再送出拼圖，仍可使用既有快取和名稱。

每輪依近期文字選出最多五個候選，僅允許使用本伺服器當下可用的表情。Mastra Studio 的 Traces 可查看背景流程 `discord-emojis` 的 `discord.emoji-vision` 節點，另可在對話中查看 `discord.reaction`。開啟 `MASTRA_TRACE_CONTENT` 才會在追蹤中保存拼圖預覽、名稱及辨識內容。

### GPT-SoVITS 本機語音合成

`TTS_PROVIDER=gpt-sovits` 會啟動一個常駐的 Python 行程，直接呼叫本機安裝的 [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) 以參考音訊的音色合成中文、日文與英文，不經過 RVC。此功能目前通過單元測試與本機整合測試（單機、RTX 4070 Ti 12 GB、`v2ProPlus`），**尚未在真實 Discord 語音頻道驗收**；合成結果的聽感也需自行試聽確認。

準備工作（本專案不會代為下載或安裝）：

1. 依 GPT-SoVITS 官方說明安裝到任一目錄，建立它專用的 Python 環境，並放好所用版本的預訓練模型。
2. 準備一段 **3～10 秒**的參考音訊，以及內容與音訊一致的 UTF-8 逐字稿文字檔。長度不在範圍內時，啟動會直接失敗並說明原因。參考音訊建議用 WAV：其他格式不保證讀得到，讀不到時同樣會啟動失敗。
3. 在 `.env` 設定 `TTS_PROVIDER=gpt-sovits`、`TTS_GSV_PYTHON`、`TTS_GSV_REPO`、`TTS_GSV_REF_AUDIO`、`TTS_GSV_REF_TEXT`（其餘選項見 `.env.example`）。

運作方式：

- 回覆先切成中文、日文、英文段，每段都**明確指定語言**。不使用 GPT-SoVITS 自己的語言自動判斷：實測它會把日文後面緊接的中文語氣詞（例如「…おはようございます喔。」的「喔」）併進日文段而漏念。
- 一句話裡有多種語言時，合成方式由 `TTS_GSV_MIXED_LANG` 決定。單一語言的句子不受影響：一般是一次合成；太長而被切成多段時，各段分開合成後照原本的方式以 110 毫秒間隔相接，不修空白。
  - `single`（預設）：整句連同分段清單送去合成一次，各段照指定的語言轉成音素後串接，一次念完，語言切換處沒有接縫。合成失敗時，該句自動改用下面的分段方式。
  - `segments`：各段分開合成，修掉每段朝向接縫那一側的空白（GPT-SoVITS 會在每次合成的結尾補 0.3 秒靜音），再以 40 毫秒的間隔接起來。
  - 兩種方式都只做過單元測試與本機整合測試（量測停頓長度、音素數與合成時間），**聽感需自行試聽**；一次念完的發音若不理想，改成 `segments` 即可。
- 語音對話時會請主模型用 `[ja]…[/ja]`、`[en]…[/en]` 標出日文與英文（與 `fish-rvc` 相同），標記不會出現在字幕或聊天文字。
- 中文以繁體原文送出（GPT-SoVITS 的文字前端會自行轉成簡體再標音），不做額外的繁轉簡或語氣詞換字；讀音改用下面的讀音表調整。
- 輸出音量會調整到 `TTS_GSV_TARGET_RMS`（GPT-SoVITS 原始輸出偏小），若會超過滿刻度則改為等比例縮小，不做硬削波。
- 不會改動 GPT-SoVITS 的設定檔與讀音詞典：官方程式載入模型時會改寫的 `tts_infer.yaml` 被導向暫存目錄，讀音表只在行程記憶體內套用。官方程式首次執行時自行產生的快取檔（例如日文使用者詞典的編譯結果）不在此限。

#### 依情緒切換參考音

GPT-SoVITS 是零樣本合成：參考音決定音色，也決定語氣。只有一段參考音時，念什麼都是同一種語氣。設定 `TTS_GSV_EMOTIONS` 後，可以為不同情緒各準備一段參考音，語音對話時由主模型標出每句話的語氣。此功能通過單元測試與本機整合測試（獨立 worker、`v2ProPlus`），**尚未在真實 Discord 語音頻道驗收，聽感需自行試聽**。

```dotenv
TTS_GSV_EMOTIONS=害羞=data/tts-refs/emotions/shy.wav,speed=0.9; 難過=data/tts-refs/emotions/sad.wav; 生氣=data/tts-refs/emotions/angry.wav,mode=anchor
TTS_GSV_EMOTION_MODE=self
```

- 每個情緒寫成 `名稱=參考音路徑`，以分號分隔；後面可用逗號加選項：`text=逐字稿路徑`（預設找參考音同名的 `.txt`）、`mode=self|anchor|blend`（預設用 `TTS_GSV_EMOTION_MODE`）、`speed=語速倍率`（0.5～2，預設用 `TTS_GSV_SPEED`）。
- 名稱是 1～16 個文字、數字、底線或連字號，會原樣列給主模型，建議用「害羞」「難過」這類中文短詞。`平常`、`預設`、`默认`、`default`、`normal`、`none` 代表預設語氣，不能當情緒名稱。名稱的繁簡、全半形、大小寫視為相同（`难过` 與 `難過` 是同一個名稱，不能同時設定；模型寫哪一種都對得上）。最多 12 個。
- 參考音的限制與預設參考音相同（3～10 秒、建議 WAV），逐字稿語言同 `TTS_GSV_REF_LANG`。路徑不可含逗號、分號或等號（`=`）。檔案不存在、名稱重複或選項寫錯時，啟動會直接報錯並指出是哪一個情緒；語音功能停用（`VOICE_ENABLED=false`）時只檢查寫法，不檢查檔案是否存在。
- 沒有設定任何情緒時（留空），行為與未提供此功能前完全相同。要新增情緒只需要改 `.env`。

音色來源有三種模式（GPT-SoVITS 的語氣提示與音色是分開輸入的）：

| 模式 | 語氣來自 | 音色來自 | 說明 |
| --- | --- | --- | --- |
| `self`（直接用） | 情緒片段 | 情緒片段 | 情緒特徵保留最多，但聲音可能和預設參考音有落差 |
| `anchor`（鎖音色） | 情緒片段 | 預設參考音 | 聲音與預設一致，但音高起伏等一部分情緒特徵也跟著被鎖住 |
| `blend`（各半） | 情緒片段 | 兩者平均 | 介於兩者之間（等同官方的 `aux_ref_audio_paths`） |

`anchor` 與 `blend` 只支援 `v1`、`v2`、`v2Pro`、`v2ProPlus`。語速不會從參考音帶過來，想讓難過、害羞慢一點要用 `speed=` 另外設定。

語音對話時的運作：

- 主模型在情緒明顯的句子前面加 `[tone:名稱]`，回到預設語氣時寫 `[tone:平常]`；提示詞只列出實際有設定的情緒，並要求沒有明顯情緒就不要標。
- 標記以句為單位：一句裡出現標記，整句就用那個語氣，並延續到下一個標記或回覆結束；不認得的名稱一律當成預設語氣。可以和 `[ja]`、`[en]` 標記並用。
- 標記只用來決定語氣，不會出現在字幕、文字頻道或對話記憶裡，也不會被念出來；其他 TTS Provider 即使收到這種標記也會直接丟棄。
- worker 啟動時就把每種情緒的參考特徵算好放在記憶體，切換語氣不需要重新計算；整個過程不改動 GPT-SoVITS 的任何檔案。
- 這個標記只影響語音的語氣，不會連動 Live2D 表情。

#### 中文讀音表

GPT-SoVITS 的中文標音以大陸讀音為準。內建的 `scripts/tts/gsv-readings.zh-tw.json` 先放了幾個已用音素驗證過的台灣讀音，要調整可以複製一份修改，再用 `TTS_GSV_READINGS` 指向自己的檔案：

| 區塊 | 作用 | 內建條目 |
| --- | --- | --- |
| `words` | 整詞讀音；詞本身固定為此讀音，官方詞典裡含有該詞的複合詞（倒垃圾、太空垃圾）預設也一併改寫 | 垃圾 → `le4 se4`、和好 → `he2 hao3`、和牛 → `he2 niu2` |
| `chars` | 單字讀音；不在官方詞典裡、又含有該字的詞都會改（垃圾桶、垃圾車靠這項生效），只適合幾乎沒有其他讀法的字 | 垃 → `le4`、圾 → `se4`、欸 → `ei4` |
| `standalone` | 只有斷詞後整個詞剛好等於這個鍵時才改，不影響其他詞（和平、溫和、共和國不變）。值可寫拼音（一律改），或寫 `{"reading": "han4", "onlyIf": "he2"}`：原本會得到的讀音是 `onlyIf` 時才改 | 和 → `han4`（僅在原本念 `he2` 時） |
| `noNeutralTone` | 從「必讀輕聲」詞表移除的詞（原本會把詞尾念成輕聲） | 朋友 |
| `rewriteCompounds` | `words` 是否一併改寫官方詞典裡的複合詞；設為 `false` 時只改詞本身 | `true` |

worker 啟動時會在日誌列出被 `words` 一併改寫的複合詞（超過 20 個時只列前 20 個並標出總數）。**多音詞放進 `words` 可能誤改複合詞**：複合詞裡同樣的字不一定是同一個讀音，新增條目後請看這份清單是否合理，不合適就把 `rewriteCompounds` 設為 `false`，再把需要的複合詞逐條寫進 `words`。

拼音寫小寫漢語拼音加聲調數字（輕聲寫 `5`、ü 寫 `v`），多個字用空白分隔。檔案格式錯誤、或拼音不是 GPT-SoVITS 認得的音節時，啟動會直接報錯。新增條目後可以不載入語音模型、只看音素來驗證：

```sh
<GPT-SoVITS 的 Python> scripts/tts/gpt_sovits_worker.py --repo <GPT-SoVITS 目錄> --readings <讀音表> --probe "垃圾要記得拿去丟，然後和朋友約的時間不要遲到喔。"
```

輸出會列出該句實際送進模型的音素（不加 `--readings` 可看原本的音素）。

已知限制：

- `standalone` 依賴斷詞與原本的讀音預測。內建的「和」只在單獨成詞、且原本會念 `he2` 時改成 `han4`，所以「和麵」（`huo2`）、「和了」（`hu2`）維持原判；但原本就念 `he2`、又被斷成單字的詞仍會被改，這類詞要另外寫進 `words` 固定讀音（內建已處理「和好」「和牛」）。
- 寫進 `words` 的詞會讓斷詞優先把它切成一個詞，例如登記「和牛」後，「我和牛一起散步」的「和牛」也會念成 `he2 niu2` 而不是 `han4 niu2`。
- 音素只能證明送進模型的讀音，實際聽起來是否正確仍需試聽。

#### 顯存需求

以下為 RTX 4070 Ti 12 GB、`v2ProPlus`、半精度的單機量測，同時有其他程式共用顯卡：

| 階段 | PyTorch 配置量 | 整張顯卡增加量（`nvidia-smi`，每 0.2 秒取樣） |
| --- | --- | --- |
| 啟動（載入模型＋預熱） | 最高約 3.7 GB（預熱的第一次推論，只發生一次） | 最高約 5.0 GB |
| 就緒後待命 | 約 1.65 GB | 約 3.2 GB |
| 就緒後每段推論 | 最高約 1.75～1.78 GB | 與待命時相近 |

也就是啟動當下顯卡要有約 5 GB 可用，之後常駐約 3.3 GB。與其他吃顯存的程式（本機 LLM、其他 TTS）共用顯卡時，請以啟動尖峰估算；顯存不足時 worker 會啟動失敗或合成失敗。載入加預熱約 20 秒；就緒後短句每段約 0.4～0.8 秒，約 60 字的長句約 1.5 秒。

GPT-SoVITS 官方程式預設開啟 `cudnn.benchmark`，每遇到新的輸入長度就會暫時多配置數 GB（實測單段尖峰約 6.4 GB）；本專案的 worker 固定將它關閉，就緒後不再出現這種尖峰，速度也沒有變慢。啟動時那一次約 3.7 GB 的尖峰成因尚未查明，目前只能預留顯存。

### 模型輸入組成

`LLM_CONTEXT_TOKENS` 限制模型一次可處理的文字總量（token 是模型計算文字長度的單位，不等於字數）。

多數模型服務只在「上一輪送出的整份內容原封不動，再往後追加」時才能沿用先前的運算結果；只要中間有一個字不同，就得整段重讀。所以大肥魚替每個頻道在記憶體裡留一份「逐字稿」——上一輪實際送給模型的全部內容——下一輪直接接著寫，不重新組裝。語音頻道與文字頻道各有自己的逐字稿；逐字稿不存檔，重啟後從頭來。

**整批重建**（該頻道第一次回覆，或下列任一情況發生時）依序送出：

1. **系統提示詞（`system`）**：只放跨輪不變的內容——核心人設（`PERSONA_PATH`）、Live2D 表情與動作規則（語音通話中文字頻道會略過，避免互搶表情）、伺服器 `/persona` 補充、表情反應／心情／補話等互動標籤規則；語音模式另附語音辨識提醒與 `fish-rvc`／`gpt-sovits` 多語標記指引。
2. **近期對話**：該頻道最新的 `HISTORY_MAX_MESSAGES` 則來回對話（Discord 文字模式即時讀取頻道訊息，語音與終端機模式使用記憶體短期歷史）。
3. **本輪脈絡**：一則標明「系統背景資訊，非任何人的發言」的訊息，依序為相關歷史與成員參考（RAG：文字模式在需要回顧過往事件或提及成員時，帶入相關歷史對話片段與被提及成員的公開頻道記憶，不含他人手動 `/remember`）、提問者個人記憶（標明是哪位成員的記憶；手動 `/remember` 與最新更新優先）、近期頻道小日記、啟用活動感知時的成員遊戲／分享狀態、語音模式的旁聽內容與同伺服器近期文字及貼圖銜接、Live2D 目前表情、台灣時間與本輪發言者對應的心情，最後是語音回覆風格指示（句數、字數與口語要求；多人時提醒直接用名字稱呼對方）。沒有任何內容時不會產生。
4. **本次提問**：附上發話者名稱與本次內容（回覆特定訊息時附帶原文摘要）；語音頻道多人同時段發言時，依開口順序一人一則「名字：內容」訊息分開送出（同一人連續發言合併），超出預算時先捨棄最舊的發言。
5. **可用工具定義**：啟用工具呼叫時附上工具清單，模型需要時可先查詢日期時間或聯網搜尋再整理最終回覆。

**延續**（之後的每一輪）：上一輪送出的內容一字不改，往後追加——

1. 上一輪大肥魚的回覆（含工具查詢的往返紀錄；工具查詢次數用完的那一輪，另有一則要求模型直接用現有資料回覆的系統背景提示，該次請求仍附帶工具清單，內容開頭才不會改變）。
2. 上次之後頻道裡新出現的訊息（其他成員的閒聊、大肥魚的補話等；大肥魚自己那則回覆與本次提問不會重複）。
3. 本輪脈絡中「有變動」的部分：台灣時間與心情、語音回覆風格指示每輪都送；RAG 有查到結果就送；個人記憶只在這位成員的記憶還沒送過、或內容與上次送出的不同時才送（註明以新的這份為準）；小日記、成員活動狀態、Live2D 目前表情只在文字有變時才送，原本有、這一輪沒有了則送一行「先前的〈…〉已不適用」。沒有任何變動時不產生這則訊息。
4. 本次提問。

因此在延續期間，先前幾輪送過的個人記憶與背景資訊會一直留在內容裡（個人記憶都標明是誰的，並提醒不要向其他成員透露），近期對話也只增不減。

下列情況會放棄逐字稿、改為整批重建：該頻道還沒有逐字稿（含重啟後）；系統提示詞的內容變了（例如修改 `/persona`、Live2D 連線狀態改變）；該頻道超過 30 分鐘沒有對話；估計長度超過可用空間的 85%（模型服務有回報實際 token 用量時，以上一輪的實際用量加上新追加部分的估計來判斷；沒回報時全部用保守估計，中文大約高估一倍，會較早重建）；使用 `/reset`、`/remember`、`/forget`、`/forget-all` 或修改 `/persona`；本輪有附圖（圖片只在當輪傳送，不留在逐字稿與對話歷史）；讀不到頻道訊息；或頻道在兩次回覆之間累積太多新訊息（超過 Discord 單次可讀取的 100 則）而接不上。也就是說，近期對話不是每輪往前滑動，而是累積到上限才一次裁回最新的 `HISTORY_MAX_MESSAGES` 則。

需要留意：延續期間不會回頭修改已送出的內容，所以頻道訊息被編輯或刪除後，要到下一次整批重建才會反映。

`PROMPT_CACHE_LAYOUT=false` 可完全回到舊順序：每輪重組整份內容，系統提示詞內含時間、心情、日記等變動段落，其後依序為個人記憶、RAG、近期對話、本次提問。

啟動後每次請求會輸出一行 `[llm]` 紀錄，列出 prompt token 數、其中由快取沿用的數量與耗時（模型服務有回報用量時才會出現）；整批重建時另外輸出一行原因。這些紀錄都不含對話內容；終端機模式（`npm run chat`）不輸出 `[llm]` 紀錄。bot 模式（`npm start`、`npm run dev`）輸出的每一行 log 開頭都有本地時間（例如 `[2026-12-11 23:15:42]`）；`[llm]` 用量行的時間是該次請求完成的時刻，不是送出的時刻。終端機模式與 `npm run debug:chat` 不加時間。

整批重建時的空間分配：先扣除回答長度、系統提示詞、工具與附圖預留，再扣除本輪脈絡中的背景段落與本次提問，剩餘空間依比例分給個人記憶、RAG 參考與近期對話；前面區塊未用完的空間會自動流給後續區塊，近期對話超出分配空間時從最舊的訊息開始捨棄。另外，RAG 查詢判斷、背景個人記憶整理與每日頻道小日記皆以獨立請求執行，不佔用主對話歷史。

Discord 文字對話的模型歷史會將同一帳號連續發出的訊息以換行合併，每段從第一則起最多 60 秒。引用回覆一律另起一段。其他帳號插話時會中斷分組，即使該訊息不會傳給模型。當次觸發提問保留獨立，頻道原始訊息與 ID 不變。

**RAG 查詢判斷的請求**也採同樣的追加方式：每個文字頻道另有一份很短的「判斷逐字稿」（固定的判斷規則 → 最近 3 句對話與本次提問），之後每輪沿用上一輪送出的內容，只往後追加上一輪的判斷結果、上次之後頻道裡新出現的對話（每行最多 120 字）與本次提問。這份逐字稿只在記憶體中，與主對話的逐字稿各自獨立。下列情況會改回整批重建（內容與單次判斷請求相同）：該頻道還沒有判斷逐字稿、超過 30 分鐘沒有判斷、已累積 12 輪、估計長度超過上限、單輪新增對話超過 8 行、最近 3 句對話有逐字稿裡看不到的訊息（例如中間的訊息被刪除）、使用 `/reset` 等會讓主對話逐字稿失效的指令、讀不到頻道訊息、判斷請求失敗，或模型的判斷結果不是預期的簡短 JSON。`PROMPT_CACHE_LAYOUT=false` 時每輪都是獨立的單次判斷請求。

語音回覆送往 TTS 前會先清除模型偶發加上的方括號發話者名字（例如 `[NICK] 早～` 會改成 `NICK 早～`，複誦台詞的 `[NICK：…]` 與只有大肥魚自己名字的括號會整段移除），語系、Live2D 等標記與一般括號不受影響。

## Threads 技能

大肥魚只在本輪提問提到 Threads、脆上的內容或貼出 Threads 連結時，才會載入 [查詢策略](skills/threads/SKILL.md) 和一個 `threads` 工具。這個判斷使用文字規則，不需額外呼叫模型。單貼一篇網址，或在網址前加「你看」、「幫我看」、「請摘要」時，Discord 文字對話和 Studio 會在回答前預讀原文和留言。有作者和短碼時，Reader 優先用原生 HTTP 串流解析公開 HTML 裡的 JSON，只保留能連回原文的回覆。只讀原文時收到原文就停止，預設模式最多讀取十則關聯留言，影片可同步抽幀。資料不足時回退到 Chromium。其他問法仍由模型決定是否查詢。後續只說「那留言呢」不會沿用上一輪的權限，請說「那篇脆的留言呢」或附上原文連結。人設、歷史、工具回傳的文字都不會單獨啟用技能。

工具以 `action` 選操作，以 `value` 傳查詢內容。僅設定官方 API 時只開放 `search`。讀取服務另支援 `post`（預設讀原文與最多 10 則可見留言）、`original`（只讀原文）、`replies`、`conversation`、`profile`、`posts` 和 `trending`。若上下文不足以同時容納策略和工具，該輪保留原有的一般工具。

[Mastra Studio](studio/README.md) 的大肥魚 Agent 會在每次生成及串流開始前判斷最新使用者訊息，同時選擇原生技能和唯讀工具。Discord 使用既有 ChatEngine，兩者共用同一份策略與操作白名單。

## Threads 唯讀服務

完整貼文網址與分享連結解析出的作者名稱會用於直接開啟貼文。預設 `post` 在同一程序內共用同篇貼文的讀取工作，原文和留言最多快取 30 秒。要求「最新」或「重新查」會跳過貼文快取。分享碼轉址結果及相同六格影像的文字描述最多保留 30 分鐘。這些快取僅存在記憶體，各限 128 筆。Studio 追蹤可用 `threads.post-cache`、`threads.share-cache`、`threads.vision-cache` 和 `threads.coalesced` 辨識重用情況。

在 Studio 的 `threads-prefetch` 追蹤展開 `threads.reader-http`，可查看瀏覽器啟動與工作階段、每次轉址、等待回應、HTML 讀取、解析及影片抽幀的耗時。分享碼轉址與模型視覺辨識列在 Reader 請求外。子項已包含在父項內，請勿重複加總。Reader 內的時間條以本機送出請求為相對起點，跨機部署時位置可能有網路延遲。計時只傳遞固定階段名稱與毫秒數，無法取得細項時仍可正常讀文。

分享連結 `/share/...` 會先向 Threads 解析一次轉址，只接受同站貼文。開啟 `VISION_ENABLED=true` 時，預設的 `post` 查詢會嘗試分析公開貼文的單支 MP4 影片。Reader 需能從 PATH 執行 FFmpeg，Docker 映像已設定安裝。影片上限 24 MiB、180 秒，六格等時抽樣只涵蓋畫面，不含音訊，可能漏掉短暫動作。單篇連結預讀會把六格拼圖和附圖一起交給主模型。圖文混合輪播最多抽取一支影片，純文字工具則回傳畫面描述。無法取得影片時仍可閱讀原文與可見留言。

此服務以原生 HTTP 和 Playwright 閱讀網頁，提供專案內部的 JSON API。官方 Threads API 的存取權杖可留空。熱門查詢使用專屬帳號，只回傳趨勢區的話題與搜尋連結。其他模型查詢使用獨立的公開瀏覽工作階段，無法取得專屬帳號的個人化動態、登入狀態或帳密。私人動態請勿轉貼至 Discord。

在專案的本機 `.env` 設定 `THREADS_READER_URL=http://127.0.0.1:8787` 和 `THREADS_READER_KEY`。請用密碼管理員產生 64 位隨機英數字作為金鑰，避免提交或分享。設定讀取服務後，搜尋優先使用此服務。停用 `TOOLS_ENABLED` 會停用所有模型工具。

啟用 Reader 時，Bot 與 Mastra Studio 共用 `DB_PATH` 指定的主資料庫（預設 `data/dafeiyu.sqlite`）。`threads_trends` 儲存公開見聞與排程，`threads_guild_trends` 儲存各伺服器摘要，`threads_trend_seen` 記錄近期已選貼文。升級時請一併重啟 Bot 與 Studio，首次啟用會自動從舊版 `data/threads-trends.sqlite` 匯入一次，舊檔保留供備份。每次啟動 Bot 或單獨開啟 Studio 都會立即在背景讀取 Threads 搜尋頁，更新前可暫用有效快取。由 Bot 帶起的 Studio 不重複查詢。更新後每 60 分鐘加上隨機 0～15 分鐘更新一次。每輪每個伺服器最多選 10 篇。當有群友分享時，優先找最多 4 篇相關新貼文，再搭配 2～3 篇聊天興趣、2 篇首頁見聞、1 篇隨機探索及 0～1 篇熱門話題。素材不足時可用其他公開見聞補位。沒有分享興趣時沿用群組興趣、首頁、探索、熱門各 4、3、2、1 篇的上限。匿名讀取公開貼文與每篇最多 10 則可見留言，先按文字與核心人設篩選，只有入選貼文才會在啟用視覺時補讀附圖和影片六格抽樣。以貼文 ID 和內文雜湊在 24 小時內去重。Discord 預設在本輪脈絡加入最多約 2,500 tokens 的見聞，未變更時不重複追加。背景閱讀不會變更 Discord 狀態。

啟用歷史封存時，Bot 在本機依各伺服器的記憶頻道分別計分。每個記憶頻道會讀取已同步到本機的完整封存，每 400 則建立一批分類與連結索引，重新啟動時接續未完成的部分。最近 100 則另補表情反應與分享預覽。發言、不同成員回覆、分享、反應會增加分數，每 3 天權重減半，舊興趣保留 2% 的基礎權重。聊天興趣使用預設字典。啟動與每輪更新時，分伺服器從上述歷史選出高互動的 Threads 分享，每輪每個伺服器先取最多 4 個未分析連結供當輪選題，其餘自動在背景依序補讀。Discord 歷史回填較晚完成時，也會補入佇列。新分享另排入背景佇列，不需標記大肥魚，也不會因背景分析發言。即時分析每則最多 3 個不同連結，其他連結留給封存補讀，沿用聊天預讀的短期快取。僅從公開原文、可見留言與附圖、影片抽樣辨識主題，延伸搜尋只用在公開文字內核對過的關鍵詞，群聊原文不送往 Threads。成功分析的關鍵詞按伺服器在本機長期保存，只有仍在可讀記憶頻道內的分享參與計分。可用 `/threads` 私下查看入選的「群友分享延伸」。群組見聞可在該伺服器其他頻道使用。單獨使用 Studio、無法辨識伺服器或缺乏興趣資料時只使用共用見聞。Studio 的「執行追蹤」可查 `threads.trends.refresh` 下的 `interests`、`list`、`search`、`read`、`shortlist`、`summarize`、`feed`、`vision`、`pick`。關閉內容追蹤時只保留觸發方式與統計。更新不會發文，也不會主動傳送 Discord 訊息。Reader 忙碌時 1 分鐘後重試，其他失敗 10 分鐘後重試。超過 2 小時的舊資料不再使用。設定 `THREADS_TRENDS_ENABLED=false` 可單獨停用背景更新與注入。

首次安裝請執行 `npm ci`、`npm run threads:setup` 和 `npm run build`。設定本機網址與金鑰後，啟動大肥魚或 Mastra Studio 時會自動檢查 Reader。若未運行便在背景啟動，版本相同則共用。Reader 程式內容變更後，啟動時會等待現有查詢完成，再自動重新啟動並驗證版本。首次升級沒有版本欄位的舊版時，只有在 Windows 上確認金鑰、監聽埠與本專案的完整啟動路徑相符才會自動重啟，無法辨識時會提示手動關閉。關閉其中一個入口不會停止 Reader。若 8787 已被其他服務占用或金鑰不符，請先確認設定。容器內的 `http://threads-reader:8787` 由 Compose 管理。在相同設定下啟動大肥魚即可詢問「幫我查脆上最近怎麼討論台北捷運」或「幫我讀這篇脆的留言，附上原文連結」。模型只需取出貼文網址中 `/post/` 後方的短碼。

使用 Docker Compose 時，保留本機 `.env` 的金鑰設定，Compose 會配置內部網址。以下第一行只啟動讀取服務，第二行才會啟動 Discord 機器人。沿用現有模型端點，請確認容器能存取該位址。

```sh
docker compose -f compose.threads.yaml up -d --build threads-reader
docker compose -f compose.threads.yaml --profile bot up -d
```

服務只接受附有 `Authorization: Bearer <金鑰>` 的 GET，不要將 8787 映射到公開網路。任何持有金鑰的人均可查詢帳號動態。互動登入前請確保沒有讀取工作使用同一份瀏覽器設定檔。

| 內部路徑 | 功能 |
| --- | --- |
| `/threads/search?q=關鍵字` | 查詢公開貼文 |
| `/threads/posts/:id` | 取得公開原文 |
| `/threads/posts/:id/replies` | 讀取推估的第一層回覆 |
| `/threads/posts/:id/conversation` | 讀取原文及可見回覆，依畫面分組和縮排推估層級 |
| `/threads/users/:username` | 讀取公開頁面簡介 |
| `/threads/users/:username/posts` | 查詢公開貼文，帳號不含 @ |
| `/threads/trending` | 專屬帳號搜尋頁目前可見的趨勢話題，非全站排名 |
| `/threads/status` | 專屬瀏覽器的登入狀態，僅限內部 API |
| `/threads/feed` | 專屬瀏覽器的首頁動態，僅限內部 API |

成功時回傳 `data` 陣列。內容查詢一律標示 `partial: true`，只取目前載入的文字，列表最多 10 筆，討論最多 40 筆。`groupId` 表示畫面上同一組的首則回覆，無法保證直接父子關係。找不到可辨識內容時回傳 503，忙碌時回傳 429。瀏覽器拒絕 POST、WebSocket 和未列入白名單的請求，因此部分頁面、熱門話題及後續分頁可能無法讀取。一般瀏覽仍可能影響曝光及推薦。讀取服務不執行登入，互動登入視窗請限本人使用。

## Docker 部署

在專案根目錄建置。映像包含編譯好的後端、正式依賴、Playwright 指定版本的 Chromium 和 Linux 瀏覽器相依套件。建置需要網路，並會以非 root 帳號測試開啟本機空白頁。主機無需安裝 Node.js 或 Chrome。

```sh
docker build -t dafeiyu:local .
docker run --rm --init --network none dafeiyu:local npm run threads:setup
```

第二行是選用的離線檢查。要啟動 Discord 機器人時，準備容器可讀的本機設定檔，確認服務位址可從容器連線。同一台主機重建容器時請沿用以下兩個具名磁碟區。

```sh
docker run --init --shm-size=1g --env-file .env -v dafeiyu-data:/app/data -v dafeiyu-threads:/home/node/.dafeiyu/threads dafeiyu:local
```

映像不含本機資料庫、權杖、瀏覽器登入狀態或選用的語音模型。請保護磁碟區的存取權限。換機建立新磁碟區時需重新授權。建置檢查僅確認瀏覽器可啟動，留言讀取由下方獨立服務提供。

### 容器首次登入 Threads

在首次啟動後端前，或需要重新驗證且沒有其他程序使用該瀏覽器設定檔時，執行以下指令。此容器只用於互動登入，不需傳入後端的環境變數。

```sh
docker run --rm -it --init --shm-size=1g -p 127.0.0.1:6080:6080 -v dafeiyu-threads:/home/node/.dafeiyu/threads dafeiyu:local sh scripts/threads-login.sh
```

1. 在終端機輸入本次專用的 8 位隨機英數字密碼。輸入時不會顯示字元。請勿使用 Threads 帳號密碼。
2. 在本機開啟 [登入視窗](http://127.0.0.1:6080/vnc.html)，點選連線並輸入剛才的臨時密碼。若主機在遠端，請先在本機執行 `ssh -N -L 6080:127.0.0.1:6080 使用者@主機`。此介面使用明文 HTTP，只限受信任的本機或 SSH 通道，請勿公開連接埠。
3. 確認遠端 Chromium 的網址為 Threads 官方網站，再手動登入。完成後關閉畫面內的 Chromium 視窗，等待容器退出。只關閉本機 noVNC 分頁會讓容器繼續執行。登入容器最長執行 15 分鐘。

### 選用自動登入

登入指令可讀取 `THREADS_AUTO_LOGIN=true`、`THREADS_USERNAME`、`THREADS_PASSWORD`。容器可在映像名稱前加上 `--env-file .env.threads`，該檔只放這三項。非容器預設讀取工作目錄的 `.env`，也可用 `THREADS_ENV_FILE` 指定檔案。確認自動登入前，請只使用自己的專屬帳號。程式僅在辨識到 Threads 官方登入頁的空白表單時嘗試一次，若已登入、需要驗證或頁面無法辨識，請在視窗確認。後端啟動不會自行送出帳密。

## Threads 專用瀏覽器（非 Docker 部署）

部署時保留 `scripts/threads-browser.mjs`、`package.json` 和 `package-lock.json`。在目標機器執行 `npm ci`，再以執行後端的帳號執行 `npm run threads:setup`。首次安裝需要網路，程式會下載對應平台的 Chromium 並在本機空白頁測試啟動。Linux 若缺少系統函式庫，可由管理員執行 `npx playwright install-deps chromium`。

在有圖形桌面的環境執行 `npm run threads:login` 即可開啟 Threads 手動登入，完成後關閉視窗。此指令也會自動補裝瀏覽器。專用資料位於執行帳號家目錄下的 `.dafeiyu/threads/profile`，請勿打包或提交。換機後需重新登入。這兩個指令只管理瀏覽器，實際讀取請啟動獨立服務。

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

Discord 正式個人記憶與頻道歷史共用 `DB_PATH` 指定的 SQLite 資料庫，預設為 `data/dafeiyu.sqlite`。在 DBeaver 可從 `mastra_resources` 的 `workingMemory` 欄位查看結構化個人檔案。自訂欄位在 `facts`，訊息在 `channel_messages`，整理進度在 `working_memory_processed`。

若有舊版 `data/studio/discord-profiles.db`，首次開啟正式 Working Memory 時會核對並移轉到主庫。遇到同一成員內容不一致時會回滾，保留兩邊原始資料。成功後舊檔會更名為 `discord-profiles.db.migrated.bak`，不再載入。備份含移轉當時的個人資料，請妥善保管。日後的忘記與重設不會變更該備份。

終端機聊天使用固定的程式內身分，使用同一份資料庫的人都會讀取同一組終端機記憶，不會依電腦登入帳號分開。

需要備份時，先關閉程式再複製資料庫檔。還原時也先關閉程式，再換回備份檔。資料庫未加密，請勿存入密碼或 API 金鑰。

## 模擬成員的本機唯讀 Debug 模式

```sh
npm run debug:chat
```

在終端機模擬「不同伺服器成員」或「陌生人」對大肥魚說話，用來檢查大肥魚對不同人的回話、個人記憶、伺服器人設與 RAG 是否如預期。這個模式不連線 Discord、不需要 Discord Token，且**嚴格唯讀**：

- 資料庫以 SQLite 唯讀模式開啟（另加 `query_only`），不寫入頻道歷史、不自動整理個人記憶、不寫頻道小日記，也不會清除已過期的記憶（只在查詢時略過）。
- 仍會實際呼叫 `.env` 設定的模型服務：每輪除了主對話請求，還會比照正式流程多送一次 RAG 查詢判斷請求。
- prompt 的組裝走與 Discord 文字回覆相同的路徑（含上方「模型輸入組成」的逐字稿追加）；每次請求會印出一行 `[llm]` 用量紀錄，`/debug` 明細會顯示本輪是延續上一輪還是整批重建與原因，可用來觀察模型服務的快取是否沿用。
- 心情、補話冷卻與模擬對話只存在本次執行的記憶體中，結束即消失。
- 反應表情與補話只會顯示為 `[反應] 🐟`、`[補話] …`，不會實際送出。
- 資料庫若為 WAL 模式，唯讀連線仍可能在資料庫旁產生或更新 `-shm`／`-wal` 側檔（SQLite 讀取 WAL 所需），資料庫主檔內容不會改變。
- 會在終端機顯示所選成員的個人記憶內容（含手動 `/remember` 的私密記憶），請只在自己的電腦上使用，不要把輸出貼到公開場合。

> 驗證層級：此模式目前僅通過單元測試與本機整合測試（暫存資料庫＋假模型），**未經真實 Discord 驗收**；它與 Discord 文字回覆共用同一套上下文組裝程式，但下列差異仍可能讓結果與真實頻道不同。

```sh
npm run debug:chat -- --no-tools
npm run debug:chat -- --bot-id 123456789012345678
```

| 選項 | 說明 |
| --- | --- |
| `--no-tools` | 本次停用工具呼叫；未指定時跟隨 `.env` 的工具與聯網搜尋設定 |
| `--bot-id <ID>` | 大肥魚的 Discord 使用者 ID，用來在歸檔歷史中分辨大肥魚自己的發言；未指定時取 `DISCORD_CLIENT_ID`，兩者都沒有時歸檔中的所有訊息都視為一般成員發言 |

`DB_PATH` 為相對路徑時以專案根目錄解析；若在 git worktree 內執行，worktree 裡沒有 `data/`，請把 `DB_PATH` 設為正式資料庫的絕對路徑。資料庫檔不存在時會直接中止，不會建立新檔。

### Debug 指令

| 指令 | 說明 |
| --- | --- |
| `/who` | 列出伺服器（ID、有無人設）、該伺服器有記憶的成員（ID、顯示名稱、記憶筆數）與全部歸檔頻道（ID、則數、最後訊息時間、有無小日記） |
| `/as 成員名或ID` | 切換成指定成員發言；名稱不分大小寫，多人符合時會列出清單請改用 ID。也可指定只出現在頻道歷史、沒有個人記憶的成員 |
| `/as 陌生人 [顯示名稱]` | 切換成資料庫中不存在的陌生人（預設名稱「路人」）：沒有個人記憶，但仍套用伺服器人設與頻道上下文 |
| `/guild [伺服器ID]` | 查看或切換伺服器；資料庫中只有一個伺服器時會自動選定 |
| `/channel 頻道ID` | 選定頻道，並以該頻道歸檔的最後幾則訊息（則數同 `HISTORY_MAX_MESSAGES`）作為起始對話歷史 |
| `/channel off` | 取消頻道（`/channel` 不帶參數亦同） |
| `/debug` | 切換每輪明細：個人記憶內容、RAG 查詢判斷結果與命中片段、成員公開記憶、伺服器人設與互動節奏／情緒提示段落 |
| `/prompt` | 切換印出本輪實際送給模型的完整 messages（預算裁切後的最終內容，含 RAG 查詢判斷請求與工具往返） |
| `/reset` | 清除模擬短期對話與歸檔起始歷史（不影響資料庫）；重新 `/channel 頻道ID` 可再次載入起始歷史 |
| `/help`、`/exit` | 查看說明、離開 |

預設每輪會先印一行摘要（發話身分、個人記憶筆數、RAG 查詢詞與命中片段數、點名成員、有無人設與小日記、近期對話則數），再印大肥魚的回覆。

### 與真實 Discord 的差異

- **記憶頻道判定**：此模式不讀取 Discord 設定，拿不到 `MEMORY_CHANNELS`；因此「用 `/channel` 選定的頻道一律視為記憶頻道」（帶頻道歷史、小日記與歷史檢索）。未選頻道時等同非記憶頻道：從空歷史開始，只帶個人記憶、伺服器人設與被點名成員的公開記憶。
- **近期對話來源**：離線無法即時讀取 Discord 訊息，改以資料庫歸檔的最後幾則訊息代替，之後接上本次模擬的對話；歸檔若未同步到最新，內容會比真實頻道舊。
- **資料庫沒有的資訊**：資料庫未保存伺服器與頻道名稱，也未記錄頻道屬於哪個伺服器，所以 `/who` 只顯示 ID，頻道清單為全部歸檔頻道。成員顯示名稱依序取個人記憶中的名稱、頻道歷史中最新的顯示名稱、成員 ID。
- **切換身分不清歷史**：`/as` 換人後模擬歷史會保留，如同同一頻道換人發言；想從乾淨的對話開始請先 `/reset`。
- **不模擬**：圖片附件、回覆引用、Discord 活動狀態感知、Live2D 表情、分段連發訊息與實際送出訊息。
- 仍遵守 `MEMORY_ENABLED`、`ARCHIVE_ENABLED` 與活人感相關開關（反應表情、心情、補話、小日記）。

## 啟動 Discord 機器人

1. 到 Discord Developer Portal 建立應用程式與官方 Bot 帳號。
2. 在 Bot 設定中啟用 **Message Content Intent**（特權 Intent）。
   若要讀取遊戲狀態，另啟用 **Presence Intent**，並設定 `DISCORD_ACTIVITY_AWARENESS_ENABLED=true`。此選項與機器人自己的作息狀態設定分開。活動資料僅使用 Discord 當下快取，不另存活動歷史；未公開或尚未收到的狀態無法判定。若應用程式需要特權 Intent 核准，須先完成 Discord 的核准程序。
3. 以 OAuth2 邀請機器人進伺服器，勾選 `bot` 與 `applications.commands`，權限至少需要：檢視頻道、傳送訊息、讀取訊息歷史（若啟用語音功能，另需勾選「連線」與「說話」）。
4. 填入 `.env` 的 `DISCORD_TOKEN`。若要讓特定頻道自動同步歷史與整理記憶，開啟 Discord 開發者模式複製頻道 ID 填入 `MEMORY_CHANNELS`（選填）；若需限制特定頻道不可用或僅能用斜線指令，可調整 `COMMAND_CHANNEL_MODE` 與 `COMMAND_CHANNELS`。
5. 啟動：

   ```sh
   npm start
   ```

   自動建置後啟動 Discord 機器人。開發時可改用 `npm run dev`，直接執行原始碼。

未設定 `DISCORD_TOKEN` 時，程式會直接中止並說明原因，不會登入。公開文字回覆範圍直接依大肥魚在各頻道的 Discord 權限（檢視頻道與傳送訊息）決定，不想讓大肥魚發言的頻道直接關閉傳送訊息權限即可。

啟用活動感知後，`/join` 所在語音房的成員遊戲名稱、是否分享畫面或開啟攝影機，可成為語音回答的參考。**這不包含 Discord 直播影像**：正式 bot 的公開介面沒有提供訂閱他人 Go Live 畫面的方式，加入語音房不等於能觀看直播，也不能從遊戲狀態推斷實際分享內容。實際視覺問答仍使用成員貼入的圖片。此功能須經真實 Discord 驗收後，才能確認特定伺服器實際能收到哪些狀態。

討論串有獨立的頻道 ID，若要將討論串納入歷史同步與自動記憶，需另外填入 `MEMORY_CHANNELS`。多人對話會附上發言者的顯示名稱，協助模型辨認說話者。

在開放斜線指令的伺服器頻道（預設為伺服器所有看得到的頻道，含語音房內建聊天室，可由 `COMMAND_CHANNEL_MODE` 與 `COMMAND_CHANNELS` 調整）可使用以下斜線指令（回覆皆僅發起者可見，不會洗版或暴露個人資料）：

- `/reset`：從這個時間點重新起算對話上下文（不會刪除頻道訊息）。
- `/remember`：儲存或更新你在這個伺服器的個人記憶。
- `/threads` 私下查看本伺服器的近期見聞與共用公開見聞，包含更新時間、摘要與可用的原文連結。只讀兩小時內的快取，不會觸發搜尋。開啟背景閱讀才會註冊此指令。

在記憶頻道內，背景更新會依同頻道的分享、表達過的喜好和跨日討論推測哪些群友可能感興趣。近期紀錄權重較高，偵測到反感或證據不足會略過。配對只在 Bot 記憶體保留，下一次成功更新時重算。有讀取歷史權限時，`/threads` 可顯示暱稱和理由，文字聊天也可在相關時提起，不會主動發訊息或通知成員。語音與 Studio 對話不提供配對。

Studio 的 `threads.trends.refresh` 下可查看 `threads.trends.match`。獨立的 `threads.trends.report` 記錄指令回覆中的推薦，`threads.trends.chat` 記錄為文字對話準備的提示，實際是否提及以模型回覆為準。開啟內容追蹤時，配對追蹤會包含暱稱與理由，關閉時僅保留統計及觸發類型。
- `/memories`：私密查看你已儲存的個人記憶。
- `/forget`：刪除指定名稱的個人記憶。
- `/forget-all`：刪除你在這個伺服器的全部個人記憶。
- `/persona`：查看或設定這個伺服器專屬的大肥魚風格補充（疊加於預設大肥魚人設，修改與重設需具備「管理伺服器」權限，立即生效）。
- `/join`：讓大肥魚加入你目前的語音頻道並播放測試提示音（啟用 `VOICE_ENABLED` 時可用）。
- `/sing` 輸入歌名或 YouTube 連結，確認後在同一則私人訊息查看排隊、轉唱與播放進度。
- `/player` 重新開啟自己的私人播放器。點了多首時可用「順序」選擇自己的第 1 至第 10 首。
- `/queue` 私下查看目前語音頻道的播放清單。
- `/skip` 跳過自己正在播放的歌，保留其餘清單。
- `/leave`：讓大肥魚離開目前語音頻道並釋放資源（啟用 `VOICE_ENABLED` 時可用）。
- `/stop` 停止語音並清空本伺服器的點歌清單。清單有別人的歌時，需具備「管理伺服器」權限。
- `/voice-test`：在目前語音頻道播放測試提示音並顯示連線與收音狀態（啟用 `VOICE_ENABLED` 時可用）。
- `/voice-preview`：在目前語音頻道試聽三組台灣中文聲線或指定單一聲線（啟用 `VOICE_ENABLED` 時可用）。
- `/live2d`：查看 VTube Studio 連線與模型表情清單、測試嘴型動畫、切換或重設表情（啟用 `VTS_ENABLED` 時可用）。

## 文字與語音點歌

有[唱歌設定與模型](scripts/singing/README.md)並啟用語音連線後，文字點歌不需要 ASR 或 TTS。

1. 進入語音頻道，在允許使用指令的文字頻道輸入 `/join`。
2. 輸入 `/sing`，在「歌名」欄填入 `星座になれたら`、歌手和歌名，或貼上單支 YouTube 影片網址。
3. 核對只有你看得到的曲名，90 秒內按「確認開唱」。選錯時按「取消」，重新點歌。貼影片連結會先檢查本機歌曲與轉唱快取。啟用 YouTube 搜尋後，只有缺少可用音檔時才需在確認後下載。遇到驗證或限流時會暫停連網點歌，仍可使用本機歌曲及有效快取。
4. 留在大肥魚所在的語音頻道。確認後，每首歌的私人訊息會顯示排隊位置、轉唱進度或播放器。離開或切換語音頻道會移除自己在原頻道點的歌。
5. 待播時可按「取消點歌」。輪到自己的歌時，進度條約每 5 秒更新。用按鈕暫停、繼續、前後移動 10 秒、從頭播放或跳過。按「跳轉」可輸入 `02:30` 或 `150`。音量調整會影響語音頻道中所有人聽到的這首歌，範圍為 0 到 100%。正常播完可按「再點一次」。

每個伺服器依確認順序排隊，含播放中最多 20 首，每人最多 10 首。播放時會依序預先準備後面兩首。例如播放 A 時先準備 B，B 準備好就接著準備 C。等 B 開始播放才會準備 D。按「播放清單」或使用 `/queue` 可私下查看同語音頻道的曲名。其他成員看不到你的私人點歌訊息。

**舞台播放控制**　從大肥魚所在的語音頻道開啟原本的 Discord Activity。文字或語音點歌開始播放後，舞台底部就會顯示封面、曲名和進度，Live2D、嘴型與字幕會繼續運作。開唱時立麥會從舞台下方升起，燈環跟著嘴型明暗變化。暫停時燈環熄滅，唱完後立麥自動收起。一般語音回覆不會升起立麥。已開啟舞台的觀眾不用重新進入，播放途中加入也能看到當前進度。

播放 YouTube 歌曲時，舞台優先使用唱歌設定檔旁 `cache/covers/` 的縮圖。若缺圖且已開啟 YouTube 功能，大肥魚會在背景讀取公開縮圖。多人觀看共用快取。本機歌曲或無法取得縮圖時會顯示大肥魚插圖。

只有仍在同一語音頻道的點歌者看得到操作按鈕和滑桿。拖曳進度條可預覽時間，放開後跳轉。音量滑桿會調整整個語音頻道聽到的歌曲音量。也可以暫停、繼續、快轉或倒退 10 秒。播完後控制列自動收起，換歌時控制權交給下一位點歌者。

`/sing` 與 `/player` 的私人訊息保留原本的操作，不會另開 Activity 或張貼公開面板。舞台控制列沿用既有 Activity 服務，無需額外設定。未啟用 Activity 時仍可使用私人訊息操作。

Discord 的互動更新期限為 15 分鐘。長時間排隊若畫面不再更新，按「重新整理」即可接續，關閉訊息後也能用 `/player` 重新開啟。訊息過期不會取消歌曲，也不必重複點歌。播放清單在記憶體中，重啟後不保留。

文字點歌確認後，原訊息約每 3 秒更新預估剩餘時間、累計耗時和目前步驟。下載時先顯示「正在估算」，音訊轉檔後依歌曲長度、Giant 實際分軌速度和本次啟動以來的成功轉唱耗時調整預估。百分比只代表分軌進度。命中快取會直接進入播放。語音點歌可在字幕和主控台查看處理步驟和預估時間。

也可以在允許指令的文字頻道送出 `@大肥魚 點歌 晚餐歌` 或 `@大肥魚 https://youtu.be/UsjsYMo3O1Q`。請使用 Discord 的實際提及。這種方式的回覆全頻道可見，只有原點歌者能按鈕確認。只貼網址不會自動點歌。支援 YouTube 一般網址、短網址及 YouTube Music 網址。附有播放清單或時間參數時，只處理該影片的完整歌曲。

啟用語音、ASR 和 TTS，備妥[唱歌設定與模型](scripts/singing/README.md)後，可以說「大肥魚，點歌 晚餐歌」或「大肥魚，唱一首歌」，等她問歌名再回答。直聊模式可以直接說本機曲庫裡的歌名。只有點歌者本人能在同一個語音頻道於 90 秒內說「對」或「確認」開始轉唱。說「取消」放棄這次點歌。準備或播放時說「停一下」或使用 `/stop` 中止。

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

```sh
npm run download:asr
```

下載本機 CPU 語音辨識模型（通用版 SenseVoice INT8，來源為 Hugging Face `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`，約 228 MB）到 `ASR_MODEL_DIR`。使用預設 `ASR_PROVIDER=sherpa` 時需執行一次。模型目錄內會寫入 `.model-source` 來源標記；若目錄中是舊版或來源不明的模型（沒有標記或標記不符），再次執行會自動重新下載並覆蓋。升級程式後需重跑 `npm run download:asr`，否則會繼續沿用舊的粵語模型。

```sh
npm run download:asr:qwen3
```

下載 Qwen3-ASR 0.6B INT8（sherpa-onnx 官方匯出版，來源為 Hugging Face `csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25`，約 940 MB）到 `ASR_QWEN3_MODEL_DIR`，供 `ASR_PROVIDER=sherpa-qwen3` 使用；同樣以 `.model-source` 標記判斷是否需要重新下載。`ASR_PROVIDER=sherpa-qwen3` 時直接執行 `npm run download:asr` 也會下載這個模型；`npm run download:asr -- sensevoice` 或 `-- qwen3` 可明確指定。

#### 語音辨識模型取捨

兩者都只用 CPU、不佔 GPU 顯存。下表為本機實測（i5-13600K、`ASR_THREADS=4`、sherpa-onnx-node 2.0.3，同時有其他程式佔用 CPU；每個音檔跑 5 次取中位數，僅為單機量測，並非真實 Discord 通話驗收）：

| | SenseVoice Small（`sherpa`） | Qwen3-ASR 0.6B（`sherpa-qwen3`） |
| --- | --- | --- |
| 模型大小 | 約 228 MB | 約 940 MB |
| 載入時間 | 約 0.9 秒 | 約 2.5 秒 |
| 記憶體（行程 RSS） | 約 0.4 GB | 約 1.5 GB |
| 約 1.5 秒短句 | 約 0.04 秒 | 約 0.4～0.5 秒 |
| 5.6 秒中文 | 約 0.11 秒 | 約 0.8～1.1 秒 |
| 7.2 秒日文／英文 | 約 0.14～0.17 秒 | 約 1.0～1.6 秒 |
| 20 秒 | 約 0.4 秒 | 約 3.1～3.4 秒 |

- Qwen3-ASR 在測試音檔上的辨識錯字較少，且同一段音訊中先後出現中、英、日三種語言時都能各自轉寫；SenseVoice 在同樣的混合音檔會漏掉整段英文。
- Qwen3-ASR 每句大約多出 0.4～1.5 秒延遲（與句長成正比），記憶體多約 1 GB；`ASR_THREADS` 從 4 調到 8 沒有變快。
- Qwen3-ASR 自帶標點；中文輸出可能簡體、繁體混雜，會由既有的簡轉繁流程統一為繁體。
- Qwen3-ASR 單段音訊約 30 秒內可完整轉寫，更長的片段尾端可能被截斷（`VOICE_MAX_SEGMENT_SEC` 預設 30 即在範圍內）。
- Qwen3-ASR 可用 `ASR_QWEN3_HOTWORDS` 設定熱詞（逗號分隔，例：`ASR_QWEN3_HOTWORDS=大肥魚`），熱詞會放進模型的提示，在聲音不夠清楚時讓模型較容易選到這些詞。這只是提示而非強制替換：發音清楚的其他詞不會被改成熱詞，也不保證每次都能改對。請只放少數幾個專有名詞；詞越多每句辨識越慢，也會佔用模型能處理的音訊長度。目前僅以合成語音加雜訊做過本機測試，尚未在真實 Discord 語音驗收。
- 切換方式：執行 `npm run download:asr:qwen3` 後，在 `.env` 設 `ASR_PROVIDER=sherpa-qwen3`、`ASR_LANGUAGE=auto`，重新啟動即可；改回 `ASR_PROVIDER=sherpa`、`ASR_LANGUAGE=zh` 即恢復 SenseVoice。

## 查詢個人記憶

啟用 Discord Working Memory 後，可透過主庫的唯讀檢視表查詢個人資料。DBeaver 可在「檢視表」下重新整理，或直接執行以下 SQL。

```sql
SELECT 發言者, 分類, 欄位, 欄位類型, 寫入方式, 內容, 原始發言, 更新時間, 到期時間
FROM working_memory_facts
ORDER BY 發言者, 分類, 欄位;

SELECT * FROM working_memory_fields ORDER BY 欄位類型, 分類, 欄位;

SELECT 發言者, 依據類型, 內容, 原始發言, 訊息ID, 摘要引用, 更新時間, 到期時間
FROM working_memory_evidence ORDER BY 更新時間 DESC;
```

固定欄位共九項，包括稱呼、已確認別名、偏好語言、興趣、聊天風格、語音偏好、避免話題、說話習慣和專屬玩笑。只有稱呼是單值。容量為 NULL 表示沒有固定筆數上限，實際回覆仍受提示長度限制。舊版「回答長度」會合併至聊天風格。

「與大肥魚的關係」單獨保存本人的明確自述，只作聊天背景。「動態自訂」是使用者手動指定的其他資料。每位成員的資料按伺服器和帳號分開，均存於原有 SQLite 主庫。

個人摘要依最近 24 筆有效的自動證據整理，最多 220 字。寫入方式「摘錄」表示先直接列出證據。「模型」表示輔助模型已整理並完成逐句複核。第三份清單可追查來源，摘要引用為 1 表示該則訊息被引用。手動指定的內容獨立保留，不送摘要模型。

啟動時自動轉換舊欄位並保留整理進度，無須重設。可透過 `/memories` 私下查看，用 `/forget` 指定依據名稱（例如「常用軟體」）移除該類資料，或指定「個人摘要」移除整段摘要和所有自動摘要依據。固定欄位、與大肥魚的關係和獨立手動資料會保留。

「聊天風格」記錄本人希望大肥魚怎麼回。「說話習慣」按頻道記錄跨日重複的表達、統計及日期。「專屬玩笑」記錄本人明說或常用的梗，僅供理解玩笑。可從 `working_memory_style_evidence` 檢查統計及原始例句。自動整理不再擷取作業系統、CPU、GPU 和 RAM。升級開啟個人記憶時會移除這些舊欄位及其相關待確認、還原資料，保留其他欄位、原始發言和歷史進度。

### 成員與群組關係

啟用自動整理後，記憶頻道可整理本人明說的關係，包括沒有呼叫 Bot 的發言。建議直接標記成員，例如「我跟 @阿明 是同事」或「我和 @阿明、@小黑 是同一個 FF14 固定團」。同頻道的直接回覆可依原作者識別「你」。舊封存只剩顯示名稱時，須能唯一對應到該頻道出現過的帳號。同名或無法辨識的對象會略過。

每種關係各自記錄。朋友、同事及不同遊戲的隊友可以並存。具方向的身分按雙方視角顯示。群組依名稱與頻道區分，可用「我在 FF14 固定團擔任團長」「我退出 FF14 固定團了」更新。明確的常見句型由程式核對，其他候選關係由模型審核。支援的句型有限，未提到或久未互動不會自動推斷關係已結束。

文字對話只使用提問者自己在該頻道說過的關係，按最新說法整理摘要。雙方說法有衝突時，該項不加入回覆。語音不讀取成員關係。用 `/memories` 私下查看本人紀錄，`/memory-undo` 可還原最近的自動變更。用 `/forget` 指定「成員關係」或「群組關係」可刪除自己在本伺服器提供的整類陳述，其他人提供的紀錄仍由對方管理。

```sql
SELECT * FROM working_memory_relations ORDER BY 最後陳述時間 DESC;
SELECT * FROM working_memory_relation_history ORDER BY 發言時間 DESC;
```

「發言時間」和「下次變更時間」代表證據時間。原始發言可用頻道與訊息 ID 回查 `channel_messages`。既有歷史進度會保留，升級後自動補判符合條件的舊訊息。

## 重設與重新整理個人記憶

先停止 Bot 和其他會修改記憶的程序，再執行會寫入的指令。兩個預覽指令只顯示統計。

| 指令 | 作用 |
|---|---|
| `npm run reset:extract -- --dry-run` | 預覽所有伺服器將被清除的自動記憶和進度 |
| `npm run reset:extract` | 清除 SQLite 自動記憶與擷取進度，以及 Discord Working Memory 的自動值、待確認項目、含自動值的還原紀錄與重播進度 |
| `npm run memory:replay` | 離線統計記憶頻道內符合自述條件的歷史訊息，包含已處理的候選。需設定 `DISCORD_CLIENT_ID` 以排除 Bot |
| `npm run memory:replay -- --apply` | 使用現有輔助模型依發言順序分批整理歷史對話，寫入 Discord Working Memory |

預設在 Bot 啟動時自動整理歷史。新增頻道到 `MEMORY_CHANNELS` 後重啟即可。只處理 Bot 有權查看和讀取歷史、且本次同步成功的頻道。每次同步量受 `ARCHIVE_MAX_BACKFILL` 限制。同步後依發言先後整理，後續補抓的舊頁也能接續。只想從新對話開始累積時，在啟動前設定 `MASTRA_MEMORY_AUTO_REPLAY=false`。

啟動終端機會顯示 `[memory] 歷史整理進度`，列出符合條件的訊息總數、已處理數、百分比與剩餘數。進度有變化時，每 10 秒或每 50 則更新，結束時再顯示最終進度。待重試訊息計入剩餘數，預估時間依本輪速度計算。

歷史整理也會讀取未曾呼叫 Bot 的發言。每批最多 30 則同頻道訊息，前後各最多 3 則作為上下文。符合安全條件的疑問句、短答、外語與省略主詞的訊息都會送給輔助模型。空白、超過 400 字元、敏感內容、管理指令及無法安全遮蔽的提及會略過。模型只看到發言代號，Bot 只能提供前文。候選須經過原文、發言者和第二輪模型複核，明確的 Bot 提問與本人肯定短答另核對 Discord 回覆關係。跨日重複用語與具名成員關係另有各自的檢查。

進度總數是可送審的成員訊息數，不等於寫入的記憶數。首次升級會重新檢查舊版已略過或已看過的發言，無需重設。沿用原發言時間計算期限，保護較新的值、手動設定和忘記紀錄。背景推論會讓即時對話優先，完成後依訊息 ID 記錄進度，重啟時接續。

大肥魚直接回覆成員並問「你常用 Krita 嗎？」時，該成員在同頻道兩分鐘內緊接著回答「對啊」，系統會把這一問一答交給模型複核。通過後以成員回答的訊息 ID 和發言時間記錄。若有人插話、回覆指向別則訊息或舊封存缺少 Bot 的回覆關係，就不依短答建立記憶。無須重設歷史進度。

`reset:extract` 保留手動記憶、忘記時間、頻道歷史、日記、Studio 聊天與追蹤。預設下次啟動會重新整理。舊系統沒有記下刪除時間的資料仍可能從原始訊息重新擷取。

手動重播供維護使用。套用時以正式 Bot 的唯讀 Discord API 核對自身及記憶頻道所屬伺服器，從本機封存讀取訊息，更新 Working Memory 和共用進度，不啟動 Bot 或傳送訊息。

**`npm run reset:db` 會刪除整個主資料庫，包括 Discord Working Memory、手動記憶、忘記紀錄、歷史與進度。** 重啟後會重新同步歷史。Studio 測試聊天、測試檔案、Trace 及舊版備份均獨立保留。

## 疑難排解

- 機器人不回應：確認大肥魚在該頻道具備「檢視頻道」與「傳送訊息」（討論串為「在討論串中傳送訊息」）權限、有標記機器人或回覆其訊息，且已啟用 Message Content Intent；若無法使用斜線指令，另檢查 `COMMAND_CHANNEL_MODE` 與 `COMMAND_CHANNELS` 設定。
- 回覆「無法連線」：確認模型服務可存取，且 `LLM_API_URL` 正確。
- 回覆「模型服務回報錯誤」：確認 `LLM_MODEL` 與 `LLM_API_KEY` 正確。
- 回覆「逾時」：調高 `LLM_TIMEOUT_MS`，或降低 `LLM_MAX_OUTPUT_TOKENS`。
