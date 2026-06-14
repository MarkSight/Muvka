#!/usr/bin/env bash
#
# Double-clickable start-of-work launcher for macOS.
# Finder runs .command files in Terminal; double-click this to sync.
#
cd "$(dirname "$0")"

./scripts/sync.sh

echo
read -n 1 -s -r -p "Done — press any key to close this window."
echo
