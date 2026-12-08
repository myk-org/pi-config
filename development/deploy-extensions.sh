#!/bin/bash
# Deploy extension TypeScript files to the npm-installed pi-config package.
# NOTE: This deploys .ts source files only — NOT pidash/pidiff UI builds.
# Use deploy-pidash.sh / deploy-pidiff.sh for UI builds.
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

if [ ! -d "$PI_PKG_DIR/extensions" ]; then
  echo "❌ npm-installed pi-orchestrator-config not found at $PI_PKG_DIR"
  echo "   Run 'pi update --all' (or install npm:pi-orchestrator-config) first."
  exit 1
fi

echo "Deploying extensions..."

# Prune extensions that were deleted or renamed upstream.
#
# Copying alone is not enough: package.json globs ./extensions, so any .ts left
# behind in the installed package is still auto-loaded as an extension entry
# point. A deleted file therefore keeps running until it is removed by hand --
# the deleted mcpc.ts went on registering /mcpc and spawning the mcpc binary
# long after it left the repo.
#
# For each deployed extension dir, remove target .ts files with no source
# counterpart. Pruning only *.ts matches exactly what this script copies, so
# node_modules/, dist/, and UI builds are untouched.
prune_ts() {
  local target_dir="$1" source_dir="$2"
  [ -d "$target_dir" ] || return 0
  local stale
  for stale in "$target_dir"/*.ts "$target_dir"/*.mjs "$target_dir"/*.d.mts; do
    [ -e "$stale" ] || continue
    [ -e "$source_dir/$(basename "$stale")" ] || rm -f "$stale"
  done
}

# Settings key definitions & Containerfile.peer (repo root)
cp "$REPO_DIR/settings-keys.json" "$PI_PKG_DIR/settings-keys.json"
[ -f "$REPO_DIR/Containerfile.peer" ] && cp "$REPO_DIR/Containerfile.peer" "$PI_PKG_DIR/Containerfile.peer" || true

# Orchestrator
mkdir -p "$PI_PKG_DIR/extensions/orchestrator"
cp "$REPO_DIR"/extensions/orchestrator/*.ts "$PI_PKG_DIR/extensions/orchestrator/"
compgen -G "$REPO_DIR/extensions/orchestrator/*.mjs" >/dev/null && cp "$REPO_DIR"/extensions/orchestrator/*.mjs "$PI_PKG_DIR/extensions/orchestrator/" || true

# Coms
mkdir -p "$PI_PKG_DIR/extensions/coms"
cp "$REPO_DIR"/extensions/coms/*.ts "$PI_PKG_DIR/extensions/coms/"
compgen -G "$REPO_DIR/extensions/coms/*.mjs" >/dev/null && cp "$REPO_DIR"/extensions/coms/*.mjs "$PI_PKG_DIR/extensions/coms/" || true
compgen -G "$REPO_DIR/extensions/coms/*.d.mts" >/dev/null && cp "$REPO_DIR"/extensions/coms/*.d.mts "$PI_PKG_DIR/extensions/coms/" || true

# Providers (default-model restore & thinking-level persistence)
mkdir -p "$PI_PKG_DIR/extensions/providers"
cp "$REPO_DIR"/extensions/providers/*.ts "$PI_PKG_DIR/extensions/providers/"

# OpenAI-compatible discovered-model companion
mkdir -p "$PI_PKG_DIR/extensions/openai-compatible-discovery"
cp "$REPO_DIR"/extensions/openai-compatible-discovery/*.ts "$PI_PKG_DIR/extensions/openai-compatible-discovery/"

# Image gen (optional — retired in #1447; pruned below when absent)
if [ -d "$REPO_DIR/extensions/image-gen" ]; then
  mkdir -p "$PI_PKG_DIR/extensions/image-gen"
  cp "$REPO_DIR"/extensions/image-gen/*.ts "$PI_PKG_DIR/extensions/image-gen/"
fi

# Pidash (ts only, not UI build)
mkdir -p "$PI_PKG_DIR/extensions/pidash"
cp "$REPO_DIR"/extensions/pidash/*.ts "$PI_PKG_DIR/extensions/pidash/"

# Pidiff (ts only, not UI build)
mkdir -p "$PI_PKG_DIR/extensions/pidiff"
cp "$REPO_DIR"/extensions/pidiff/*.ts "$PI_PKG_DIR/extensions/pidiff/"

# Pi-tasks (owned task system)
mkdir -p "$PI_PKG_DIR/extensions/pitasks"
cp "$REPO_DIR"/extensions/pitasks/*.ts "$PI_PKG_DIR/extensions/pitasks/"

# Reload flag (agent-triggered extension reload)
mkdir -p "$PI_PKG_DIR/extensions/reload-flag"
cp "$REPO_DIR"/extensions/reload-flag/*.ts "$PI_PKG_DIR/extensions/reload-flag/"

# Statuspage
if [ -d "$REPO_DIR/extensions/statuspage" ]; then
  mkdir -p "$PI_PKG_DIR/extensions/statuspage"
  cp "$REPO_DIR"/extensions/statuspage/*.ts "$PI_PKG_DIR/extensions/statuspage/"
fi

# Shared
mkdir -p "$PI_PKG_DIR/extensions/shared"
cp "$REPO_DIR"/extensions/shared/*.ts "$PI_PKG_DIR/extensions/shared/"
cp "$REPO_DIR"/extensions/shared/*.mjs "$PI_PKG_DIR/extensions/shared/" 2>/dev/null || true
cp "$REPO_DIR"/extensions/shared/*.d.mts "$PI_PKG_DIR/extensions/shared/" 2>/dev/null || true
if [ -d "$REPO_DIR/extensions/shared/chat" ]; then
  mkdir -p "$PI_PKG_DIR/extensions/shared/chat"
  cp "$REPO_DIR"/extensions/shared/chat/*.ts "$PI_PKG_DIR/extensions/shared/chat/" 2>/dev/null || true
fi
if [ -d "$REPO_DIR/extensions/shared/ui" ]; then
  mkdir -p "$PI_PKG_DIR/extensions/shared/ui"
  cp "$REPO_DIR"/extensions/shared/ui/* "$PI_PKG_DIR/extensions/shared/ui/" 2>/dev/null || true
fi

# Scripts
mkdir -p "$PI_PKG_DIR/scripts"
cp "$REPO_DIR"/scripts/*.ts "$PI_PKG_DIR/scripts/" 2>/dev/null || true
cp "$REPO_DIR"/scripts/*.mjs "$PI_PKG_DIR/scripts/" 2>/dev/null || true
cp "$REPO_DIR"/scripts/*.d.mts "$PI_PKG_DIR/scripts/" 2>/dev/null || true
cp "$REPO_DIR"/scripts/*.sh "$PI_PKG_DIR/scripts/" 2>/dev/null || true
cp "$REPO_DIR"/scripts/*.py "$PI_PKG_DIR/scripts/" 2>/dev/null || true
if [ -d "$REPO_DIR/scripts/statuspage" ]; then
  mkdir -p "$PI_PKG_DIR/scripts/statuspage"
  cp "$REPO_DIR"/scripts/statuspage/* "$PI_PKG_DIR/scripts/statuspage/" 2>/dev/null || true
fi
rm -f "$PI_PKG_DIR/scripts/symlink-cli-specialists.sh"

# Prune after copying, so the comparison sees the final source state.
for dir in orchestrator coms acpx-provider cli-provider providers \
           openai-compatible-discovery image-gen pidash pidiff pitasks reload-flag statuspage shared; do
  [ -d "$REPO_DIR/extensions/$dir" ] || rm -rf "$PI_PKG_DIR/extensions/$dir"
  prune_ts "$PI_PKG_DIR/extensions/$dir" "$REPO_DIR/extensions/$dir"
done
rm -rf "$PI_PKG_DIR/extensions/litellm-discovery"

# Ask any live pi session in this checkout to reload its extensions.
# Skipped when deploy-all.sh runs us mid-sequence — it touches the flag at the
# END of the full deploy so the reload does not fire between partial deploys.
if [ -z "$RELOAD_FLAG_DEFERRED" ]; then
  mkdir -p "$REPO_DIR/.pi/run"
  # Isolate cleanup traps so existing script traps remain untouched.
  (
    reload_tmp="$(mktemp "$REPO_DIR/.pi/run/.reload.flag.XXXXXXXXXX")"
    trap 'rm -f -- "$reload_tmp"' EXIT
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM
    printf '%s\n' "deploy-ext-$(date +%s%N)" > "$reload_tmp"
    mv -f -- "$reload_tmp" "$REPO_DIR/.pi/run/reload.flag"
  )
  echo "🔁 Reload flag written (live sessions reload within ~0.5s)"
fi

echo "✅ Extensions deployed"
