import { spawn } from "node:child_process";
import { readerSource, readerVersion } from "./threads-version.js";
import { retireLegacyReader } from "./threads-legacy.js";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ReaderConfig } from "./tools/threads-reader.js";

type State = "ready" | "absent" | "conflict" | "legacy" | "busy" | "closing";
const local = "http://127.0.0.1:8787";

// 不開啟瀏覽器，也不會將金鑰轉送到重新導向網址。
export async function probe(config: ReaderConfig, version: string): Promise<State> {
  try {
    const url = config.url + "/threads/health";
    const check = await fetch(url, { headers: { Connection: "close" }, redirect: "error", signal: AbortSignal.timeout(1500) });
    if (check.status !== 401 || ((await check.json()) as { error?: string }).error !== "unauthorized")
      return "conflict";
    const response = await fetch(url, {
      headers: { Connection: "close", Authorization: "Bearer " + config.key, "X-Threads-Expected-Version": version },
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    const body = (await response.json()) as { service?: string; version?: string; updating?: string };
    if (!response.ok || body.service !== "threads-reader") return "conflict";
    if (body.version === undefined) return "legacy";
    if (body.version === version) return "ready";
    return body.updating === "closing" || body.updating === "busy" ? body.updating : "conflict";
  } catch (err) {
    return (err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? "absent" : "conflict";
  }
}

function launch(root: string, key: string) {
  const source = join(root, "src", "threads-server.ts");
  const compiled = join(root, "dist", "threads-server.js");
  const args =
    readerSource(root)
      ? ["--import", "tsx", source]
      : [compiled];
  const env: NodeJS.ProcessEnv = { THREADS_READER_KEY: key };
  for (const [name, value] of Object.entries(process.env)) {
    if (
      /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|TEMP|TMP|LANG|PLAYWRIGHT_BROWSERS_PATH|LD_LIBRARY_PATH)$/i.test(
        name,
      )
    )
      env[name] = value;
  }
  const child = spawn(process.execPath, args, {
    cwd: root,
    env,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  child.on("error", () => {}); // 以服務實際就緒為準，不記錄啟動參數。
  child.unref();
}

let pending: Promise<State> | undefined;
export async function ensureLocalReader(root: string, config?: ReaderConfig, start = launch, check = probe,
  retire = retireLegacyReader) {
  if (config?.url !== local) return "external";
  if (!pending) {
    pending = (async (): Promise<State> => {
      const version = readerVersion(root);
      const probedAt = Date.now();
      let state = await check(config, version);
      if (state === "ready") {
        console.log("[threads] Reader 版本相同，沿用現有服務");
        return state;
      }
      if (state === "conflict") return state;
      const upgrading = state !== "absent";
      console.log(upgrading ? "[threads] Reader 版本不同，正在更新" : "[threads] 正在啟動 Reader");
      if (state === "legacy") {
        // 另一啟動器可能先完成升級，失敗時重新探測，但不再嘗試停止程序。
        if (await retire(root, probedAt)) await delay(150);
        state = await check(config, version);
        if (state === "legacy") return state;
      }
      let started = false, closing = false;
      let deadline = Date.now() + 30000;
      while (state !== "ready" && state !== "conflict" && state !== "legacy") {
        if (state === "absent" && !started) {
          start(root, config.key);
          started = true;
          deadline = Date.now() + 6000;
        }
        if (state === "closing" && !closing) {
          closing = true;
          deadline = Date.now() + 6000;
        }
        if (Date.now() >= deadline) break;
        await delay(state === "busy" ? 500 : 150);
        state = await check(config, version);
      }
      if (state === "ready") console.log(upgrading ? "[threads] Reader 已更新並就緒" : "[threads] Reader 已就緒");
      return state;
    })().catch(() => "conflict" as const).finally(() => {
      pending = undefined;
    });
  }
  const status = await pending;
  if (status === "legacy")
    console.warn("[threads] 舊版 Reader 未能自動更新，請手動關閉舊服務後再啟動 Bot。");
  else if (status !== "ready")
    console.warn("Threads Reader 無法就緒，請檢查 8787 埠、金鑰及專案依賴。其他功能照常啟動。");
  return status;
}
