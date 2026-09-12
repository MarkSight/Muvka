#!/usr/bin/env bash
# Failure containment: NO `set -e` here on purpose. The one-click window must
# survive a failed action (install/network/git) so the user can read the error
# and return to the menu; `set -e` would close the window before the pause.
set -uo pipefail

cd "$(dirname "$0")" || exit 1

node ./scripts/markartland.mjs menu
status=$?

echo
read -n 1 -s -r -p "Done - press any key to close this window."
echo
exit $status
