@echo off
setlocal
cd /d "%~dp0"
rem UTF-8 console so the Chinese menu renders correctly
chcp 65001 >nul
rem Failure containment: `pause` always runs, so even a crash keeps the window
rem open and the in-script menu loop returns the user to the main menu.
node ".\scripts\markartland.mjs" menu
echo.
pause
