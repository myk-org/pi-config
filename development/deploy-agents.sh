#!/bin/bash
# Deploy agents definitions to the npm-installed pi-config package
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

sync_md_dir() {
  local src_dir="$1" dest_dir="$2"
  mkdir -p "$dest_dir"
  local dest base
  for dest in "$dest_dir"/*.md; do
    base="$(basename "$dest")"
    if [ ! -f "$src_dir/$base" ]; then
      echo "  removing stale $base"
      rm -f -- "$dest"
    fi
  done
  local files=("$src_dir"/*.md)
  if [ "${#files[@]}" -gt 0 ]; then
    cp -- "${files[@]}" "$dest_dir/"
  fi
}

echo "Deploying agents..."
sync_md_dir "$REPO_DIR/agents" "$PI_PKG_DIR/agents"
if [ -d "$REPO_DIR/agents/_partials" ]; then
  sync_md_dir "$REPO_DIR/agents/_partials" "$PI_PKG_DIR/agents/_partials"
fi

echo "✅ Agents deployed"
