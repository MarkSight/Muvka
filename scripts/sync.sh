#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'USAGE'
Usage: ./sync.sh [topic]

Start-of-work sync. Fast-forwards main from origin, reinstalls dependencies
only when the lockfile changed, then cuts a fresh short-lived work branch.

  topic   optional slug used in the branch name (work/<topic>-<timestamp>)

Aborts if you have uncommitted changes — commit them or run ./ship.sh first.
USAGE
  exit 0
fi

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_command git "Install Git."
cd "$ROOT_DIR"

# excluded by git status, so they never trip this check.
if [[ -n "$(git status --porcelain)" ]]; then
  die "You have uncommitted changes. Commit them or run ./ship.sh first, then re-run sync."
fi

print_step "Fetching origin"
git fetch --prune origin

print_step "Fast-forwarding main"
git switch main
PRE_HEAD="$(git rev-parse HEAD)"
git pull --ff-only origin main ||
  die "main could not fast-forward (history diverged). Resolve manually, then re-run sync."
POST_HEAD="$(git rev-parse HEAD)"

# Reinstall when dependencies changed; rebuild workspace packages when their
# source changed (their compiled dist/ is consumed as an external package, so a
# stale dist breaks the web build). Both checks compare the pre/post pull state.
NEED_INSTALL=0
NEED_BUILD=0
git diff --quiet "$PRE_HEAD" "$POST_HEAD" -- pnpm-lock.yaml || NEED_INSTALL=1
git diff --quiet "$PRE_HEAD" "$POST_HEAD" -- packages || NEED_BUILD=1
[[ "$NEED_INSTALL" -eq 1 ]] && NEED_BUILD=1

if [[ "$NEED_INSTALL" -eq 1 || "$NEED_BUILD" -eq 1 ]]; then
  ensure_pnpm
fi
if [[ "$NEED_INSTALL" -eq 1 ]]; then
  print_step "Lockfile changed — installing dependencies"
  pnpm install
fi
if [[ "$NEED_BUILD" -eq 1 ]]; then
  print_step "Workspace packages changed — rebuilding packages"
  pnpm --filter "./packages/*" build
else
  print_step "No dependency or package changes — skipping install/build"
fi

HOST="$(hostname -s 2>/dev/null || hostname)"
HOST="$(printf '%s' "$HOST" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed 's/-\{2,\}/-/g; s/^-//; s/-$//')"
STAMP="$(date +%Y%m%d-%H%M%S)"
TOPIC="${1:-}"
if [[ -n "$TOPIC" ]]; then
  TOPIC_SLUG="$(printf '%s' "$TOPIC" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-' | sed 's/-\{2,\}/-/g; s/^-//; s/-$//')"
  BRANCH="work/${HOST}-${TOPIC_SLUG}-${STAMP}"
else
  BRANCH="work/${HOST}-${STAMP}"
fi

print_step "Creating work branch: $BRANCH"
git switch -c "$BRANCH"

print_step "Ready"
printf 'On branch %s (based on latest main).\n' "$BRANCH"
printf 'When you are done, run ./ship.sh "your message" to validate and open a PR.\n'
