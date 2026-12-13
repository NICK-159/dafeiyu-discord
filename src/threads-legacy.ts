import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";

// 僅供 Windows 舊版遷移。新版 Reader 會自行退場，永遠不使用 HTTP 回傳的 PID。
const migrate = String.raw`
$ErrorActionPreference = 'Stop'
$owner = (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8787 -State Listen).OwningProcess
$process = Get-Process -Id $owner
$null = $process.Handle
if ($process.ProcessName -ne 'node' -or
    ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() -ge [long]$env:READER_PROBED_AT) { exit 1 }
$cmd = (Get-CimInstance Win32_Process -Filter "ProcessId=$owner").CommandLine
$node = '^"?' + [regex]::Escape($process.Path) + '"? '
$src = '--import tsx "?' + [regex]::Escape((Join-Path $PWD 'src\threads-server.ts')) + '"?$'
$dist = '"?' + [regex]::Escape((Join-Path $PWD 'dist\threads-server.js')) + '"?$'
if ($cmd -notmatch ($node + $src) -and $cmd -notmatch ($node + $dist)) { exit 1 }
if ((Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8787 -State Listen).OwningProcess -ne $owner) { exit 1 }
Stop-Process -InputObject $process -ErrorAction Stop
`;

export async function retireLegacyReader(root: string, probedAt: number) {
  const system = process.env.SystemRoot;
  if (process.platform !== "win32" || !system) return false;
  try {
    await promisify(execFile)(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", migrate], {
        cwd: root, windowsHide: true, timeout: 10000,
        env: { SystemRoot: system, PATH: process.env.PATH, TEMP: process.env.TEMP,
          USERPROFILE: process.env.USERPROFILE, READER_PROBED_AT: String(probedAt) },
      });
    return true;
  } catch { return false; }
}
