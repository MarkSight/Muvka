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

assert_file() {
  local path="$1"
  [[ -f "$path" ]] || fail "missing file: $path"
}

assert_absent() {
  local path="$1"
  [[ ! -e "$path" ]] || fail "legacy entry should be removed: $path"
}

assert_contains() {
  local path="$1"
  local text="$2"
  grep -Fq "$text" "$path" || fail "$path does not contain: $text"
}

assert_executable "$ROOT_DIR/markartland.command"
assert_file "$ROOT_DIR/markartland.cmd"
assert_executable "$ROOT_DIR/scripts/markartland.mjs"

"$ROOT_DIR/scripts/markartland.mjs" --help | grep -Fq "Usage:" ||
  fail "scripts/markartland.mjs --help does not print usage"
"$ROOT_DIR/scripts/markartland.mjs" --menu-text | grep -Fq "提交当前工作到 main" ||
  fail "menu does not expose PR merge workflow"
"$ROOT_DIR/scripts/markartland.mjs" --menu-text | grep -Fq "启动本地应用（默认浏览器）" ||
  fail "menu does not expose system-browser launch"
"$ROOT_DIR/scripts/markartland.mjs" --menu-text | grep -Fq "创建工作分支" &&
  fail "work branch creation should be internal, not a menu item"
"$ROOT_DIR/scripts/markartland.mjs" --menu-text | grep -Fq "冲突后继续" &&
  fail "conflict resume should be internal, not a menu item"

assert_contains "$ROOT_DIR/markartland.command" "scripts/markartland.mjs"
assert_contains "$ROOT_DIR/markartland.cmd" "scripts\\markartland.mjs"
assert_contains "$ROOT_DIR/scripts/markartland.mjs" "main has local changes and is behind origin/main"
assert_contains "$ROOT_DIR/scripts/markartland.mjs" "git rebase --continue"
assert_contains "$ROOT_DIR/scripts/markartland.mjs" "rebase in progress"
assert_contains "$ROOT_DIR/.gitattributes" "/CHANGELOG.md merge=markartland-document"
assert_contains "$ROOT_DIR/.gitattributes" "/docs/**/*.md merge=markartland-document"
assert_contains "$ROOT_DIR/scripts/markartland.mjs" "documentMergeGitConfig"

for entry in \
  install.sh install.command install.cmd \
  run.sh start.command start-web.command start-web.cmd \
  start-desktop.command start-desktop.cmd \
  sync.sh sync.command sync.cmd \
  ship.sh ship.command ship.cmd \
  run.bat run-web.bat
do
  assert_absent "$ROOT_DIR/$entry"
done

for script in \
  scripts/install.sh scripts/install.ps1 scripts/lib.sh \
  scripts/start-web.sh scripts/start-web.ps1 \
  scripts/start-desktop.sh scripts/start-desktop.ps1 \
  scripts/sync.sh scripts/sync.ps1 \
  scripts/ship.sh scripts/ship.ps1
do
  assert_absent "$ROOT_DIR/$script"
done

assert_absent "$ROOT_DIR/scripts/windows-bin"

printf 'markartland launcher contract ok\n'
