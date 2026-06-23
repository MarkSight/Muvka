@echo off
setlocal
cd /d "%~dp0"
node ".\scripts\repository-stats.mjs"
set "exitCode=%errorlevel%"
echo.
pause
exit /b %exitCode%
