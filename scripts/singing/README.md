# 本機唱歌

將下方範例另存為專案內的 `data/singing/config.json`，填入這台機器的絕對路徑。也可以用 `VOICE_SINGING_CONFIG` 指向另一份設定檔。修改後重新啟動程式才會載入。請將設定、音檔、聲線、模型和快取留在本機。

```json
{
  "giantPython": "D:/models/giant/.venv/Scripts/python.exe",
  "giantImports": ["D:/models/giant/accom_separation"],
  "giantYaml": "D:/models/giant/accom_separation/ckpt/bs_roformer/config_bd_roformer.yaml",
  "giantWeights": "D:/models/giant/G.ckpt",
  "rvcPython": "D:/models/rvc/.venv/Scripts/python.exe",
  "rvcRoot": "D:/models/rvc",
  "rvcIndex": "D:/models/rvc/logs/dafeiyu/added.index",
  "youtube": false,
  "keepSources": false,
  "residentBatch": true,
  "raiseLowPhrases": true,
  "guideLeadPitch": true,
  "songs": [
    { "title": "晩餐歌", "language": "ja", "aliases": ["晚餐歌"], "file": "D:/music/song.wav" }
  ]
}
```

- 需要可執行的 `ffmpeg`、NVIDIA CUDA、PyTorch、NumPy、SciPy 和 SoundFile。分軌環境另需 PyYAML 與 Giant BS-RoFormer 相依套件。`giantImports` 依序列出額外的 Python 模組目錄，需可從 `models.bs_roformer.bs_roformer` 匯入 `BSRoformer`。三軌順序為主唱、和聲、伴奏，取樣率 44.1 kHz。
- 轉唱環境另需 soxr 與相容的 RVC 執行環境。`rvcRoot` 內需有 `configs.config.Config`、`infer.vc.modules.VC`、`infer.rmvpe.RMVPE`、`assets/weights/dfyUV100.pth`、`assets/hubert_base/` 與 `assets/rmvpe/rmvpe.pt`。索引請指定這條聲線的完整檔名。只使用信任的本機模型和程式。
- `language` 可填 `ja`、`en` 或 `zh`，在支援語言標記的 TTS 上控制確認歌名時的讀音。唱歌使用原曲的發音和旋律。由 RVC C 一次換聲，保留無聲區間，按人聲活動調整音量後混回伴奏。
- 預設只查本機曲庫。曲庫原曲若存於 `<影片 ID>/source.wav`，貼相同影片連結可以直接使用本機曲目與快取。設為 `"youtube": true` 且安裝 `yt-dlp` 後，查無可用本機資料時才會用歌名搜尋或依影片 ID 查標題，確認候選影片後才下載音訊。請只使用有權使用的歌曲。分軌和換聲在本機完成。
- `keepSources` 預設關閉。只有在平台及權利人允許下載、留存與轉唱時才開啟。開啟後，新下載的原始檔通過解碼及 1 秒至 6 分鐘檢查，就會連同影片 ID、標題、時長與 SHA-256 保存在設定檔旁的 `sources/`。即使之後分軌失敗，貼同一影片連結也能離線確認並重用原曲。輸入相同歌名也會比對已保存的標題。已登記的本機曲目優先，不會另存副本。
- 原曲沒有自動清理。關閉 `keepSources` 會停止讀寫，不會刪除舊檔。可在沒有任務執行時，依 `metadata.json` 找到並移除對應的整個子目錄。若原曲校驗失敗，請檢查檔案或移除該目錄後再試。轉唱快取需另外清理。
- `residentBatch` 預設開啟。首次需要轉唱時同時載入 Giant 與 RVC C，整首分軌完成後才換聲。Giant 每批兩段，最後若只剩一段就單獨處理。若雙段推論遇到 CUDA 顯存不足，會從當前批次改成單段繼續本首。兩個模型在待機時仍占用顯存，結束機器人時釋放。設為 `false` 可改回每次分開載入、單段推論。
- `guideLeadPitch` 預設開啟。先比對 Giant 分離主唱與合併人聲的 RMVPE 音高，利用主唱諧波判斷是否短暫跟到低聲部。短暫跟到低聲部時只修音高，持續衝突時逐漸減少換聲輸入中的和聲。若分離主唱太弱或未測得音高，會保留合軌供換聲模型辨識發音與匹配音量。若音高相近的兩個主唱音之間出現短暫空檔，且原本持續的高音和聲在空檔中突出，則改用主唱軌，避免把和聲接成主旋律。遇到寬聲場合唱會保守處理。若分軌同時漏掉旋律或人聲過弱，仍可能誤判。啟用時不需額外模型，與原合軌模式分開快取。設為 `false` 可改用原合軌模式及其既有快取。
- `raiseLowPhrases` 預設開啟。遇到至少 200 毫秒沒有音高的停頓才劃分樂句。至少有 350 毫秒可辨識音高、中位音高不超過 165 Hz、第 95 百分位不超過 265 Hz，且至少三成低於 150 Hz 時，整句升一個八度。主唱校音開啟時，會檢查換氣前後的音域，在相鄰低音長句延續升調，回到副歌時收窄過低的短滑音。伴奏不變。合唱可能讓音高判斷失準，若要停用低音樂句升調，設為 `false`。若也要保留合軌的原始音高判斷，請同時關閉主唱校音。
- 每次處理一首 1 秒至 6 分鐘的歌。首次需等待整首轉唱，成功後在設定檔旁的 `cache/` 保留 48 kHz 雙聲道 WAV，重複點歌直接讀取。更換上述設定後需重啟，快取會依設定分開。每分鐘約佔 11.5 MB。快取無自動清理，可在未處理歌曲時刪除。更新外部推論套件後可清除快取重算。

## 點歌快取與 YouTube 請求

- 同一個 Bot 的文字與語音點歌共用下載佇列。各伺服器仍需各自確認。相同查詢、相同影片的轉唱工作可以共用，最後一位等候者取消才會停止處理。未命中快取的不同歌曲會依序轉唱。
- 直接貼影片連結時會依影片 ID 檢查本機曲庫、目前設定下的轉唱快取和已啟用的原曲庫。有可用音檔時不會向 YouTube 發出請求。舊轉唱快取若沒有歌名，確認時會顯示影片 ID。只有舊快取又不知道歌名對照時，請使用連結點歌。
- 設定檔旁的 `youtube.sqlite` 保存影片 ID、標題、搜尋詞雜湊及請求時間。查詢結果有效 24 小時，過期的對照僅用來辨識本機歌曲。搜尋不同的歌名仍可能連網。請將這份資料庫與原曲、快取一起留在本機。
- 每次只下載一首，前次下載結束後至少等待 10 秒。下載遇到暫時網路錯誤、逾時或音訊傳輸中斷時，最多重試 3 次（含首次共 4 次）。每輪會隨機多等 0～20%，三輪分別等待 10～12、30～36、60～72 秒。私人進度訊息顯示重試次數和倒數，等待時可取消。搜尋遇到暫時網路錯誤或逾時仍只重試一次。HTTP 403、格式不可用、私人影片、年齡限制和無法觀看的影片不會自動重試。
- 下載器若跳過超過 80 MiB 的檔案、略過不符限制的影片或未產生音檔，會分別提示原因。本機 `youtube.sqlite` 的 `failures` 表只保留最近 20 筆失敗的時間、查詢或下載階段、分類和嘗試次數，不儲存下載器輸出。
- 遇到機器人驗證或請求限流時，所有伺服器的 YouTube 搜尋和下載先暫停 1 小時。若冷卻結束後 24 小時內再次觸發，依序延長至 2、4、8 小時，上限 8 小時。重啟仍保留冷卻時間。期間可點播本機音檔及有效轉唱快取，時間到後需重新點歌。
