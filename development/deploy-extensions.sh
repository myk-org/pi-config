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
  for stale in "$target_dir"/*.ts "$target_dir"/*.mjs "$target_dir"/*.d.mts "$target_dir"/*.cjs "$target_dir"/*.d.cts; do
    [ -e "$source_dir/$(basename "$stale")" ] || rm -f -- "$stale"
  done
}

# Build pre-compiled extensions-dist/ when invoked standalone (deploy-all.sh
# builds once up front and exports EXTENSIONS_DIST_BUILT=1).
if [ -f "$REPO_DIR/scripts/build-extensions.mjs" ] && [ -z "${EXTENSIONS_DIST_BUILT:-}" ]; then
  npm --prefix "$REPO_DIR" run build:extensions
fi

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

# WS Hub (pi-ws-server lifecycle & peer client)
copy_glob "$PI_PKG_DIR/extensions/ws-hub" "$REPO_DIR"/extensions/ws-hub/*.ts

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
  "$REPO_DIR"/extensions/shared/*.d.mts \
  "$REPO_DIR"/extensions/shared/*.cjs \
  "$REPO_DIR"/extensions/shared/*.d.cts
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
# WS Hub daemon modules (scripts/pi-ws-server.ts imports these; the server
# itself is covered by the scripts/*.ts glob above)
copy_glob "$PI_PKG_DIR/scripts/ws-hub" "$REPO_DIR"/scripts/ws-hub/*.ts
rm -f -- "$PI_PKG_DIR/scripts/symlink-cli-specialists.sh"

# Prune after copying, so the comparison sees the final source state.
for dir in orchestrator coms acpx-provider cli-provider providers \
           openai-compatible-discovery image-gen pidash pidiff pitasks ws-hub reload-flag statuspage shared; do
  [ -d "$REPO_DIR/extensions/$dir" ] || rm -rf -- "$PI_PKG_DIR/extensions/$dir"
  prune_ts "$PI_PKG_DIR/extensions/$dir" "$REPO_DIR/extensions/$dir"
done
rm -rf -- "$PI_PKG_DIR/extensions/litellm-discovery"
prune_ts "$PI_PKG_DIR/scripts/ws-hub" "$REPO_DIR/scripts/ws-hub"

# Deploy pre-compiled extensions-dist/ in place with zero missing-entrypoint
# window: atomically replace every module/helper/package.json first, then
# index.mjs, then build-id.json last (commit point), and prune stale entries.
if [ -d "$REPO_DIR/extensions-dist" ]; then
  node - "$REPO_DIR/extensions-dist" "$PI_PKG_DIR/extensions-dist" <<'NODEEOF'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [srcRoot, dstRoot] = process.argv.slice(2);
const BUILD_ID_DIR_RE = /^[0-9a-f]{12}$/;
const KEEP_PREVIOUS_BUILDS = 2;

const readBuildId = (dir) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, "build-id.json"), "utf8"));
    return typeof parsed?.buildId === "string" && BUILD_ID_DIR_RE.test(parsed.buildId)
      ? parsed.buildId
      : "";
  } catch {
    return "";
  }
};

try {
  if (!fs.lstatSync(dstRoot).isDirectory()) {
    fs.unlinkSync(dstRoot);
  }
} catch (err) {
  if (!err || err.code !== "ENOENT") throw err;
}
fs.mkdirSync(dstRoot, { recursive: true });

const srcActiveBuildId = readBuildId(srcRoot);
let hasSrcActiveBuildDir = false;
if (srcActiveBuildId) {
  try {
    hasSrcActiveBuildDir = fs.statSync(path.join(srcRoot, srcActiveBuildId)).isDirectory();
  } catch {
    hasSrcActiveBuildDir = false;
  }
}

const srcFiles = new Set();
const srcDirs = new Set([""]);
const collect = (relDir, activeRealDirs) => {
  const absDir = relDir ? path.join(srcRoot, ...relDir.split("/")) : srcRoot;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(absDir, entry.name);
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      // Only deploy the active <buildId>/ from srcRoot; retain previous builds from dstRoot history.
      if (
        relDir === "" &&
        hasSrcActiveBuildDir &&
        BUILD_ID_DIR_RE.test(entry.name) &&
        entry.name !== srcActiveBuildId
      ) {
        continue;
      }
      const real = fs.realpathSync(abs);
      if (activeRealDirs.has(real)) {
        throw new Error(`Symlink cycle detected in extensions-dist: ${rel}`);
      }
      srcDirs.add(rel);
      activeRealDirs.add(real);
      collect(rel, activeRealDirs);
      activeRealDirs.delete(real);
    } else if (st.isFile()) {
      srcFiles.add(rel);
    }
  }
};
collect("", new Set([fs.realpathSync(srcRoot)]));

const ordered = [];
for (const rel of [...srcFiles].sort()) {
  if (rel !== "index.mjs" && rel !== "build-id.json") ordered.push(rel);
}
if (srcFiles.has("index.mjs")) ordered.push("index.mjs");
if (srcFiles.has("build-id.json")) ordered.push("build-id.json");

const ensureDir = (absDir) => {
  const rel = path.relative(dstRoot, absDir);
  if (rel && rel !== ".") {
    let cur = dstRoot;
    for (const part of rel.split(path.sep)) {
      cur = path.join(cur, part);
      try {
        if (!fs.lstatSync(cur).isDirectory()) fs.unlinkSync(cur);
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }
  }
  fs.mkdirSync(absDir, { recursive: true });
};

const prevActiveBuildId = readBuildId(dstRoot);

let tmpSeq = 0;
for (const rel of ordered) {
  const src = path.join(srcRoot, ...rel.split("/"));
  const dest = path.join(dstRoot, ...rel.split("/"));
  const destDir = path.dirname(dest);
  ensureDir(destDir);
  try {
    if (fs.lstatSync(dest).isDirectory()) {
      fs.rmSync(dest, { recursive: true, force: true });
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  const tmp = path.join(
    destDir,
    `.${path.basename(dest)}.tmp.${process.pid}.${tmpSeq++}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.copyFileSync(src, tmp);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

if (hasSrcActiveBuildDir) {
  try {
    const now = new Date();
    fs.utimesSync(path.join(dstRoot, srcActiveBuildId), now, now);
  } catch {
    // Best-effort mtime refresh.
  }
}

// Re-read build-id.json before pruning so the active build on disk is never deleted,
// and retain up to KEEP_PREVIOUS_BUILDS recent previous <buildId>/ dirs for running sessions.
const activeBuildId = readBuildId(dstRoot);
const retainedBuildDirs = new Set();
if (activeBuildId) retainedBuildDirs.add(activeBuildId);
if (hasSrcActiveBuildDir) retainedBuildDirs.add(srcActiveBuildId);

const previousBuildCandidates = [];
for (const entry of fs.readdirSync(dstRoot, { withFileTypes: true })) {
  if (!entry.isDirectory() || !BUILD_ID_DIR_RE.test(entry.name) || retainedBuildDirs.has(entry.name)) {
    continue;
  }
  try {
    const st = fs.statSync(path.join(dstRoot, entry.name));
    previousBuildCandidates.push({
      name: entry.name,
      mtimeMs: st.mtimeMs,
      isPrevActive: entry.name === prevActiveBuildId,
    });
  } catch {
    // Directory vanished concurrently.
  }
}
previousBuildCandidates.sort((a, b) => {
  if (a.isPrevActive !== b.isPrevActive) return a.isPrevActive ? -1 : 1;
  if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
  return a.name < b.name ? 1 : a.name > b.name ? -1 : 0;
});
for (const candidate of previousBuildCandidates.slice(0, KEEP_PREVIOUS_BUILDS)) {
  retainedBuildDirs.add(candidate.name);
}

const prune = (relDir) => {
  const absDir = relDir ? path.join(dstRoot, ...relDir.split("/")) : dstRoot;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (relDir === "" && retainedBuildDirs.has(entry.name) && !srcDirs.has(entry.name)) {
        continue;
      }
      prune(rel);
      if (!srcDirs.has(rel) && fs.readdirSync(abs).length === 0) {
        fs.rmdirSync(abs);
      }
    } else if (!srcFiles.has(rel)) {
      fs.rmSync(abs, { force: true });
    }
  }
};
prune("");
NODEEOF
fi

# Sync the "pi" manifest field into the installed package.json atomically so
# existing npm installs switch over to ./extensions-dist/index.mjs immediately
# while preserving installed version/dependencies. When deploying a repo/branch
# without scripts/build-extensions.mjs, revert any extensions-dist manifest
# entry back to ./extensions and clean up stale extensions-dist/.
if [ -f "$REPO_DIR/scripts/build-extensions.mjs" ]; then
  if [ -f "$REPO_DIR/package.json" ] && [ -f "$PI_PKG_DIR/package.json" ]; then
    (
      pkg_tmp="$(mktemp "$PI_PKG_DIR/.package.json.XXXXXXXXXX")"
      trap 'rm -f -- "$pkg_tmp"' EXIT
      trap 'exit 129' HUP
      trap 'exit 130' INT
      trap 'exit 143' TERM
      node -e '
        const fs = require("node:fs");
        const [srcPath, dstPath, tmpPath] = process.argv.slice(1);
        const src = JSON.parse(fs.readFileSync(srcPath, "utf8"));
        const dst = JSON.parse(fs.readFileSync(dstPath, "utf8"));
        if (src && typeof src === "object" && Object.prototype.hasOwnProperty.call(src, "pi")) {
          dst.pi = src.pi;
        }
        fs.writeFileSync(tmpPath, JSON.stringify(dst, null, 2) + "\n", "utf8");
        fs.chmodSync(tmpPath, fs.statSync(dstPath).mode & 0o777);
      ' "$REPO_DIR/package.json" "$PI_PKG_DIR/package.json" "$pkg_tmp"
      mv -f -- "$pkg_tmp" "$PI_PKG_DIR/package.json"
    )
  fi
else
  if [ -f "$PI_PKG_DIR/package.json" ]; then
    node - "$PI_PKG_DIR/package.json" "$PI_PKG_DIR/extensions-dist" <<'NODEEOF'
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const [pkgPath, distDir] = process.argv.slice(2);
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const pi = pkg && typeof pkg === "object" && pkg.pi && typeof pkg.pi === "object" && !Array.isArray(pkg.pi)
  ? pkg.pi
  : null;
const exts = pi ? pi.extensions : undefined;
const matchesDist = (val) => typeof val === "string" && /(^|[\\/])extensions-dist([\\/]|$)/.test(val);
const refsDist = Array.isArray(exts) ? exts.some(matchesDist) : matchesDist(exts);

if (refsDist) {
  pi.extensions = ["./extensions"];
  const tmpPath = path.join(
    path.dirname(pkgPath),
    `.package.json.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    fs.chmodSync(tmpPath, fs.statSync(pkgPath).mode & 0o777);
    fs.renameSync(tmpPath, pkgPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  fs.rmSync(distDir, { recursive: true, force: true });
}
NODEEOF
  fi
fi

# Stop any pi-ws-server.ts running from this package so sessions respawn it
# (with the fresh sources) on their next reload. PiDash, PiDiff and the Status
# Page end and start with it. Matching the resolved package
# path leaves daemons from other checkouts alone, and no match is not an
# error. Sleep only after a kill so no-match deploys don't pay the wait.
echo "Restarting pi-ws-server for $PI_PKG_DIR..."
WS_SERVER_SCRIPT="$RESOLVED_PKG_DIR/scripts/pi-ws-server.ts"
ws_killed=0
while IFS= read -r pid; do
  if [ -n "$pid" ] && [ "$pid" != "$$" ]; then
    kill "$pid" 2>/dev/null || true
    ws_killed=1
  fi
done < <(ps -eo pid=,args= | awk -v target="$WS_SERVER_SCRIPT" '$2 ~ /(^|\/)node$/ && index($0, target) > 0 { print $1 }')
if [ "$ws_killed" -eq 1 ]; then
  sleep 1
fi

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
