#!/usr/bin/env bash
# Dev helper: push the working copy of the backend + KARA UI into the runtime the
# desktop app actually runs (~/Library/Application Support/KARA/runtime/backend),
# so a code change shows up in the app without rebuilding the runtime pack.
# Restart the app afterwards (the backend process is spawned at launch).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DATA_DIR="${STEMDECK_DATA_DIR:-$HOME/Library/Application Support/KARA}"
BACKEND="$DATA_DIR/runtime/backend"
if [[ ! -d "$BACKEND/app" ]]; then
  echo "ERROR: installed runtime not found at $BACKEND (run the app once so it installs the runtime pack)" >&2
  exit 1
fi
rsync -a --delete --exclude '__pycache__' "$REPO_ROOT/app/" "$BACKEND/app/"
rsync -a --delete "$REPO_ROOT/static/" "$BACKEND/static/"
[[ -f "$BACKEND/static/version.json" ]] || echo '{"version":"dev","arch":"dev"}' > "$BACKEND/static/version.json"
echo "==> synced app/ + static/ into $BACKEND"
echo "==> restart KARA Play.app (or tauri dev) to pick it up"
