#!/bin/bash
# Build pidash-ui and deploy to pi-config package + restart server
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

echo "Building pidash-ui..."
cd "$REPO_DIR/extensions/pidash/pidash-ui"
rm -rf dist
npm run build 2>&1 | tail -1

echo "Deploying..."
rm -rf "$PI_PKG_DIR/extensions/pidash/pidash-ui/dist"
mkdir -p "$PI_PKG_DIR/extensions/pidash/pidash-ui"
cp -r dist/ "$PI_PKG_DIR/extensions/pidash/pidash-ui/dist/"

# Extension TypeScript files
mkdir -p "$PI_PKG_DIR/extensions/pidash"
cp "$REPO_DIR"/extensions/pidash/*.ts "$PI_PKG_DIR/extensions/pidash/"

# Shared deps
mkdir -p "$PI_PKG_DIR/extensions/shared"
cp "$REPO_DIR"/extensions/shared/*.ts "$PI_PKG_DIR/extensions/shared/"
# the platform-neutral chat layer is a subdirectory; the flat glob above misses it
mkdir -p "$PI_PKG_DIR/extensions/shared/chat"
cp "$REPO_DIR"/extensions/shared/chat/*.ts "$PI_PKG_DIR/extensions/shared/chat/"

# Scripts
mkdir -p "$PI_PKG_DIR/scripts"
cp "$REPO_DIR/scripts/pidash-server.ts" "$PI_PKG_DIR/scripts/pidash-server.ts"
# the session hub maps SessionInfo fields (supportsImages, activity) — without it the daemon silently drops them
cp "$REPO_DIR/scripts/pidash-session-state.ts" "$PI_PKG_DIR/scripts/pidash-session-state.ts"
cp "$REPO_DIR/scripts/pidash-discord.ts" "$PI_PKG_DIR/scripts/pidash-discord.ts"
cp "$REPO_DIR/scripts/serve-ui.ts" "$PI_PKG_DIR/scripts/serve-ui.ts"
cp "$REPO_DIR/scripts/daemon-shared.ts" "$PI_PKG_DIR/scripts/daemon-shared.ts"

echo "Restarting pidash-server..."
pkill -f pidash-server 2>/dev/null || true
sleep 1
echo "✅ Pidash deployed. Server will auto-start on next connection, or /pidash restart"
