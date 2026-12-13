import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function readerSource(root: string) {
  return existsSync(join(root, "src", "threads-server.ts")) && existsSync(join(root, "node_modules", "tsx"));
}

// 只比對 Reader 執行檔與讀取流程，避免重新編譯或修改 Bot 人設造成重啟。
export function readerVersion(root: string, source = readerSource(root)) {
  const hash = createHash("sha256");
  for (const name of [
    "threads-server", "threads-version", "threads-http", "threads-browser", "threads-html",
    "threads-images", "threads-video", "threads-timing", "tools/threads-reader", "tools/threads-cache",
    "core/vision", "core/text",
  ]) {
    const path = join(root, source ? "src" : "dist", name + (source ? ".ts" : ".js"));
    hash.update(name).update("\0").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).update("\0");
  }
  return hash.digest("hex");
}
