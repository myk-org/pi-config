#!/bin/bash
# Deploy everything — runs all deploy scripts in order
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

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

# Everything is on disk — NOW signal live sessions to reload (deferred past
# the per-script flags so the reload never fires between partial deploys).
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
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
echo "🔁 Reload flag written (live sessions reload within ~0.5s)"

echo "=== Deploy Complete ==="
