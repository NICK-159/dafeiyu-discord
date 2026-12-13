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
  "songs": [
    { "title": "晩餐歌", "language": "ja", "aliases": ["晚餐歌"], "file": "D:/music/song.wav" }
  ]
}
```

- 需要可執行的 `ffmpeg`、NVIDIA CUDA、PyTorch、NumPy、SciPy 和 SoundFile。分軌環境另需 PyYAML 與 Giant BS-RoFormer 相依套件。`giantImports` 依序列出額外的 Python 模組目錄，需可從 `models.bs_roformer.bs_roformer` 匯入 `BSRoformer`。三軌順序為主唱、和聲、伴奏，取樣率 44.1 kHz。
- 轉唱環境另需 soxr 與相容的 RVC 執行環境。`rvcRoot` 內需有 `configs.config.Config`、`infer.vc.modules.VC`、`infer.rmvpe.RMVPE`、`assets/weights/dfyUV100.pth`、`assets/hubert_base/` 與 `assets/rmvpe/rmvpe.pt`。索引請指定這條聲線的完整檔名。只使用信任的本機模型和程式。
- `language` 可填 `ja`、`en` 或 `zh`，在支援語言標記的 TTS 上控制確認歌名時的讀音。唱歌使用原曲的發音和旋律。主唱與和聲合併後由 RVC C 一次換聲，保留無聲區間，按人聲活動調整音量後混回伴奏。
- 預設只查本機曲庫。曲庫原曲若存於 `<影片 ID>/source.wav`，貼相同影片連結可以直接使用本機曲目與快取。設為 `"youtube": true` 且安裝 `yt-dlp` 後，找不到本機歌曲時會先用歌名搜尋或依影片 ID 查標題，確認候選影片後才下載音訊。請只使用有權使用的歌曲。分軌和換聲在本機完成。
- 每次處理一首 1 秒至 6 分鐘的歌。首次需等待整首轉唱，成功後在設定檔旁的 `cache/` 保留 48 kHz 雙聲道 WAV，重複點歌直接讀取。每分鐘約佔 11.5 MB。快取無自動清理，可在未處理歌曲時刪除。更新外部推論套件後可清除快取重算。
