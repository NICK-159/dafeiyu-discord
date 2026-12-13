param([int]$OwnerPid = 0)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Set-Location -LiteralPath $PSScriptRoot
$env:MASTRA_TELEMETRY_DISABLED = '1'
$port = 4111
if ($env:DAFEIYU_STUDIO_PORT) {
    $port = [int]$env:DAFEIYU_STUDIO_PORT
    if ($port -lt 1 -or $port -gt 65535) { throw 'Studio 連接埠無效。' }
}
$url = "http://127.0.0.1:$port"

function Test-StudioReady {
    try {
        $agents = Invoke-RestMethod -Uri "$url/api/agents" -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 0
        return $null -ne $agents.dafeiyu
    } catch { return $false }
}

function Show-StudioLinks {
    Write-Host "[Studio] 大肥魚管理介面已就緒 $url/"
    Write-Host "[Studio] 執行追蹤 $url/traces"
}

# 每次啟動使用自己的 Windows Job，只有本次啟動的子程序會跟著退出。
# 此檔案由獨立 powershell.exe 執行，不在呼叫端的 PowerShell 工作階段載入。
function Initialize-StudioJob {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class StudioJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr data, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    public static void Start() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION，LimitFlags 位於兩個 LARGE_INTEGER 之後。
        int size = IntPtr.Size == 8 ? 144 : 112;
        IntPtr data = Marshal.AllocHGlobal(size);
        try {
            Marshal.Copy(new byte[size], 0, data, size);
            Marshal.WriteInt32(data, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, data, size) ||
                !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        } finally { Marshal.FreeHGlobal(data); }
        // 保留不可繼承的 job handle 到此啟動器退出。
    }
}
"@
    [StudioJob]::Start()
}

function Clear-PreviousBootLock {
    $file = Join-Path $PSScriptRoot '.mastra\dev.lock'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return }
    $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
    $lock = Get-Item -LiteralPath $file
    if ($boot -and $lock.LastWriteTime -lt $boot -and -not $lock.LinkType) {
        # 只移除上次開機的鎖。PID 可能已被完全無關的應用程式重用。
        if ((Get-Item -LiteralPath $file).LastWriteTime -lt $boot) {
            Remove-Item -LiteralPath $file
            Write-Host '[Studio] 已清除上次開機遺留的鎖檔。'
        }
    }
}

if ($OwnerPid) { $owner = Get-Process -Id $OwnerPid }
$busy = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
    Where-Object { $_.Port -eq $port -and $_.Address.ToString() -in '127.0.0.1','0.0.0.0','::' }
if ($busy) {
    if (Test-StudioReady) {
        Write-Host '[Studio] 已有大肥魚 Studio，沿用現有服務，不會隨本次 Bot 關閉。'
        Show-StudioLinks
        exit 0
    }
    Write-Warning "連接埠 $port 已被占用，未確認為大肥魚 Studio。保留原服務。"
    exit 1
}
Write-Host "[Studio] 正在啟動，預計網址 $url/"
Initialize-StudioJob
Clear-PreviousBootLock
if (-not (Test-Path -LiteralPath 'node_modules\mastra\dist\index.js')) {
    if ($OwnerPid) { throw '缺少 Studio 套件，請先在專案目錄執行 npm --prefix studio ci。' }
    & npm.cmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { exit 1 }
}
& node.exe zh-tw.mjs
if ($LASTEXITCODE -ne 0) { exit 1 }
$info = [Diagnostics.ProcessStartInfo]::new()
$info.FileName = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$info.WorkingDirectory = $PSScriptRoot
$info.Arguments = 'node_modules\mastra\dist\index.js dev'
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$process = [Diagnostics.Process]::Start($info)
$ready = $false
while (-not $process.WaitForExit(750)) {
    if ($OwnerPid -and $owner.HasExited) { exit 0 }
    if (-not $ready -and (Test-StudioReady)) {
        Show-StudioLinks
        $ready = $true
    }
}
if (-not $ready) { Write-Warning 'Studio 在就緒前結束，請查看上方錯誤。'; exit 1 }
exit $process.ExitCode
