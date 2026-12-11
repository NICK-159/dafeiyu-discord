import { format } from "node:util";

const METHODS = ["log", "info", "warn", "error", "debug"] as const;
type LogMethod = (typeof METHODS)[number];
type LogFn = (...args: unknown[]) => void;

/** 已安裝時間前綴的 console → 對應的還原函式；用來讓重複安裝維持冪等。 */
const installed = new WeakMap<object, () => void>();

const pad = (value: number): string => String(value).padStart(2, "0");

/** 本地時間的 log 前綴，例如 `[2026-12-11 23:15:42]`。 */
export function formatLogTimestamp(date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  return `[${day} ${time}]`;
}

/** 替每一行加上前綴（多行訊息的每一行都能對回時間）；空白行只留前綴。 */
export function prefixLogLines(prefix: string, text: string): string {
  return text
    .split("\n")
    .map((line) => (line.length > 0 ? `${prefix} ${line}` : prefix))
    .join("\n");
}

/**
 * 替 console 的 log／info／warn／error／debug 每一行加上本地時間前綴，回傳還原函式。
 * 只在 bot 進入點呼叫（不是 import 副作用）；終端機互動模式與 debug 工具不安裝。
 * 參數先以 util.format 組成字串（與 console 相同的格式化規則）再交給原方法，process.stdout.write 不受影響。
 * 對同一個 target 重複安裝不會疊加前綴，回傳的是同一個還原函式。
 */
export function installConsoleTimestamps(options: { target?: Console; now?: () => Date } = {}): () => void {
  const target = options.target ?? console;
  const existing = installed.get(target);
  if (existing) return existing;
  const now = options.now ?? (() => new Date());
  const methods = target as unknown as Record<LogMethod, LogFn>;

  const originals = new Map<LogMethod, LogFn>();
  const wrappers = new Map<LogMethod, LogFn>();
  for (const method of METHODS) {
    const original = methods[method];
    const wrapper: LogFn = (...args) => {
      original.call(target, prefixLogLines(formatLogTimestamp(now()), format(...args)));
    };
    originals.set(method, original);
    wrappers.set(method, wrapper);
    methods[method] = wrapper;
  }

  const restore = (): void => {
    if (installed.get(target) !== restore) return;
    installed.delete(target);
    for (const method of METHODS) {
      // 安裝之後若被別人換掉就不動它。
      if (methods[method] === wrappers.get(method)) methods[method] = originals.get(method)!;
    }
  };
  installed.set(target, restore);
  return restore;
}
