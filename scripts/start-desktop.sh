#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'USAGE'
Usage: ./scripts/start-desktop.sh

Start the MarkArtLand Web dev server and open the Electron desktop shell.
USAGE
  exit 0
fi

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_command node "Install Node.js 20 or newer."
require_command curl "Install curl or use ./scripts/start-web.sh and ./scripts/start-desktop.sh manually."
ensure_pnpm
ensure_dependencies

cd "$ROOT_DIR"

web_pid=""
cleanup() {
  if [[ -n "$web_pid" ]]; then
    kill "$web_pid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

print_step "Starting Web dev server at http://localhost:${DEFAULT_PORT}"
pnpm --filter @markartland/web dev &
web_pid="$!"
wait_for_web

print_step "Building Electron main process"
pnpm --filter @markartland/desktop build

print_step "Opening Desktop app"
pnpm --filter @markartland/desktop dev
