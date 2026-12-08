#!/bin/bash
# Deploy myk-pi-tools Python CLI package
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"

echo "Installing myk-pi-tools..."
cd "$REPO_DIR"
uv tool install --force . 2>&1 | tail -1

echo "✅ Python CLI deployed"
