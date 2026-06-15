@echo off
if "%~1"=="-rf" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath '%~2'"
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath '%~1'"
)
exit /b 0
