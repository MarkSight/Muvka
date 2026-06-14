$ErrorActionPreference = "Stop"

if ($args -contains "--help" -or $args -contains "-h") {
  Write-Host "Usage: .\scripts\install.ps1"
  Write-Host ""
  Write-Host "Install MarkArtLand dependencies, refresh database migrations, and build the workspace."
  exit 0
}

$RootDir = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RootDir

function Write-Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "==> $Message"
}

function Require-Command {
  param([string]$Name, [string]$Hint)
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "$Name is required. $Hint"
  }
}

Require-Command "node" "Install Node.js 20 or newer."
Require-Command "corepack" "Install Node.js with Corepack enabled."

Write-Step "Installing dependencies"
corepack pnpm install

Write-Step "Refreshing database migrations"
corepack pnpm --filter @markartland/db generate

Write-Step "Building workspace"
corepack pnpm build

Write-Step "Install complete"
Write-Host "Start Web:     .\start-web.cmd"
Write-Host "Start Desktop: .\start-desktop.cmd"
