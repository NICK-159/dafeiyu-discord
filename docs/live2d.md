# Live2D 換模指南

大肥魚用「打招呼」、「害羞」等行為表達意圖。Discord Activity 和 VTube Studio（VTS）各自決定怎麼表演，兩邊可使用不同模型。支援範圍以目前 Cubism 渲染器能載入的模型和下列控制方式為準。

## 在本機試配 Discord 舞台

以下用「打招呼」示範如何讓角色臉紅並舉手。截圖取自本機試配頁，黃色標記和檔案位置圖是操作提示。點圖可看原尺寸。`Example` 和圖中的檔名都是範例，請選自己模型的檔案。預覽不會登入 Discord 或控制 VTS。

### 開啟本機預覽

每套模型使用獨立資料夾，保留貼圖、物理、表情和動畫的相對路徑。全部資源應位於 `.model3.json` 所在目錄或其子目錄。預覽需要前端元件，可將 `ACTIVITY_VENDOR_DIR` 指向已備妥元件的目錄，或執行 `npm run download:activity`。

在專案根目錄執行以下指令。第一行檢查模型，第二行啟動預覽。開啟終端機顯示的本機網址，確認左上角顯示「本機預覽」。

```powershell
npm run live2d:inspect -- "data/live2d/Example/Example.model3.json"
npm run live2d:inspect -- "data/live2d/Example/Example.model3.json" --preview
```

### 試播「打招呼」

[![本機試配面板標示三個操作位置。先選打招呼，再選臉紅表情和舉手動畫，最後按預覽動作。](images/live2d/try-action.png)](images/live2d/try-action.png)

1. 在「本機試配」的第一個選單選 **打招呼**。預設的「重設」會停用表情和動畫選單。
2. 在「表情」選 `.exp3.json`，在「動畫」選 `.motion3.json`。缺少其中一種資源時，該欄可留「無」。
3. 按 **預覽動作**，確認臉部和手部反應。可按左上角「切換全身」檢查構圖。

### 測試嘴型與控制方向

[![控制軸選擇 mouthOpen，將下方滑桿往右拖，角色張開嘴巴。](images/live2d/mouth-open.png)](images/live2d/mouth-open.png)

1. 在 **控制軸** 選 `mouthOpen`。選項中 `·` 後方列出實際綁定的參數，每個模型可能不同。
2. 左右拖動 **滑桿**，確認嘴巴能閉合和張開。也可改選 `headYaw` 檢查轉頭方向，或分別測試 `eyeOpenLeft` 和 `eyeOpenRight`。

滑桿只供即時試看，數值不會寫入設定片段。按「預覽動作」可回到自動控制。若方向相反或幅度不合適，請依下方「模型專屬設定」調整 `invert` 或 `gain`。

### 儲存對應並確認

**切換行為或選「重設」前，先複製設定片段。** 面板一次只顯示一個行為的對應，切換後會更新內容。

[![左側反白選取設定片段，右側示意校正檔 dafeiyu.model.json 和入口檔 Example.model3.json 放在同一層。](images/live2d/save-mapping.png)](images/live2d/save-mapping.png)

1. 點進「設定片段」，按 `Ctrl+A`、`Ctrl+C` 複製完整 JSON。
2. 在入口檔旁找到面板底部提示的校正檔，預設為 `dafeiyu.model.json`。第一次建立時直接貼上完整片段。若檔案已存在，只合併 `expressions` 和 `motions` 中的行為項目，保留其他設定。要移除舊對應，請刪除檔案中的該項，選「無」只影響試播。
3. 存檔後按終端機的 `Ctrl+C` 結束預覽，重新執行預覽指令並開啟新網址。選「打招呼」，確認表情和動畫已自動帶入。
4. 確認效果後，將本機 `.env` 的 `ACTIVITY_MODEL_DIR` 指向新入口。設定在服務啟動時載入。往後可直接執行 `npm run live2d:inspect -- --preview`。

### 同一個資料夾有多個模型時

只有一個入口可直接填資料夾。多個入口時請指定完整的 `.model3.json` 路徑。無法判定唯一入口或設定格式錯誤時，舞台會退回語音模式。若後端重啟時換了模型、素材或校正設定，已開啟的舞台會在重連時重新載入。

同一層有多個入口時，系統只會載入該入口與校正檔明列的資源。此時建議用入口名稱分開保存校正，例如 `Alice.model3.json` 對應 `Alice.dafeiyu.model.json`，沒有該檔才讀同目錄的 `dafeiyu.model.json`。未在入口宣告的動畫和表情請在校正檔填寫完整相對路徑。

## 模型專屬設定

標準模型可以省略 `dafeiyu.model.json`。檔案採用 UTF-8 JSON。以下檔名和參數僅供示範，保留需要的欄位即可。

```json
{
  "version": 1,
  "parameters": {
    "headYaw": { "id": "Turn", "invert": true, "gain": 0.8 },
    "mouthOpen": ["LipsOpen", { "id": "Chin", "gain": 0.6 }],
    "smile": "Smile",
    "bodyRoll": false
  },
  "expressions": { "害羞": "face/blush.exp3.json" },
  "motions": { "打招呼": "moves/wave.motion3.json" },
  "camera": { "scale": 1.05, "offsetY": -0.03 }
}
```

| 欄位 | 用法 |
| --- | --- |
| `parameters` | 指定參數 ID 或用物件調整方向與增益。陣列可同時驅動多個參數。`false` 停用該軸。 |
| `expressions` | 對應表情。預設比對確切名稱與繁簡字，遇到同名請指定相對路徑。 |
| `motions` | 指定單次播放的 `.motion3.json`。支援 Parameter 曲線的直線、貝茲、階梯與反階梯插值。結尾淡出回到當前姿態，不處理循環、事件或部件透明度軌。 |
| `camera` | `scale` 為構圖倍率。正的 `offsetY` 往下移，單位為舞台可用高度的比例。 |

可用控制軸包含頭部 `headYaw`、`headPitch`、`headRoll`，身體 `bodyYaw`、`bodyPitch`、`bodyRoll`，視線 `gazeX`、`gazeY`，雙眼 `eyeOpenLeft`、`eyeOpenRight`，眉毛 `browLeft`、`browRight`，以及 `mouthOpen`、`smile`、`breath`。

匯入器會讀取模型群組、顯示資訊和物理輸出，啟動舞台後再用實際參數 ID、上下限和預設值綁定。缺少顯示資訊時仍可在預覽檢查。若映射無效或目標是物理輸出，該軸會略過，請改填控制它的輸入。表情和動畫不會覆寫已綁定的嘴型軸。

匯入結果保存在本機 `data/live2d-cache/`。入口、資源清單、校正或排除條件改變時會重建。快取可捨棄，手動校正請保存在模型旁。請勿提交模型、校正檔或本機設定。

## 新增共用行為與 VTS 對應

內建行為有點頭、搖頭、歪頭、湊近、嚇一跳、害羞、打招呼、解說、開心、無奈、生氣、委屈、臉紅和愛心眼。想增加動作時，可在本機建立 `data/live2d-behaviors.json`。

```json
{
  "actions": {
    "得意": {
      "duration": 2.4,
      "gesture": "歪頭",
      "mirror": true,
      "pose": { "headPitch": 0.15, "smile": 0.45, "gazeX": 0.2 }
    }
  },
  "vts": {
    "Example": { "打招呼": "Wave", "得意": "Proud" },
    "Other": { "打招呼": "Hello" }
  }
}
```

- 行為名稱可用中英文字、數字、底線和連字號，最長 24 字。`duration` 為姿態偏移秒數，範圍為 0.2 到 30。`gesture` 可選用前六種內建動作之一，沿用該動作的原始長度。
- `pose` 在自然姿態上疊加偏移，每軸介於 −1 到 1。`mirror` 使橫向偏移隨動作方向翻轉。`mouthOpen` 由播放音訊控制。
- VTS 追蹤輸入請在 VTS 內對應到新模型。上例以 VTS 顯示的模型名稱為索引，目標為該模型的表情名稱或 `TriggerAnimation` 快捷鍵名稱。未設定時會嘗試比對行為名稱。切換模型後重新探索。`VTS_AUTO_DISCOVER=false` 時僅使用 `VTS_EXPRESSIONS` 白名單中的表情。VTS 通用姿態需要 `VTS_IDLE_MOTION=true`。
- AI 使用 `[live2d:打招呼]` 或 `[live2d:點頭、臉紅]`。模型檔名和操控快捷鍵不再直接放入 AI 提示詞。若要保留舊模型的特殊動作，請為它定義共用行為並對應檔案。缺少特殊資源時仍會嘗試通用姿態。

## 對話和唱歌

待機時點擊舞台可在自己的畫面觸發打招呼。播放和對話期間優先呈現房間動作。舞台支援整首歌曲的嘴型時間軸。新轉唱的歌曲會在混音前提取人聲強度，另存為歌曲快取旁的 `.rms` 檔。舊快取或缺少人聲資料的歌曲沿用混音音量，間奏可能仍有嘴型。

唱歌時的姿態跟著歌走，由三種資料驅動：

- **節拍**：身體每拍下沉再彈起，頭和身體每兩拍左右擺一個來回。主歌幅度小，副歌放大。平均拍長短於約 0.4 秒的快歌改以兩拍當一拍，避免看起來像在抖。
- **音高**：高音抬頭、挑眉、微笑；低音微收下巴。長音會逐漸閉眼並輕輕顫動。
- **樂句**：開口前吸氣，開口時視線回正並微微前傾，句尾眨眼放鬆。前奏和間奏改為跟拍點頭、左右張望。

節拍和音高來自新轉唱歌曲的表演譜。只有 `.rms` 的舊快取僅有樂句演出，律動改以固定速度進行。沒有人聲強度的歌曲和 VTS 維持原本的固定搖擺。模型缺少的控制軸會自動略過。

本機預覽的「本機試配」面板有 **試唱** 按鈕，會播放一段約 40 秒的合成歌曲（前奏、主歌、副歌、間奏、副歌），按鈕旁可選速度並顯示目前段落。聲音由瀏覽器即時合成，鼓點落在拍點上，可取消勾選 **聲音** 靜音。勾選 **只用舊動畫** 可即時切回固定搖擺對照，聲音不中斷。選 170 BPM 可看快歌的兩拍律動。

要用已轉唱的歌曲驗收，啟動預覽時加上 `--songs <轉唱設定檔 config.json>`（省略時讀 `VOICE_SINGING_CONFIG`，再不然是 `data/singing/config.json`）。「試唱」旁的選單會列出設定檔旁 `cache/` 裡有 `.rms` 的歌，以轉唱時間和長度標示。選一首按 **試唱** 會播放成品並讓模型照時間軸表演，可拖曳進度條跳段。沒有 `.perf` 的舊歌第一次會顯示「分析中…」，用設定檔的 `rvcPython` 執行 `scripts/singing/performance.py --mix` 補做表演譜，約需半分鐘；結果存在 `data/live2d-cache/perf/`，不會寫進歌曲快取。分析失敗時仍可播放，只有樂句演出，面板會顯示原因。
