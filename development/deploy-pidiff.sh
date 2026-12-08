#!/bin/bash
# Build pidiff-ui and deploy to pi-config package + restart server
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

echo "Building pidiff-ui..."
cd "$REPO_DIR/extensions/pidiff/pidiff-ui"
rm -rf dist
npm run build 2>&1 | tail -1

echo "Deploying..."
rm -rf "$PI_PKG_DIR/extensions/pidiff/pidiff-ui/dist"
mkdir -p "$PI_PKG_DIR/extensions/pidiff/pidiff-ui"
cp -r dist/ "$PI_PKG_DIR/extensions/pidiff/pidiff-ui/dist/"

# Extension TypeScript files
mkdir -p "$PI_PKG_DIR/extensions/pidiff"
cp "$REPO_DIR"/extensions/pidiff/*.ts "$PI_PKG_DIR/extensions/pidiff/"

# Shared deps
mkdir -p "$PI_PKG_DIR/extensions/shared"
cp "$REPO_DIR"/extensions/shared/*.ts "$PI_PKG_DIR/extensions/shared/"

# Scripts
mkdir -p "$PI_PKG_DIR/scripts"
cp "$REPO_DIR/scripts/pidiff-server.ts" "$PI_PKG_DIR/scripts/pidiff-server.ts"
cp "$REPO_DIR/scripts/pidiff-git-ignore.ts" "$PI_PKG_DIR/scripts/pidiff-git-ignore.ts"
cp "$REPO_DIR/scripts/serve-ui.ts" "$PI_PKG_DIR/scripts/serve-ui.ts"
cp "$REPO_DIR/scripts/daemon-shared.ts" "$PI_PKG_DIR/scripts/daemon-shared.ts"

mkdir -p "$PI_PKG_DIR/node_modules"

# Copy chokidar + deps for real-time file watching
for pkg in chokidar readdirp; do
  if [ -d "$REPO_DIR/node_modules/$pkg" ]; then
    rm -rf "$PI_PKG_DIR/node_modules/$pkg"
    cp -r "$REPO_DIR/node_modules/$pkg" "$PI_PKG_DIR/node_modules/$pkg"
  fi
done

echo "Restarting pidiff-server..."
pkill -f pidiff-server 2>/dev/null || true
sleep 1
echo "✅ Pidiff deployed. Server will auto-start on next connection, or /pidiff start"
