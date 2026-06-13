#!/usr/bin/env bash

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEFAULT_PORT="${MARKARTLAND_PORT:-4520}"

print_step() {
  printf '\n==> %s\n' "$1"
}

die() {
  printf 'ERROR: %s\n' "$1" >&2
  exit 1
}

require_command() {
  local command_name="$1"
  local install_hint="$2"
  command -v "$command_name" >/dev/null 2>&1 || die "$command_name is required. $install_hint"
}

ensure_pnpm() {
  if command -v pnpm >/dev/null 2>&1; then
    return
  fi

  if command -v corepack >/dev/null 2>&1; then
    print_step "pnpm not found; enabling Corepack"
    corepack enable
  fi

  require_command pnpm "Install pnpm or run: corepack enable"
}

ensure_dependencies() {
  [[ -d "$ROOT_DIR/node_modules" ]] ||
    die "Dependencies are missing. Run ./install.command or ./scripts/install.sh first."
}

wait_for_web() {
  local url="http://127.0.0.1:${DEFAULT_PORT}/api/auth/me"
  local attempts=75

  for ((i = 1; i <= attempts; i++)); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.4
  done

  die "Web server did not become ready at http://127.0.0.1:${DEFAULT_PORT}"
}
