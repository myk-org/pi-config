#!/bin/bash
# Deploy prompts and templates to the npm-installed pi-config package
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

if [ -L "$PI_PKG_DIR" ]; then
  echo "❌ $PI_PKG_DIR is a symlink — refusing to deploy onto a linked package." >&2
  echo "   Linked checkouts already serve files directly; no copy deploy needed." >&2
  exit 1
fi

RESOLVED_REPO_DIR="$(cd "$REPO_DIR" && pwd -P)"
RESOLVED_PKG_DIR="$(cd "$PI_PKG_DIR" && pwd -P)"
if [ "$RESOLVED_REPO_DIR" = "$RESOLVED_PKG_DIR" ] || [ -e "$RESOLVED_PKG_DIR/.git" ]; then
  echo "❌ $PI_PKG_DIR resolves to a git checkout/worktree ($RESOLVED_PKG_DIR) — refusing to deploy onto it." >&2
  echo "   Use an npm-installed package target instead of a git checkout." >&2
  exit 1
fi

sync_dir() {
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
  local src
  for src in "$src_dir"/*.md; do
    if [ -f "$src" ]; then
      cp -L -- "$src" "$dest_dir/"
    fi
  done
}

echo "Deploying prompts and templates..."
sync_dir "$REPO_DIR/prompts" "$PI_PKG_DIR/prompts"
if [ -d "$REPO_DIR/templates" ]; then
  sync_dir "$REPO_DIR/templates" "$PI_PKG_DIR/templates"
fi

echo "✅ Prompts and templates deployed"
