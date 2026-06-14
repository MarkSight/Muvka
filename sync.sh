#!/usr/bin/env bash
#
# MarkArtLand — start-of-work sync.
# Fast-forwards main from origin, reinstalls deps if the lockfile changed,
# and cuts a fresh short-lived work branch. Run this whenever you sit down
# to work on any machine.
#
#   ./sync.sh [topic]
#
set -euo pipefail
cd "$(dirname "$0")"
exec ./scripts/sync.sh "$@"
