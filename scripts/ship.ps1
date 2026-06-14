$ErrorActionPreference = "Stop"

$NoVerify = $false
$Message = ""
$i = 0
while ($i -lt $args.Count) {
  switch ($args[$i]) {
    { $_ -in "--help","-h" } {
      Write-Host "Usage: .\ship.cmd [-m ""message""] [--no-verify]"
      Write-Host ""
      Write-Host "Commits local changes, runs local validation (typecheck, test, build),"
      Write-Host "pushes the work branch, and opens a PR into main. GitHub Actions then"
      Write-Host "validates on Ubuntu + Windows and squash-merges on green, deleting the branch."
      exit 0
    }
    "--no-verify" { $NoVerify = $true; $i++ }
    { $_ -in "-m","--message" } { $Message = $args[$i+1]; $i += 2 }
    default { $Message = $args[$i]; $i++ }
  }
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
Require-Command "gh" "Install the GitHub CLI: https://cli.github.com/"
Require-Command "corepack" "Install Node.js with Corepack enabled."

gh auth status *> $null
if ($LASTEXITCODE -ne 0) { throw "GitHub CLI is not authenticated. Run: gh auth login" }

$Host_ = $env:COMPUTERNAME.ToLower() -replace '[^a-z0-9]+','-' -replace '(^-|-$)',''
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"

$Branch = (git branch --show-current).Trim()
if (-not $Branch) { throw "Detached HEAD. Checkout a branch (or run .\sync.cmd) first." }
if ($Branch -eq "main") {
  $Branch = "work/$Host_-$Stamp"
  Write-Step "On main — moving changes to $Branch"
  Invoke-Checked git switch -c $Branch
}

Invoke-Checked git add -A
git diff --cached --quiet
if ($LASTEXITCODE -eq 0) {
  $ahead = git rev-list "origin/main..HEAD" 2>$null
  if (-not $ahead) { throw "Nothing to ship — no staged changes and no commits ahead of origin/main." }
  Write-Step "No new changes to commit — shipping existing commits"
} else {
  $CommitMsg = if ($Message) { $Message } else { "Work from $env:COMPUTERNAME $Stamp" }
  Write-Step "Committing"
  Invoke-Checked git commit -m $CommitMsg
}

if (-not $NoVerify) {
  git diff --quiet "origin/main" HEAD -- pnpm-lock.yaml
  if (($LASTEXITCODE -ne 0) -or (-not (Test-Path node_modules))) {
    Write-Step "Installing dependencies (--frozen-lockfile)"
    Invoke-Checked corepack pnpm install --frozen-lockfile
  }
  Write-Step "Validating locally (typecheck, test, build)"
  Invoke-Checked corepack pnpm typecheck
  Invoke-Checked corepack pnpm test
  Invoke-Checked corepack pnpm build
} else {
  Write-Step "Skipping local validation (--no-verify)"
}

Write-Step "Pushing $Branch"
Invoke-Checked git push -u origin "HEAD:$Branch"

Write-Step "Opening pull request"
$PrUrl = gh pr view $Branch --json url -q .url 2>$null
if ($PrUrl) {
  Write-Host "PR already open: $PrUrl"
} else {
  $PrUrl = gh pr create --base main --head $Branch --fill
  Write-Host "Opened: $PrUrl"
}

Write-Step "Shipped"
Write-Host "GitHub Actions is validating on Ubuntu + Windows."
Write-Host "On green it will squash-merge into main and delete $Branch automatically."
Write-Host "Next session, just run .\sync.cmd to pick up the merged main."
