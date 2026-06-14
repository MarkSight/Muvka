$ErrorActionPreference = "Stop"

if ($args -contains "--help" -or $args -contains "-h") {
  Write-Host "Usage: .\sync.cmd [topic]"
  Write-Host ""
  Write-Host "Start-of-work sync. Fast-forwards main from origin, reinstalls"
  Write-Host "dependencies only when the lockfile changed, then cuts a fresh"
  exit 0
}

$RootDir = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RootDir

function Write-Step { param([string]$Message) Write-Host ""; Write-Host "==> $Message" }
function Require-Command {
  param([string]$Name, [string]$Hint)
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) { throw "$Name is required. $Hint" }
}
function Invoke-Checked { & $args[0] @($args[1..($args.Count-1)]); if ($LASTEXITCODE -ne 0) { throw "Command failed: $($args -join ' ')" } }

Require-Command "git" "Install Git."

if ((git status --porcelain).Length -gt 0) {
  throw "You have uncommitted changes. Commit them or run .\ship.cmd first, then re-run sync."
}

Write-Step "Fetching origin"
Invoke-Checked git fetch --prune origin

Write-Step "Fast-forwarding main"
Invoke-Checked git switch main
$PreHead = (git rev-parse HEAD).Trim()
git pull --ff-only origin main
if ($LASTEXITCODE -ne 0) { throw "main could not fast-forward (history diverged). Resolve manually, then re-run sync." }
$PostHead = (git rev-parse HEAD).Trim()

# Reinstall when dependencies changed; rebuild workspace packages when their
# source changed (their compiled dist/ is consumed as an external package, so a
# stale dist breaks the web build).
$NeedInstall = $false
$NeedBuild = $false
git diff --quiet $PreHead $PostHead -- pnpm-lock.yaml
if ($LASTEXITCODE -ne 0) { $NeedInstall = $true }
git diff --quiet $PreHead $PostHead -- packages
if ($LASTEXITCODE -ne 0) { $NeedBuild = $true }
if ($NeedInstall) { $NeedBuild = $true }

if ($NeedInstall -or $NeedBuild) {
  Require-Command "corepack" "Install Node.js with Corepack enabled."
}
if ($NeedInstall) {
  Write-Step "Lockfile changed — installing dependencies"
  Invoke-Checked corepack pnpm install
}
if ($NeedBuild) {
  Write-Step "Workspace packages changed — rebuilding packages"
  Invoke-Checked corepack pnpm --filter "./packages/*" build
} else {
  Write-Step "No dependency or package changes — skipping install/build"
}

$Host_ = $env:COMPUTERNAME.ToLower() -replace '[^a-z0-9]+','-' -replace '(^-|-$)',''
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$Topic = if ($args.Count -ge 1) { $args[0] } else { "" }
if ($Topic) {
  $TopicSlug = $Topic.ToLower() -replace '[^a-z0-9]+','-' -replace '(^-|-$)',''
  $Branch = "work/$Host_-$TopicSlug-$Stamp"
} else {
  $Branch = "work/$Host_-$Stamp"
}

Write-Step "Creating work branch: $Branch"
Invoke-Checked git switch -c $Branch

Write-Step "Ready"
Write-Host "On branch $Branch (based on latest main)."
Write-Host "When you are done, run .\ship.cmd ""your message"" to validate and open a PR."
