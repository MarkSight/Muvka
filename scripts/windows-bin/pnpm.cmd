@echo off
set "PNPM_CJS=%LOCALAPPDATA%\node\corepack\v1\pnpm\10.6.2\dist\pnpm.cjs"
if exist "%PNPM_CJS%" (
  node "%PNPM_CJS%" %*
) else (
  corepack pnpm %*
)
