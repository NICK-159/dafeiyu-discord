import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROJECT_ROOT } from "../config.js";

interface VendorDownloadItem {
  filename: string;
  label: string;
  urls: readonly string[];
  required: boolean;
}

const DEFAULT_VENDOR_DIR = path.join(PROJECT_ROOT, "data", "activity-vendor");

const VENDOR_FILES: readonly VendorDownloadItem[] = [
  {
    filename: "live2dcubismcore.min.js",
    label: "Live2D Cubism 4 Core（網頁模型核心）",
    urls: [
      "https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js",
    ],
    required: true,
  },
  {
    filename: "pixi.min.js",
    label: "PixiJS v6（WebGL 2D 渲染引擎）",
    urls: [
      "https://cdn.jsdelivr.net/npm/pixi.js@6.5.10/dist/browser/pixi.min.js",
      "https://unpkg.com/pixi.js@6.5.10/dist/browser/pixi.min.js",
    ],
    required: true,
  },
  {
    filename: "pixi-live2d-cubism4.min.js",
    label: "pixi-live2d-display Cubism 4 擴充",
    urls: [
      "https://cdn.jsdelivr.net/npm/pixi-live2d-display@0.4.0/dist/cubism4.min.js",
      "https://unpkg.com/pixi-live2d-display@0.4.0/dist/cubism4.min.js",
    ],
    required: true,
  },
];

async function downloadFirstSuccess(urls: readonly string[]): Promise<Buffer> {
  let lastError: unknown = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "dafeiyu-discord-activity-setup" },
      });
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} (${url})`);
        continue;
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length < 1024) {
        lastError = new Error(`檔案大小異常（${data.length} bytes）`);
        continue;
      }
      return data;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
  const targetDir = process.env.ACTIVITY_VENDOR_DIR?.trim()
    ? path.resolve(PROJECT_ROOT, process.env.ACTIVITY_VENDOR_DIR.trim())
    : DEFAULT_VENDOR_DIR;

  await mkdir(targetDir, { recursive: true });
  console.log(`[activity-setup] 準備下載網頁 Live2D 前端元件至：${targetDir}`);
  console.log("[activity-setup] 下載後將由本機同源提供，符合 Discord Activity CSP，不依賴外部 CDN。");

  for (const item of VENDOR_FILES) {
    try {
      const buf = await downloadFirstSuccess(item.urls);
      const outPath = path.join(targetDir, item.filename);
      await writeFile(outPath, buf);
      const kb = Math.round(buf.length / 1024);
      console.log(`[activity-setup] 已下載 ${item.filename}（${kb} KB）— ${item.label}`);
    } catch (error) {
      console.error(
        `[activity-setup] 下載 ${item.filename} 失敗：`,
        error instanceof Error ? error.message : error,
      );
      if (item.required) {
        process.exitCode = 1;
      }
    }
  }

  if (!process.exitCode) {
    console.log("[activity-setup] 完成！將 Live2D 模型資料夾路徑填入 .env 的 ACTIVITY_MODEL_DIR 即可啟用網頁 Live2D。");
  }
}

main().catch((error: unknown) => {
  console.error("[activity-setup] 執行失敗：", error instanceof Error ? error.message : error);
  process.exit(1);
});
