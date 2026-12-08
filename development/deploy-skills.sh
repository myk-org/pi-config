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

RESOLVED_REPO_DIR="$(cd "$REPO_DIR" && pwd -P)"
RESOLVED_PKG_DIR="$(cd "$PI_PKG_DIR" && pwd -P)"
if [ "$RESOLVED_REPO_DIR" = "$RESOLVED_PKG_DIR" ]; then
  echo "❌ $PI_PKG_DIR resolves to this checkout ($RESOLVED_REPO_DIR) — refusing to deploy onto itself." >&2
  echo "   Linked checkouts already serve files directly; no copy deploy needed." >&2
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
  dest="$PI_PKG_DIR/skills/$base"
  if [ "$src" -ef "$dest" ]; then
    echo "❌ $dest resolves to $src — refusing to delete source skill." >&2
    exit 1
  fi
  rm -rf -- "$dest"
  cp -r -- "$src" "$dest"
done

echo "✅ Skills deployed"
