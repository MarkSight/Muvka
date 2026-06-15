@echo off
setlocal EnableExtensions

if "%~1"=="__web" goto web
if "%~1"=="__desktop" goto desktop
if "%~1"=="--web-only" goto main_web_only

cd /d "%~dp0"
set "ROOT=%CD%"
set "TOOLBIN=%ROOT%\scripts\windows-bin"
set "LOG_WEB=%ROOT%\.codex-web.log"
set "ERR_WEB=%ROOT%\.codex-web.err.log"
set "LOG_DESKTOP=%ROOT%\.codex-desktop.log"
set "ERR_DESKTOP=%ROOT%\.codex-desktop.err.log"

call :prepare || goto fail

echo.
echo Starting MarkArtLand Web at http://localhost:4520 ...
call :is_web_ready
if errorlevel 1 (
  start "MarkArtLand Web" /min cmd /k ""%~f0" __web"
  call :wait_for_web || goto fail
) else (
  echo Web server is already responding.
)

echo.
echo Starting MarkArtLand Desktop ...
start "MarkArtLand Desktop" cmd /k ""%~f0" __desktop"

echo.
echo MarkArtLand is running.
echo Web: http://localhost:4520
echo Logs:
echo   %LOG_WEB%
echo   %ERR_WEB%
echo   %LOG_DESKTOP%
echo   %ERR_DESKTOP%
echo.
pause
exit /b 0

:main_web_only
cd /d "%~dp0"
set "ROOT=%CD%"
set "TOOLBIN=%ROOT%\scripts\windows-bin"
set "LOG_WEB=%ROOT%\.codex-web.log"
set "ERR_WEB=%ROOT%\.codex-web.err.log"
call :prepare || goto fail
echo.
echo Starting MarkArtLand Web at http://localhost:4520 ...
call :is_web_ready
if errorlevel 1 (
  start "MarkArtLand Web" /min cmd /k ""%~f0" __web"
  call :wait_for_web || goto fail
) else (
  echo Web server is already responding.
)
echo.
echo MarkArtLand Web is running at http://localhost:4520
echo Logs:
echo   %LOG_WEB%
echo   %ERR_WEB%
echo.
pause
exit /b 0

:prepare
set "PATH=%TOOLBIN%;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 20 or newer, then run this script again.
  exit /b 1
)

call pnpm --version >nul 2>nul
if errorlevel 1 (
  echo pnpm is not available through Corepack.
  echo Try running: corepack enable pnpm
  exit /b 1
)

if not exist "%ROOT%\node_modules\.modules.yaml" (
  echo.
  echo Installing dependencies...
  call pnpm install || exit /b 1
)

if not exist "%ROOT%\packages\shared\dist" goto build
if not exist "%ROOT%\packages\db\dist" goto build
if not exist "%ROOT%\packages\agent\dist" goto build
if not exist "%ROOT%\packages\providers\dist" goto build
if not exist "%ROOT%\packages\skills\dist" goto build
if not exist "%ROOT%\packages\tasks\dist" goto build
if not exist "%ROOT%\apps\desktop\dist" goto build
if not exist "%ROOT%\apps\web\.next" goto build
exit /b 0

:build
echo.
echo Building MarkArtLand...
call pnpm build || exit /b 1
exit /b 0

:is_web_ready
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing 'http://localhost:4520' -TimeoutSec 3; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500) { exit 0 } } catch {}; exit 1"
exit /b %ERRORLEVEL%

:wait_for_web
for /L %%I in (1,1,40) do (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Sleep -Seconds 2" >nul
  call :is_web_ready
  if not errorlevel 1 exit /b 0
)
echo Web server did not become ready in time. Check:
echo   %LOG_WEB%
echo   %ERR_WEB%
exit /b 1

:web
cd /d "%~dp0"
set "ROOT=%CD%"
set "TOOLBIN=%ROOT%\scripts\windows-bin"
set "PATH=%TOOLBIN%;%PATH%"
call pnpm --filter @markartland/web dev 1> "%ROOT%\.codex-web.log" 2> "%ROOT%\.codex-web.err.log"
exit /b %ERRORLEVEL%

:desktop
cd /d "%~dp0"
set "ROOT=%CD%"
set "TOOLBIN=%ROOT%\scripts\windows-bin"
set "PATH=%TOOLBIN%;%PATH%"
call pnpm --filter @markartland/desktop dev 1> "%ROOT%\.codex-desktop.log" 2> "%ROOT%\.codex-desktop.err.log"
exit /b %ERRORLEVEL%

:fail
echo.
echo Startup failed. Check the log files above for details.
echo.
pause
exit /b 1
