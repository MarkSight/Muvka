#!/usr/bin/env bash
#
# MarkArtLand — run the Web app.
# Starts the workspace and serves the UI at http://127.0.0.1:4520.
# Run ./install.sh first (once) if you haven't.
#
#   ./run.sh
#
# Override the port with MARKARTLAND_PORT=1234 ./run.sh
#
set -euo pipefail

cd "$(dirname "$0")"

PORT="${MARKARTLAND_PORT:-4520}"
URL="http://127.0.0.1:${PORT}"

# Dependencies must be installed first.
if [[ ! -d node_modules ]]; then
  echo "Dependencies are not installed yet. Run ./install.sh first." >&2
  exit 1
fi

# A stale/previous server on the port is the most common failure (EADDRINUSE).
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port ${PORT} is already in use — MarkArtLand may already be running at ${URL}"
  echo "Open it in your browser, or free the port and retry:"
  echo "    lsof -nP -iTCP:${PORT} -sTCP:LISTEN   # find the PID"
  echo "    kill -9 <PID>                          # stop it"
  exit 1
fi

echo "Starting MarkArtLand Web → ${URL}"
echo "(first start runs DB migrations automatically; press Ctrl+C to stop)"
exec ./scripts/start-web.sh
