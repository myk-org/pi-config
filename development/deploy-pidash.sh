#!/bin/bash
# Build pidash-ui and deploy to pi-config package + restart server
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

echo "Building pidash-ui..."
cd "$REPO_DIR/extensions/pidash/pidash-ui"
if [ ! -x node_modules/.bin/vite ]; then
  npm install --no-audit --no-fund --legacy-peer-deps
fi
rm -rf dist
npm run build 2>&1 | tail -1
if [ ! -f dist/index.html ]; then
  echo "❌ pidash-ui build did not produce dist/index.html" >&2
  exit 1
fi

echo "Deploying..."
rm -rf "$PI_PKG_DIR/extensions/pidash/pidash-ui/dist"
mkdir -p "$PI_PKG_DIR/extensions/pidash/pidash-ui"
cp -r dist/ "$PI_PKG_DIR/extensions/pidash/pidash-ui/dist/"

# Extension TypeScript files
mkdir -p "$PI_PKG_DIR/extensions/pidash"
cp -- "$REPO_DIR"/extensions/pidash/*.ts "$PI_PKG_DIR/extensions/pidash/"

# Shared deps
mkdir -p "$PI_PKG_DIR/extensions/shared"
shared_files=("$REPO_DIR"/extensions/shared/*.ts "$REPO_DIR"/extensions/shared/*.mjs "$REPO_DIR"/extensions/shared/*.d.mts)
if [ "${#shared_files[@]}" -gt 0 ]; then
  cp -- "${shared_files[@]}" "$PI_PKG_DIR/extensions/shared/"
fi
# the platform-neutral chat layer is a subdirectory; the flat glob above misses it
mkdir -p "$PI_PKG_DIR/extensions/shared/chat"
cp -- "$REPO_DIR"/extensions/shared/chat/*.ts "$PI_PKG_DIR/extensions/shared/chat/"

# Scripts
mkdir -p "$PI_PKG_DIR/scripts"
cp -- "$REPO_DIR/scripts/pidash-server.ts" "$PI_PKG_DIR/scripts/pidash-server.ts"
cp -- "$REPO_DIR/scripts/pidash-api.ts" "$PI_PKG_DIR/scripts/pidash-api.ts"
# the session hub maps SessionInfo fields (supportsImages, activity) — without it the daemon silently drops them
cp -- "$REPO_DIR/scripts/pidash-session-state.ts" "$PI_PKG_DIR/scripts/pidash-session-state.ts"
cp -- "$REPO_DIR/scripts/pidash-discord.ts" "$PI_PKG_DIR/scripts/pidash-discord.ts"
cp -- "$REPO_DIR/scripts/serve-ui.ts" "$PI_PKG_DIR/scripts/serve-ui.ts"
cp -- "$REPO_DIR/scripts/daemon-shared.ts" "$PI_PKG_DIR/scripts/daemon-shared.ts"

echo "Restarting pidash-server for $PI_PKG_DIR..."
SERVER_SCRIPT="$RESOLVED_PKG_DIR/scripts/pidash-server.ts"
while IFS= read -r pid; do
  [ -n "$pid" ] && [ "$pid" != "$$" ] && kill "$pid" 2>/dev/null || true
done < <(ps -eo pid=,args= | awk -v target="$SERVER_SCRIPT" '$2 ~ /(^|\/)node$/ && index($0, target) > 0 { print $1 }')
sleep 1
echo "✅ Pidash deployed. Server will auto-start on next connection, or /pidash restart"
