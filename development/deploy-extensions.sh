#!/bin/bash
# Deploy extension TypeScript files to the npm-installed pi-config package.
# NOTE: This deploys .ts source files only — NOT pidash/pidiff UI builds.
# Use deploy-pidash.sh / deploy-pidiff.sh for UI builds.
set -euo pipefail
shopt -s nullglob

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
PI_PKG_DIR="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config"

if [ ! -f "$PI_PKG_DIR/package.json" ] || [ ! -d "$PI_PKG_DIR/extensions" ]; then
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

echo "Deploying extensions..."

# Copy matching regular files (including symlinks to regular files) without
# swallowing real cp errors on empty globs (relies on nullglob).
# Skips directories (e.g. scripts/statuspage/__pycache__) and avoids Bash arrays
# so empty batches stay safe under `set -euo pipefail` even on Bash 3.2/4.3.
copy_glob() {
  local dest="$1"
  shift
  local created=0 item
  for item in "$@"; do
    if [ -f "$item" ]; then
      if [ "$created" -eq 0 ]; then
        mkdir -p "$dest"
        created=1
      fi
      cp -L -- "$item" "$dest/"
    fi
  done
}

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
    [ -e "$source_dir/$(basename "$stale")" ] || rm -f -- "$stale"
  done
}

# Settings key definitions & Containerfile.peer (repo root)
cp -- "$REPO_DIR/settings-keys.json" "$PI_PKG_DIR/settings-keys.json"
if [ -f "$REPO_DIR/Containerfile.peer" ]; then
  cp -- "$REPO_DIR/Containerfile.peer" "$PI_PKG_DIR/Containerfile.peer"
fi

# Orchestrator
copy_glob "$PI_PKG_DIR/extensions/orchestrator" \
  "$REPO_DIR"/extensions/orchestrator/*.ts \
  "$REPO_DIR"/extensions/orchestrator/*.mjs

# Coms
copy_glob "$PI_PKG_DIR/extensions/coms" \
  "$REPO_DIR"/extensions/coms/*.ts \
  "$REPO_DIR"/extensions/coms/*.mjs \
  "$REPO_DIR"/extensions/coms/*.d.mts

# Providers (default-model restore & thinking-level persistence)
copy_glob "$PI_PKG_DIR/extensions/providers" "$REPO_DIR"/extensions/providers/*.ts

# OpenAI-compatible discovered-model companion
copy_glob "$PI_PKG_DIR/extensions/openai-compatible-discovery" \
  "$REPO_DIR"/extensions/openai-compatible-discovery/*.ts

# Image gen (optional — retired in #1447; pruned below when absent)
if [ -d "$REPO_DIR/extensions/image-gen" ]; then
  copy_glob "$PI_PKG_DIR/extensions/image-gen" "$REPO_DIR"/extensions/image-gen/*.ts
fi

# Pidash (ts only, not UI build)
copy_glob "$PI_PKG_DIR/extensions/pidash" "$REPO_DIR"/extensions/pidash/*.ts

# Pidiff (ts only, not UI build)
copy_glob "$PI_PKG_DIR/extensions/pidiff" "$REPO_DIR"/extensions/pidiff/*.ts

# Pi-tasks (owned task system)
copy_glob "$PI_PKG_DIR/extensions/pitasks" "$REPO_DIR"/extensions/pitasks/*.ts

# Reload flag (agent-triggered extension reload)
copy_glob "$PI_PKG_DIR/extensions/reload-flag" "$REPO_DIR"/extensions/reload-flag/*.ts

# Statuspage
if [ -d "$REPO_DIR/extensions/statuspage" ]; then
  copy_glob "$PI_PKG_DIR/extensions/statuspage" "$REPO_DIR"/extensions/statuspage/*.ts
fi

# Shared
copy_glob "$PI_PKG_DIR/extensions/shared" \
  "$REPO_DIR"/extensions/shared/*.ts \
  "$REPO_DIR"/extensions/shared/*.mjs \
  "$REPO_DIR"/extensions/shared/*.d.mts
if [ -d "$REPO_DIR/extensions/shared/chat" ]; then
  copy_glob "$PI_PKG_DIR/extensions/shared/chat" "$REPO_DIR"/extensions/shared/chat/*.ts
fi
if [ -d "$REPO_DIR/extensions/shared/ui" ]; then
  copy_glob "$PI_PKG_DIR/extensions/shared/ui" "$REPO_DIR"/extensions/shared/ui/*
fi

# Scripts
copy_glob "$PI_PKG_DIR/scripts" \
  "$REPO_DIR"/scripts/*.ts \
  "$REPO_DIR"/scripts/*.mjs \
  "$REPO_DIR"/scripts/*.d.mts \
  "$REPO_DIR"/scripts/*.sh \
  "$REPO_DIR"/scripts/*.py
if [ -d "$REPO_DIR/scripts/statuspage" ]; then
  copy_glob "$PI_PKG_DIR/scripts/statuspage" "$REPO_DIR"/scripts/statuspage/*
fi
rm -f -- "$PI_PKG_DIR/scripts/symlink-cli-specialists.sh"

# Prune after copying, so the comparison sees the final source state.
for dir in orchestrator coms acpx-provider cli-provider providers \
           openai-compatible-discovery image-gen pidash pidiff pitasks reload-flag statuspage shared; do
  [ -d "$REPO_DIR/extensions/$dir" ] || rm -rf -- "$PI_PKG_DIR/extensions/$dir"
  prune_ts "$PI_PKG_DIR/extensions/$dir" "$REPO_DIR/extensions/$dir"
done
rm -rf -- "$PI_PKG_DIR/extensions/litellm-discovery"

# Ask a live pi session in this checkout to reload its extensions.
# Skipped when deploy-all.sh runs us mid-sequence — it touches the flag at the
# END of the full deploy so the reload does not fire between partial deploys.
if [ -z "${RELOAD_FLAG_DEFERRED:-}" ]; then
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
  echo "🔁 Reload flag written (the watching session in this checkout reloads within ~0.5s; run /reload in any other open sessions)"
fi

echo "✅ Extensions deployed"
