#!/usr/bin/env bash
#
# Double-clickable end-of-work launcher for macOS.
# Pops up a box for the commit message (blank = automatic), then ships.
#
cd "$(dirname "$0")"

MSG="$(osascript \
  -e 'try' \
  -e 'set r to display dialog "Describe what you changed (leave blank for an automatic message):" default answer "" with title "MarkArtLand - Ship" buttons {"Cancel", "Ship"} default button "Ship"' \
  -e 'return text returned of r' \
  -e 'on error' \
  -e 'return "__CANCEL__"' \
  -e 'end try' 2>/dev/null || echo "__CANCEL__")"

if [ "$MSG" = "__CANCEL__" ]; then
  echo "Cancelled — nothing was shipped."
elif [ -n "$MSG" ]; then
  ./scripts/ship.sh -m "$MSG"
else
  ./scripts/ship.sh
fi

echo
read -n 1 -s -r -p "Done — press any key to close this window."
echo
