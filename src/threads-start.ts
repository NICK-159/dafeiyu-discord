import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ReaderConfig } from "./tools/threads-reader.js";

type State = "ready" | "absent" | "conflict";
const local = "http://127.0.0.1:8787";

// 不開啟瀏覽器，也不會將金鑰轉送到重新導向網址。
async function probe(config: ReaderConfig): Promise<State> {
  try {
    const url = config.url + "/threads/health";
    const check = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(1500) });
    if (check.status !== 401 || ((await check.json()) as { error?: string }).error !== "unauthorized")
      return "conflict";
    const response = await fetch(url, {
      headers: { Authorization: "Bearer " + config.key },
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    const body = (await response.json()) as { service?: string; error?: string };
    // 舊版 Reader 已先驗證金鑰，遇到未知路徑會回傳 invalid_lookup。
    if (response.status === 400 && body.error === "invalid_lookup") return "ready";
    return response.ok && body.service === "threads-reader" ? "ready" : "conflict";
  } catch (err) {
    return (err as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ? "absent" : "conflict";
  }
}

function launch(root: string, key: string) {
  const source = join(root, "src", "threads-server.ts");
  const compiled = join(root, "dist", "threads-server.js");
  const args =
    existsSync(source) && existsSync(join(root, "node_modules", "tsx"))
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
export async function ensureLocalReader(root: string, config?: ReaderConfig, start = launch, check = probe) {
  if (config?.url !== local) return "external";
  if (!pending) {
    pending = (async () => {
      const state = await check(config);
      if (state !== "absent") return state;
      start(root, config.key);
      for (let n = 0; n < 40; n++) {
        await delay(150);
        const next = await check(config);
        if (next !== "absent") return next;
      }
      return "absent" as const;
    })().finally(() => {
      pending = undefined;
    });
  }
  const status = await pending;
  if (status !== "ready")
    console.warn("Threads Reader 無法就緒，請檢查 8787 埠、金鑰及專案依賴。其他功能照常啟動。");
  return status;
}
