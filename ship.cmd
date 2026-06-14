@echo off
setlocal
set "PS=powershell"
where pwsh >nul 2>nul && set "PS=pwsh"

if "%~1"=="" (
  rem Double-clicked: pop up a box for the commit message, then keep the window open.
  %PS% -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName Microsoft.VisualBasic; $m=[Microsoft.VisualBasic.Interaction]::InputBox('Describe what you changed (leave blank for an automatic message):','MarkArtLand - Ship',''); if([string]::IsNullOrWhiteSpace($m)){ & '%~dp0scripts\ship.ps1' } else { & '%~dp0scripts\ship.ps1' -m $m }"
  echo.
  pause
) else (
  rem Called from a terminal with arguments: pass them straight through.
  %PS% -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\ship.ps1" %*
)
