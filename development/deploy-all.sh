#!/bin/bash
# Deploy everything — runs all deploy scripts in order
set -euo pipefail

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

# Defer the per-script reload flag to the end of the full deploy.
export RELOAD_FLAG_DEFERRED=1

echo "=== Full Deploy ==="
echo ""

"$SCRIPT_DIR/deploy-python.sh"
echo ""
"$SCRIPT_DIR/deploy-agents.sh"
echo ""
"$SCRIPT_DIR/deploy-prompts.sh"
echo ""
"$SCRIPT_DIR/deploy-rules.sh"
echo ""
"$SCRIPT_DIR/deploy-skills.sh"
echo ""
"$SCRIPT_DIR/deploy-extensions.sh"
echo ""
"$SCRIPT_DIR/deploy-pidash.sh"
echo ""
"$SCRIPT_DIR/deploy-pidiff.sh"
echo ""

# Everything is on disk — NOW signal a live session to reload (deferred past
# the per-script flags so the reload never fires between partial deploys).
mkdir -p "$REPO_DIR/.pi/run"
# Isolate cleanup traps so existing script traps remain untouched.
(
  reload_tmp="$(mktemp "$REPO_DIR/.pi/run/.reload.flag.XXXXXXXXXX")"
  trap 'rm -f -- "$reload_tmp"' EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf '%s\n' "deploy-all-$(date +%s%N)" > "$reload_tmp"
  mv -f -- "$reload_tmp" "$REPO_DIR/.pi/run/reload.flag"
)
echo "🔁 Reload flag written (the watching session in this checkout reloads within ~0.5s; run /reload in any other open sessions)"

echo "=== Deploy Complete ==="
