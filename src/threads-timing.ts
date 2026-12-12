import { AsyncLocalStorage } from "node:async_hooks";

const stages = [
  "share-redirect", "reader-http", "browser-launch", "browser-context", "page-setup",
  "native-http", "redirect", "response-wait", "html-body", "parse", "fallback", "media-scan",
  "image-download", "image-vision", "video-download", "frames", "vision", "cleanup", "post-cache", "vision-cache", "share-cache", "coalesced",
] as const;
type Stage = typeof stages[number];
export type Timing = { stage: Stage; offset: number; ms: number };
const current = new AsyncLocalStorage<{ origin: number; entries: Timing[] }>();

export function collectTimings<T>(entries: Timing[], run: () => T): T {
  return current.run({ origin: performance.now(), entries }, run);
}

export function markStage(stage: Stage, start: number, end = performance.now()) {
  const scope = current.getStore();
  if (!scope || scope.entries.length >= 40) return;
  scope.entries.push({ stage, offset: Math.max(0, Math.round(start - scope.origin)), ms: Math.max(0, Math.round(end - start)) });
}

export async function timed<T>(stage: Stage, run: () => Promise<T>) {
  const start = performance.now();
  try { return await run(); } finally { markStage(stage, start); }
}

// Reader 與 Bot 使用各自的單調時鐘，傳送相對時間，拒絕任意名稱、文字及超出請求範圍的值。
export function importReaderTimings(header: string | null, start: number) {
  if (!header || header.length > 4096 || !current.getStore()) return;
  try {
    const list = JSON.parse(header);
    if (!Array.isArray(list)) return;
    const elapsed = performance.now() - start;
    for (const entry of list.slice(0, 40)) {
      const { stage, offset, ms } = entry ?? {};
      if (!stages.includes(stage) || ["reader-http", "vision", "image-vision", "share-redirect"].includes(stage) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(ms) ||
          offset < 0 || ms < 0 || offset + ms > elapsed + 2) continue;
      markStage(stage, start + offset, start + offset + ms);
    }
  } catch { /* 舊版或異常計時資料不影響閱讀 */ }
}
