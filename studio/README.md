# 大肥魚 Mastra Studio

Windows 在此目錄執行 `start-studio.cmd`，看到 ready 後開啟 [大肥魚聊天](http://127.0.0.1:4111/agents/dafeiyu/threads/new)。在啟動視窗按 Ctrl+C 結束。已有服務時直接開啟網頁即可。

這是獨立的本機文字測試環境，需先啟動既有 Strata。從 Git 主工作目錄讀取 .env 的 LLM 設定和人設。測試室提供串流回覆、台北時間工具與最近 16 則訊息的對話記憶。可用 Threads 切換對話，Traces 查看工具步驟與耗時。對話與追蹤保存在 studio/.local，請勿用來輸入密鑰。

Discord bot、正式記憶庫、語音和 Live2D 沒有接到此測試室。修改本機程式設定後可重新啟動 Studio。

## 繁體中文介面

啟動時自動套用本機繁中補丁，僅翻譯常用介面的固定文字。套件升級可能改變介面結構，請重新確認翻譯。在 studio 目錄執行 npm run zh 可以重新套用，npm run restore 可還原英文至下次啟動。操作後請重新整理網頁。
