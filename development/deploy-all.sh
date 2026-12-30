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

# Serialize concurrent deploy-all runs targeting the same Pi install so two
# worktrees cannot interleave file copies and mislabel deployed.json.
if command -v flock >/dev/null 2>&1; then
  mkdir -p "$HOME/.pi/run"
  exec 9>"$HOME/.pi/run/deploy-all.lock"
  flock 9
fi

# Resolve the main checkout root via --git-common-dir so deploying from a linked
# worktree updates the shared Status Page directory. Clear any previous deploy
# stamp before modifying installed files so a mid-deploy failure never leaves a
# stale green "deployed" chip.
GIT_COMMON_DIR="$(git -C "$REPO_DIR" rev-parse --git-common-dir 2>/dev/null || true)"
MAIN_REPO_ROOT="$REPO_DIR"
if [ -n "$GIT_COMMON_DIR" ]; then
  case "$GIT_COMMON_DIR" in
    /*) ;;
    *) GIT_COMMON_DIR="$REPO_DIR/$GIT_COMMON_DIR" ;;
  esac
  RESOLVED_COMMON_DIR="$(cd "$GIT_COMMON_DIR" 2>/dev/null && pwd -P || true)"
  if [ -n "$RESOLVED_COMMON_DIR" ] && [ "$(basename "$RESOLVED_COMMON_DIR")" = ".git" ]; then
    MAIN_REPO_ROOT="$(dirname "$RESOLVED_COMMON_DIR")"
  fi
fi
STATUSPAGE_OUT="$MAIN_REPO_ROOT/.pi/tmp/statuspage"
rm -f -- "$STATUSPAGE_OUT/deployed.json" 2>/dev/null || true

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
if [ -f "$REPO_DIR/scripts/build-extensions.mjs" ]; then
  npm --prefix "$REPO_DIR" run build:extensions
  export EXTENSIONS_DIST_BUILT=1
  echo ""
fi
"$SCRIPT_DIR/deploy-extensions.sh"
echo ""
"$SCRIPT_DIR/deploy-pidash.sh"
echo ""
"$SCRIPT_DIR/deploy-pidiff.sh"
echo ""

# With a remote hub the servers run on its machine. A failure there must not keep
# this computer from loading what is already deployed here.
REMOTE_STATUS=0
"$SCRIPT_DIR/deploy-remote.sh" || REMOTE_STATUS=$?
echo ""

# Record the deployed commit atomically for Status Page's per-PR deployed chips.
# Best-effort: all files are already deployed, so a stamp failure must never
# block writing the reload flag below.
DEPLOY_SHA="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
if [ -n "$DEPLOY_SHA" ]; then
  if command -v uv >/dev/null 2>&1; then
    DEPLOY_BRANCH="$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    if (
      mkdir -p "$STATUSPAGE_OUT" &&
      deploy_tmp="$(mktemp "$STATUSPAGE_OUT/.deployed.json.XXXXXXXXXX")" && {
        trap 'rm -f -- "$deploy_tmp"' EXIT
        trap 'exit 129' HUP
        trap 'exit 130' INT
        trap 'exit 143' TERM
        uv run --no-project python3 -c 'import datetime, json, sys; print(json.dumps({"sha": sys.argv[1], "branch": sys.argv[2], "deployed_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")}))' "$DEPLOY_SHA" "$DEPLOY_BRANCH" > "$deploy_tmp" &&
        mv -f -- "$deploy_tmp" "$STATUSPAGE_OUT/deployed.json"
      }
    ); then
      echo "📌 Deploy stamp written ($STATUSPAGE_OUT/deployed.json · ${DEPLOY_SHA:0:8} on ${DEPLOY_BRANCH:-HEAD})"
    else
      echo "⚠️ failed to write deploy stamp ($STATUSPAGE_OUT/deployed.json) — continuing to reload" >&2
    fi
  else
    echo "⚠️ uv not found — skipping deployed.json stamp" >&2
  fi
fi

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

if [ "$REMOTE_STATUS" -ne 0 ]; then
  echo "❌ This computer is deployed, but the servers on the machine of the hub are not (see above)." >&2
  exit "$REMOTE_STATUS"
fi

echo "=== Deploy Complete ==="
