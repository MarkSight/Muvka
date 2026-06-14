@echo off
setlocal
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"

%PS% -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\sync.ps1" %*

rem When double-clicked (no arguments) keep the window open so output is visible.
if "%~1"=="" (
  echo.
  pause
)
