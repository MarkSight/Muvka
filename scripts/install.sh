#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'USAGE'
Usage: ./scripts/install.sh

Install MarkArtLand dependencies, refresh database migrations, and build the workspace.
USAGE
  exit 0
fi

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_command node "Install Node.js 20 or newer."
ensure_pnpm

cd "$ROOT_DIR"

print_step "Installing dependencies"
pnpm install

print_step "Refreshing database migrations"
pnpm --filter @markartland/db generate

print_step "Building workspace"
pnpm build

print_step "Install complete"
printf 'Start Web:     ./start-web.command\n'
printf 'Start Desktop: ./start-desktop.command\n'
