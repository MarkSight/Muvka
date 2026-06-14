#!/usr/bin/env bash
#
# MarkArtLand — one-step installer.
# Installs dependencies, refreshes DB migrations, and builds the workspace.
# Run this once after cloning, and again after pulling changes that touch
# dependencies or the packages/* libraries.
#
#   ./install.sh
#
set -euo pipefail

cd "$(dirname "$0")"
exec ./scripts/install.sh "$@"
