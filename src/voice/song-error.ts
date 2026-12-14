const messages = {
  verification: "YouTube 要求登入或驗證，這次無法取得歌曲。",
  restricted: "這部影片需要登入或年齡驗證，無法匿名點播。",
  cooldown: "已暫停向 YouTube 發出請求。",
  network: "YouTube 連線失敗，請稍後再試。",
  private: "這是私人影片，無法取得歌曲。",
  unavailable: "影片已移除或目前無法觀看。",
  limited: "YouTube 暫時限制請求。",
  live: "無法點播直播或尚未首播的影片。",
  length: "歌曲長度必須介於 1 秒至 6 分鐘。",
  timeout: "歌曲處理逾時，請稍後再試。",
  missing: "缺少唱歌所需的執行檔，請管理員檢查安裝設定。",
  denied: "YouTube 拒絕存取（HTTP 403），已停止本次請求。",
  format: "yt-dlp 找不到可用的音訊格式，請改用其他版本或本機歌曲。",
  tooLarge: "原曲檔案超過 80 MiB 的下載上限。",
  filtered: "下載時影片不符合時長或非直播限制，請選擇已公開的 1 秒至 6 分鐘單曲。",
  noOutput: "下載器未產生有效音檔，請稍後再試。",
  interrupted: "YouTube 音訊傳輸中斷，未取得完整原曲。",
  youtube: "無法取得 YouTube 歌曲資料或音訊，請稍後再試。",
  decode: "無法解碼原曲，請檢查音訊檔案。",
  storage: "無法保存或讀取原曲，請管理員檢查原曲目錄與磁碟空間。",
  inference: "分軌或換聲失敗，請管理員檢查推論服務。",
};

export class SongError extends Error {
  constructor(readonly kind: keyof typeof messages, readonly resumeAt?: number) { super(messages[kind]); }
}

// 僅轉出固定訊息，第三方 stderr 可能含有網址、路徑及憑證。
export function songMessage(error: unknown): string | undefined {
  if (!(error instanceof SongError)) return;
  const message = messages[error.kind];
  if (!error.resumeAt) return message;
  const minutes = Math.max(1, Math.ceil((error.resumeAt - Date.now()) / 60000));
  return message + "約 " + minutes + " 分鐘後可再試，期間仍可點播本機歌曲。";
}

export function processFailure(program: string, error: { code?: string | number | null; killed?: boolean }, stderr: string): SongError {
  if (error.code === "ENOENT") return new SongError("missing");
  if (error.killed && program !== "yt-dlp") return new SongError("timeout");
  if (program === "ffmpeg") return new SongError("decode");
  if (program !== "yt-dlp") return new SongError("inference");
  if (/private video|video is private/i.test(stderr)) return new SongError("private");
  if (/confirm your age|age.restricted|sign in to view|members.only/i.test(stderr)) return new SongError("restricted");
  if (/sign in to confirm|not a bot|login.required|captcha/i.test(stderr)) return new SongError("verification");
  if (/HTTP Error 429|too many requests|rate.limit|this content isn.t available,? try again later/i.test(stderr)) return new SongError("limited");
  if (/HTTP Error 403\b|HTTP 403\b|403 Forbidden/i.test(stderr)) return new SongError("denied");
  if (/requested format is not available|no (?:video |audio )?formats? (?:found|available)|only images are available/i.test(stderr)) return new SongError("format");
  if (/no space left on device|disk full|unable to open for writing|permission denied|unable to rename file/i.test(stderr)) return new SongError("storage");
  if (error.killed || /timed? out|HTTP Error 408\b/i.test(stderr)) return new SongError("timeout");
  if (/HTTP Error 5\d\d|connection (?:reset|refused|aborted)|temporar(?:y|ily) failure|unable to resolve|name resolution|remote end closed|ECONNRESET|ENETUNREACH|getaddrinfo failed/i.test(stderr)) return new SongError("network");
  if (/video unavailable|video (?:has been |is )?(?:removed|unavailable)|does not exist|not available in your country/i.test(stderr)) return new SongError("unavailable");
  if (/IncompleteRead|ContentTooShortError|content too short|connection broken|bytes read, [0-9]+ more expected|transfer closed with .* bytes remaining|HTTP connection interrupted/i.test(stderr)) return new SongError("interrupted");
  if (/downloaded file is empty/i.test(stderr)) return new SongError("noOutput");
  return new SongError("youtube");
}

// yt-dlp 有時會略過檔案並回傳成功。僅在本次工作沒有產生音檔時檢查這兩種提示。
export function skippedDownload(output: string): SongError {
  if (/larger than max-filesize|exceeds? (?:the )?max-filesize/i.test(output)) return new SongError("tooLarge");
  if (/does not pass filter|did not pass filter/i.test(output)) return new SongError("filtered");
  return new SongError("noOutput");
}
