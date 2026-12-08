#!/bin/bash
# Deploy agents definitions to the npm-installed pi-config package
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

echo "Deploying agents..."
mkdir -p "$PI_PKG_DIR/agents"
cp "$REPO_DIR"/agents/*.md "$PI_PKG_DIR/agents/"

echo "✅ Agents deployed"
