#!/bin/bash
# Deploy shipped skills to the npm-installed pi-config package
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

echo "Deploying skills..."
mkdir -p "$PI_PKG_DIR/skills"
cp -r "$REPO_DIR"/skills/* "$PI_PKG_DIR/skills/"

echo "✅ Skills deployed"
