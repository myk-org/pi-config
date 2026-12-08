#!/bin/bash
# Deploy shipped skills to the npm-installed pi-config package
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

echo "Deploying skills..."
mkdir -p "$PI_PKG_DIR/skills"
# Remove skills deleted or renamed in the repo.
for dest in "$PI_PKG_DIR/skills"/*; do
  base="$(basename "$dest")"
  if [ ! -e "$REPO_DIR/skills/$base" ]; then
    echo "  removing stale skill $base"
    rm -rf -- "$dest"
  fi
done
# Replace each skill cleanly so deleted files inside a skill are also removed.
for src in "$REPO_DIR/skills"/*; do
  base="$(basename "$src")"
  rm -rf -- "$PI_PKG_DIR/skills/$base"
  cp -r -- "$src" "$PI_PKG_DIR/skills/$base"
done

echo "✅ Skills deployed"
