@echo off
setlocal
cd /d "%~dp0"
set "MASTRA_TELEMETRY_DISABLED=1"
if not exist "node_modules\.bin\mastra.cmd" (
  call npm ci --no-audit --no-fund
  if errorlevel 1 exit /b 1
)
call npm run dev
