#!/usr/bin/env bash
#
# MarkArtLand — end-of-work ship.
# Commits local changes, runs local validation, pushes the work branch, and
# opens a PR. GitHub Actions validates on Ubuntu + Windows and squash-merges
# on green, deleting the branch. Run this when you finish a chunk of work.
#
#   ./ship.sh [-m "message"] [--no-verify]
#
set -euo pipefail
cd "$(dirname "$0")"
exec ./scripts/ship.sh "$@"
