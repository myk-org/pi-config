#!/bin/bash
# Deploy prompts definitions to the npm-installed pi-config package
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

echo "Deploying prompts..."
mkdir -p "$PI_PKG_DIR/prompts"
# Drop dest files removed from the repo (cp does not delete).
for dest in "$PI_PKG_DIR/prompts"/*.md; do
  [ -e "$dest" ] || continue
  base="$(basename "$dest")"
  if [ ! -f "$REPO_DIR/prompts/$base" ]; then
    echo "  removing stale $base"
    rm -f "$dest"
  fi
done
cp "$REPO_DIR"/prompts/*.md "$PI_PKG_DIR/prompts/"

echo "✅ Prompts deployed"
