#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
node ./scripts/markartland.mjs menu

echo
read -n 1 -s -r -p "Done - press any key to close this window."
echo
