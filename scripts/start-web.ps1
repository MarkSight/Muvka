$ErrorActionPreference = "Stop"

if ($args -contains "--help" -or $args -contains "-h") {
  Write-Host "Usage: .\scripts\start-web.ps1"
  Write-Host ""
  Write-Host "Start the MarkArtLand Web app at http://localhost:4520."
  exit 0
}

$RootDir = Resolve-Path (Join-Path $PSScriptRoot "..")
$Port = if ($env:MARKARTLAND_PORT) { $env:MARKARTLAND_PORT } else { "4520" }
Set-Location $RootDir

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "node is required. Install Node.js 20 or newer."
}
if (-not (Get-Command corepack -ErrorAction SilentlyContinue)) {
  throw "corepack is required. Install Node.js with Corepack enabled."
}
if (-not (Test-Path (Join-Path $RootDir "node_modules"))) {
  throw "Dependencies are missing. Run .\install.cmd first."
}

Write-Host ""
Write-Host "==> Starting Web app at http://localhost:$Port"
corepack pnpm --filter @markartland/web dev
