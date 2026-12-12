import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loginSettings, signInOnce } from "./threads-signin.mjs";
import { chromium } from "playwright";

async function main(mode) {
  if (mode !== "setup" && mode !== "login") throw new Error();
  const login = mode === "login";
  if (!existsSync(chromium.executablePath())) {
    console.log("正在安裝專案指定版本的 Chromium…");
    const cli = fileURLToPath(new URL("cli.js", import.meta.resolve("playwright/package.json")));
    execFileSync(process.execPath, [cli, "install", "chromium", "--no-shell"], {
      stdio: "inherit",
    });
  }
  const profile = join(homedir(), ".dafeiyu", "threads", "profile");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  // 安裝檢查使用暫存設定檔，避免開啟既有登入工作階段。
  const credentials = login ? loginSettings() : null;
  const browserEnv = { ...process.env };
  delete browserEnv.THREADS_USERNAME;
  delete browserEnv.THREADS_PASSWORD;
  const context = await chromium.launchPersistentContext(login ? profile : "", {
    env: browserEnv,
    channel: "chromium",
    headless: !login,
    offline: !login,
    ...(login && process.env.DISPLAY ? { viewport: null, args: ["--window-size=1280,800"] } : {}),
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    if (!login) {
      await page.goto("about:blank");
      console.log("Chromium 已通過本機啟動檢查。");
      return;
    }
    console.log("請在專屬視窗登入 Threads，完成後關閉該視窗。");
    const closed = context.waitForEvent("close", { timeout: 0 });
    const target = credentials ? "https://www.threads.com/login" : "https://www.threads.com/";
    const response = await page.goto(target, { waitUntil: "domcontentloaded" }).catch(() => {
      console.warn("無法載入 Threads，請在專屬視窗重新整理。");
    });
    if (credentials && response?.ok()) {
      const sent = await signInOnce(page, credentials).catch(() => false);
      console.log(sent ? "已送出一次登入，請確認結果或完成驗證。" : "未送出帳密，請確認現有登入狀態或手動完成驗證。");
    }
    await closed;
  } finally {
    await context.close();
  }
}

main(process.argv[2]).catch(() => {
  console.error("Threads 瀏覽器操作失敗。請檢查網路、系統相依套件、目錄權限及專屬視窗是否已開啟。");
  process.exitCode = 1;
});
