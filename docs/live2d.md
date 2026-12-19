# Live2D 換模指南

大肥魚用「打招呼」、「害羞」等行為表達意圖。Discord Activity 和 VTube Studio（VTS）各自決定怎麼表演，兩邊可使用不同模型。支援範圍以目前 Cubism 渲染器能載入的模型和下列控制方式為準。

## 在本機試配 Discord 舞台

1. 每套模型使用獨立資料夾，保留貼圖、物理、表情、動畫的相對路徑。全部資源應位於 `.model3.json` 所在目錄或其子目錄。
2. 在專案根目錄執行以下指令。第一行檢查模型，第二行提供本機試配。預覽需要前端元件，可將 `ACTIVITY_VENDOR_DIR` 指向已備妥元件的目錄，或執行 `npm run download:activity`。

```powershell
npm run live2d:inspect -- "data/live2d/Example/Example.model3.json"
npm run live2d:inspect -- "data/live2d/Example/Example.model3.json" --preview
```

3. 開啟終端機顯示的本機網址。選擇行為、表情和動畫，按「預覽動作」。選擇「控制軸」後拖動滑桿，確認方向、左右眼與嘴型幅度。切換全身和半身確認構圖。選「重設」再按預覽可清除動作。預覽不會登入 Discord 或控制 VTS。
4. 把需要的設定片段合併到面板提示的校正檔，預設為入口檔旁的 `dafeiyu.model.json`。每次只產生一個行為的片段，請保留其他設定。選「無」只影響試播，要移除既有對應請刪除設定中的那一項。按 Ctrl+C 結束預覽，重新執行可驗證修改。
5. 將本機 `.env` 的 `ACTIVITY_MODEL_DIR` 指向新入口。設定在服務啟動時載入，下一次啟動後重新開啟舞台。已設定入口時可直接用 `npm run live2d:inspect -- --preview`。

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
