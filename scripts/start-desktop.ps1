$ErrorActionPreference = "Stop"

if ($args -contains "--help" -or $args -contains "-h") {
  Write-Host "Usage: .\scripts\start-desktop.ps1"
  Write-Host ""
  Write-Host "Start the MarkArtLand Web dev server and open the Electron desktop shell."
  exit 0
}

$RootDir = Resolve-Path (Join-Path $PSScriptRoot "..")
$Port = if ($env:MARKARTLAND_PORT) { $env:MARKARTLAND_PORT } else { "4520" }
$ReadyUrl = "http://127.0.0.1:$Port/api/auth/me"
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

function Write-Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "==> $Message"
}

function Wait-ForWeb {
  for ($i = 1; $i -le 75; $i++) {
    try {
      Invoke-WebRequest -Uri $ReadyUrl -UseBasicParsing -TimeoutSec 2 | Out-Null
      return
    } catch {
      Start-Sleep -Milliseconds 400
    }
  }

  throw "Web server did not become ready at http://127.0.0.1:$Port"
}

$webProcess = $null
try {
  Write-Step "Starting Web dev server at http://localhost:$Port"
  $webProcess = Start-Process -FilePath "corepack" `
    -ArgumentList "pnpm --filter @markartland/web dev" `
    -WorkingDirectory $RootDir `
    -PassThru `
    -WindowStyle Hidden

  Wait-ForWeb

  Write-Step "Building Electron main process"
  corepack pnpm --filter @markartland/desktop build

  Write-Step "Opening Desktop app"
  corepack pnpm --filter @markartland/desktop dev
} finally {
  if ($webProcess -and -not $webProcess.HasExited) {
    Stop-Process -Id $webProcess.Id -Force
  }
}
