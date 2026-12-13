import { spawn } from "node:child_process";
import { join } from "node:path";

export function studioEnvironment(source: NodeJS.ProcessEnv) {
  // Studio 自行讀取專案設定。不傳遞 Discord 憑證、LLM 金鑰或 Tunnel 設定給啟動器。
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (/^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|LANG|COMSPEC|PROGRAMFILES(?:\(X86\))?|PSMODULEPATH|DAFEIYU_STUDIO_PORT)$/i.test(name)) {
      env[name] = value;
    }
  }
  return env;
}

// 只跟隨已登入的 Windows Bot。Studio 啟動失敗不影響對話，關閉時由獨立啟動器收尾。
export function startStudio(root: string) {
  if (process.platform !== "win32" || /^(false|off|no|0)$/i.test(process.env.MASTRA_STUDIO_AUTOSTART?.trim() ?? "")) return;
  const warn = () => console.warn("[Studio] 管理介面啟動失敗或異常結束，大肥魚仍會繼續運作。");
  try {
    const child = spawn("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "studio", "start-studio.ps1"),
      "-OwnerPid", String(process.pid),
    ], {
      cwd: root, windowsHide: true, stdio: ["ignore", "inherit", "inherit"], env: { ...studioEnvironment(process.env), DAFEIYU_STUDIO_FROM_BOT: "1" },
    });
    child.on("error", warn);
    child.on("exit", code => { if (code) warn(); });
    child.unref();
  } catch {
    warn();
  }
}
