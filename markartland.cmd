@echo off
setlocal
cd /d "%~dp0"
node ".\scripts\markartland.mjs" menu
echo.
pause
