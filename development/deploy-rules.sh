#!/bin/bash
# Deploy rules definitions to the npm-installed pi-config package
set -euo pipefail
shopt -s nullglob

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

if [ ! -f "$PI_PKG_DIR/package.json" ]; then
  echo "❌ npm-installed pi-orchestrator-config not found at $PI_PKG_DIR" >&2
  echo "   Run 'pi update --all' (or install npm:pi-orchestrator-config) first." >&2
  exit 1
fi

echo "Deploying rules..."
mkdir -p "$PI_PKG_DIR/rules"
# Drop dest files removed from the repo (cp does not delete).
for dest in "$PI_PKG_DIR/rules"/*.md; do
  base="$(basename "$dest")"
  if [ ! -f "$REPO_DIR/rules/$base" ]; then
    echo "  removing stale $base"
    rm -f -- "$dest"
  fi
done
files=("$REPO_DIR"/rules/*.md)
if [ "${#files[@]}" -gt 0 ]; then
  cp -- "${files[@]}" "$PI_PKG_DIR/rules/"
fi

echo "✅ Rules deployed"
