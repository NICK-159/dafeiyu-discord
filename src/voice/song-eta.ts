export type SongProgress = (stage: string, readyAt?: number, retryAt?: number) => void;

// 準備步驟的總數。步驟定義是 song-renderer.ts、song-youtube.ts 裡以圈號開頭的進度文字，增減步驟時要一起改這裡。
export const songStepTotal = 7;

// 把開頭的圈號步驟改成「第幾步/總步數」；沒有圈號的狀態原樣回傳。
export function songStep(stage: string): string {
  return stage.replace(/^([①-⑨])\s*/u, (_, mark: string) => mark.charCodeAt(0) - "①".charCodeAt(0) + 1 + "/" + songStepTotal + " ");
}

// 舞台字幕的回覆行。
export function preparingText(stage: string, readyAt?: number, retryAt?: number, now = Date.now()): string {
  return "準備中 " + songStep(stage) + "｜" + progressTime(readyAt, retryAt, now);
}

// 舞台字幕的聽到行：準備期間顯示誰點了哪首歌。拿不到顯示名稱時只放歌名，不顯示使用者 ID。
export function songRequest(title: string, requester?: string): { speaker: string; userText: string } {
  return requester ? { speaker: requester, userText: "點了《" + title + "》" } : { speaker: "", userText: "《" + title + "》" };
}

// 倒數只代表下次下載的時間，不當成整首轉唱的完成時間。
export function progressTime(readyAt?: number, retryAt?: number, now = Date.now()): string {
  if (retryAt === undefined) return remainingTime(readyAt, now);
  const seconds = Math.ceil((retryAt - now) / 1000);
  return seconds > 0 ? seconds + " 秒後重試" : "即將重試";
}

export function remainingTime(readyAt: number | undefined, now = Date.now()): string {
  if (readyAt === undefined) return "正在估算";
  const left = Math.ceil((readyAt - now) / 1000);
  if (left <= 0) return "超過預估時間，仍在處理";
  const minutes = Math.floor(left / 60);
  return "預估還要 " + (minutes ? minutes + " 分 " : "") + (left % 60) + " 秒";
}

// 秒數包括模型載入、分軌和後續換聲混音。下載與快取不參與校正。
export class SongTimings {
  private load = 8;
  private splitRate = .18;
  private rvcRate = .09;

  estimate(seconds: number) {
    return { load: this.load, split: seconds * this.splitRate, rvc: 6 + seconds * this.rvcRate };
  }

  record(seconds: number, load: number, split: number, rvc: number) {
    if (seconds < 30 || split <= 0 || rvc <= 0) return;
    const smooth = (old: number, sample: number) => .6 * old + .4 * Math.min(2 * old, Math.max(old / 2, sample));
    this.load = smooth(this.load, load);
    this.splitRate = smooth(this.splitRate, split / seconds);
    this.rvcRate = smooth(this.rvcRate, (rvc - 6) / seconds);
  }
}

export class SongEstimate {
  private firstBlock?: number;
  private rvcStart?: number;
  private readonly expected;
  private refining = false;
  private firstRefine?: { done: number; at: number };

  constructor(private readonly timings: SongTimings, private readonly seconds: number, private readonly start = Date.now()) {
    this.expected = timings.estimate(seconds);
  }

  initial() {
    const { load, split, rvc } = this.expected;
    return this.start + (load + split + rvc) * 1000;
  }

  block(done: number, total: number, now = Date.now()) {
    this.firstBlock ??= now;
    // 第一段包含 GPU 暖機。從第二段起以實際速度估算剩餘段數。
    const prior = this.expected.split * 1000 / total;
    const perBlock = (now - this.firstBlock + 2 * prior) / (done + 1);
    return now + (total - done) * perBlock + this.expected.rvc * 1000;
  }

  beginRvc(now = Date.now()) {
    this.rvcStart = now;
    return this.resumeRvc(now);
  }

  beginRefine() {
    this.refining = true;
  }

  refineBlock(done: number, total: number, now = Date.now()) {
    this.firstRefine ??= { done, at: now };
    // 排除模型載入，用第一段後的樣本估算剩餘工作。初始每段估一秒。
    const ms = (now - this.firstRefine.at + 1000) / (done - this.firstRefine.done + 1);
    return this.resumeRvc(now + (total - done) * ms);
  }

  resumeRvc(now = Date.now()) {
    return now + this.expected.rvc * 1000;
  }

  finish(now = Date.now()) {
    // 二次分離只處理部分歌曲，耗時不能併入一般換聲速度。
    if (this.refining || this.firstBlock === undefined || this.rvcStart === undefined) return;
    this.timings.record(this.seconds, (this.firstBlock - this.start) / 1000,
      (this.rvcStart - this.firstBlock) / 1000, (now - this.rvcStart) / 1000);
  }
}
