#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

assert_executable() {
  local path="$1"
  [[ -f "$path" ]] || fail "missing file: $path"
  [[ -x "$path" ]] || fail "file is not executable: $path"
}

assert_contains() {
  local path="$1"
  local text="$2"
  grep -Fq "$text" "$path" || fail "$path does not contain: $text"
}

for script in install start-web start-desktop; do
  assert_executable "$ROOT_DIR/scripts/${script}.sh"
  "$ROOT_DIR/scripts/${script}.sh" --help | grep -Fq "Usage:" ||
    fail "scripts/${script}.sh --help does not print usage"
done

for command in install start start-web start-desktop; do
  assert_executable "$ROOT_DIR/${command}.command"
  assert_contains "$ROOT_DIR/${command}.command" "scripts/"
done

assert_contains "$ROOT_DIR/scripts/install.sh" "pnpm install"
assert_contains "$ROOT_DIR/scripts/install.sh" "pnpm --filter @markartland/db generate"
assert_contains "$ROOT_DIR/scripts/install.sh" "pnpm build"
assert_contains "$ROOT_DIR/scripts/start-web.sh" "pnpm --filter @markartland/web dev"
assert_contains "$ROOT_DIR/scripts/start-desktop.sh" "pnpm --filter @markartland/desktop dev"

printf 'one-click script contract ok\n'
