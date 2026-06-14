#!/usr/bin/env bash
set -euo pipefail

NO_VERIFY=0
MESSAGE=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h)
      cat <<'USAGE'
Usage: ./ship.sh [-m "message"] [--no-verify]

End-of-work ship. Commits local changes, runs local validation (typecheck,
test, build — this is your macOS coverage when on a Mac), pushes the work
branch, and opens a PR into main. GitHub Actions then validates on
Ubuntu + Windows and squash-merges the PR on green, deleting the branch.

  -m "message"   commit message (default: "Work from <host> <timestamp>")
  --no-verify    skip local validation (not recommended on macOS)
USAGE
      exit 0
      ;;
    --no-verify) NO_VERIFY=1; shift ;;
    -m|--message) MESSAGE="${2:-}"; shift 2 ;;
    *) MESSAGE="$1"; shift ;;
  esac
done

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_command git "Install Git."
require_command gh "Install the GitHub CLI: https://cli.github.com/"
cd "$ROOT_DIR"

gh auth status >/dev/null 2>&1 || die "GitHub CLI is not authenticated. Run: gh auth login"

HOST="$(hostname -s 2>/dev/null || hostname)"
STAMP="$(date +%Y%m%d-%H%M%S)"

# Ensure we are on a short-lived work branch, never committing onto main.
BRANCH="$(git branch --show-current)"
[[ -n "$BRANCH" ]] || die "Detached HEAD. Checkout a branch (or run ./sync.sh) first."
if [[ "$BRANCH" == "main" ]]; then
  HOST_SLUG="$(printf '%s' "$HOST" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed 's/-\{2,\}/-/g; s/^-//; s/-$//')"
  BRANCH="work/${HOST_SLUG}-${STAMP}"
  print_step "On main — moving changes to $BRANCH"
  git switch -c "$BRANCH"
fi

# Stage and commit anything pending.
git add -A
if git diff --cached --quiet; then
  if git rev-parse --verify --quiet "origin/main" >/dev/null &&
     [[ -z "$(git rev-list "origin/main..HEAD" 2>/dev/null)" ]]; then
    die "Nothing to ship — no staged changes and no commits ahead of origin/main."
  fi
  print_step "No new changes to commit — shipping existing commits"
else
  COMMIT_MSG="${MESSAGE:-Work from ${HOST} ${STAMP}}"
  print_step "Committing"
  git commit -m "$COMMIT_MSG"
fi

# Local validation — frozen install if the lockfile moved, then full gate.
if [[ "$NO_VERIFY" -eq 0 ]]; then
  ensure_pnpm
  if [[ ! -d node_modules ]] || ! git diff --quiet "origin/main" HEAD -- pnpm-lock.yaml; then
    print_step "Installing dependencies (--frozen-lockfile)"
    pnpm install --frozen-lockfile
  fi
  OS_NAME="$(uname -s 2>/dev/null || echo unknown)"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    print_step "Validating locally (macOS coverage: typecheck, test, build)"
  else
    print_step "Validating locally (typecheck, test, build)"
  fi
  pnpm typecheck
  pnpm test
  pnpm build
else
  print_step "Skipping local validation (--no-verify)"
fi

print_step "Pushing $BRANCH"
git push -u origin "HEAD:$BRANCH"

print_step "Opening pull request"
if PR_URL="$(gh pr view "$BRANCH" --json url -q .url 2>/dev/null)" && [[ -n "$PR_URL" ]]; then
  printf 'PR already open: %s\n' "$PR_URL"
else
  PR_URL="$(gh pr create --base main --head "$BRANCH" --fill)"
  printf 'Opened: %s\n' "$PR_URL"
fi

print_step "Shipped"
printf 'GitHub Actions is validating on Ubuntu + Windows.\n'
printf 'On green it will squash-merge into main and delete %s automatically.\n' "$BRANCH"
printf 'Next session, just run ./sync.sh to pick up the merged main.\n'
