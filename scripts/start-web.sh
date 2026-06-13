#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'USAGE'
Usage: ./scripts/start-web.sh

Start the MarkArtLand Web app at http://localhost:4520.
USAGE
  exit 0
fi

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

require_command node "Install Node.js 20 or newer."
ensure_pnpm
ensure_dependencies

cd "$ROOT_DIR"

print_step "Starting Web app at http://localhost:${DEFAULT_PORT}"
exec pnpm --filter @markartland/web dev
