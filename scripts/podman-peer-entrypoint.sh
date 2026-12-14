#!/usr/bin/env bash
set -euo pipefail

# Enforce RTK telemetry opt-out inside containerized peers (covers cached images too)
export RTK_TELEMETRY_DISABLED=1

# Reap any background child jobs if signaled during container setup before `exec node`
_cleanup_setup() {
  local code="${1:-143}"
  local pid
  trap - TERM INT
  while IFS= read -r pid; do
    # Non-interactive background jobs ignore SIGINT per POSIX, so always signal TERM.
    [ -n "$pid" ] && kill -TERM "$pid" 2>/dev/null || true
  done < <(jobs -p 2>/dev/null || true)
  exit "$code"
}
trap '_cleanup_setup 143' TERM
trap '_cleanup_setup 130' INT

PEER_HOME="${PI_PEER_HOME:-/home/peer}"
# Isolate git global config strictly to the peer's own home so `git config --global`
# never writes to any inherited host $XDG_CONFIG_HOME/git/config and never fails on
# inherited GIT_CONFIG_GLOBAL=/dev/null.
export HOME="$PEER_HOME"
export XDG_CONFIG_HOME="$PEER_HOME/.config"
unset GIT_CONFIG_GLOBAL GIT_CONFIG_SYSTEM GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS

# Prevent Linux AF_UNIX sun_path > 107 bytes EINVAL (e.g. tsx IPC pipes at
# <TMPDIR>/tsx-<uid>/<pid>.pipe) when an oversized TMPDIR/TEMP/TMP is inherited.
_normalize_tmp_env() {
  local LC_ALL=C
  local max_bytes=70
  local normalized=0
  local var val
  for var in TMPDIR TEMP TMP; do
    val="${!var-}"
    if [ -n "$val" ] && [ "${#val}" -gt "$max_bytes" ]; then
      if [ "$var" = "TMPDIR" ]; then
        export TMPDIR="/tmp"
      else
        unset "$var"
      fi
      normalized=1
    fi
  done
  if [ "$normalized" -eq 1 ] && [ -z "${TMPDIR:-}" ]; then
    export TMPDIR="/tmp"
  fi
}
_normalize_tmp_env
GITCONFIG_SEED="${PI_PEER_GITCONFIG_SEED:-/opt/gitconfig.seed}"
HOST_GITIGNORE="${PI_PEER_GLOBAL_GITIGNORE:-/opt/gitignore.global}"
HOST_QODO_DIR="${PI_PEER_HOST_QODO_DIR:-/opt/host-qodo}"

# Ensure container-local Qodo CLI bin dir is on PATH (covers cached images before rebuild too)
case ":${PATH:-}:" in
  *":$PEER_HOME/.qodo/bin:"*) ;;
  *) export PATH="$PEER_HOME/.qodo/bin${PATH:+:$PATH}" ;;
esac

# 1. Seed writable ~/.gitconfig from read-only seed (never mutate a :ro mount)
if [ -r "$GITCONFIG_SEED" ]; then
  cp "$GITCONFIG_SEED" "$PEER_HOME/.gitconfig"
  chmod 600 "$PEER_HOME/.gitconfig"
fi
# Ensure safe.directory=* so bind-mounted repos never fail git status/branch checks
git config --global --get-all safe.directory 2>/dev/null | grep -qxF '*' || git config --global --add safe.directory '*'

# 2. Configure global gitignore: keep the read-only mounted host global gitignore when
#    present (ensuring missing .pi/ and .worktrees/ container defaults via workspace
#    .git/info/exclude), otherwise ensure a writable default containing .pi/ and .worktrees/.
if [ -r "$HOST_GITIGNORE" ]; then
  if ! git config --global --get core.excludesfile >/dev/null 2>&1; then
    git config --global core.excludesfile "$HOST_GITIGNORE"
  fi
  EXCLUDE_FILE="$(git rev-parse --git-path info/exclude 2>/dev/null || true)"
  if [ -n "$EXCLUDE_FILE" ]; then
    mkdir -p "$(dirname "$EXCLUDE_FILE")"
    touch "$EXCLUDE_FILE"
    for entry in ".pi/" ".worktrees/"; do
      if ! git check-ignore -q --no-index "$entry" 2>/dev/null && ! grep -qxF "$entry" "$EXCLUDE_FILE"; then
        if [ -s "$EXCLUDE_FILE" ] && [ "$(tail -c 1 "$EXCLUDE_FILE" | wc -l)" -eq 0 ]; then
          printf '\n' >> "$EXCLUDE_FILE"
        fi
        printf '%s\n' "$entry" >> "$EXCLUDE_FILE"
      fi
    done
  fi
else
  GITIGNORE_PATH="$PEER_HOME/.config/git/ignore"
  mkdir -p "$(dirname "$GITIGNORE_PATH")"
  touch "$GITIGNORE_PATH"
  git config --global core.excludesfile "$GITIGNORE_PATH"
  for entry in ".pi/" ".worktrees/"; do
    if ! grep -qxF "$entry" "$GITIGNORE_PATH"; then
      printf '%s\n' "$entry" >> "$GITIGNORE_PATH"
    fi
  done
fi

# 2b. Seed writable container-local ~/.qodo from read-only /opt/host-qodo when mounted
#     so qodo can write lockfiles/checkpoints locally without mutating host ~/.qodo,
#     and generate a container-local bin/qodo wrapper avoiding hardcoded host home paths.
is_safe_qodo_rel_path() {
  case "${1:-}" in
    ""|/*|*\\*|.|..|*/.|*/..|./*|../*|*/./*|*/../*) return 1 ;;
    *) return 0 ;;
  esac
}

if [ -d "$HOST_QODO_DIR" ]; then
  export QODO_HOME="${QODO_HOME:-$PEER_HOME/.qodo}"
  mkdir -p "$PEER_HOME/.qodo/bin"
  chmod 700 "$PEER_HOME/.qodo"
  for qodo_file in auth.key config.json device.id catalog.json public-skills.json cli-managed-skills.json update-base-url; do
    if [ -f "$HOST_QODO_DIR/$qodo_file" ] && [ -r "$HOST_QODO_DIR/$qodo_file" ]; then
      rm -f "$PEER_HOME/.qodo/$qodo_file"
      if [ "$qodo_file" = "auth.key" ]; then
        (umask 077 && cp -L "$HOST_QODO_DIR/$qodo_file" "$PEER_HOME/.qodo/$qodo_file")
        chmod 600 "$PEER_HOME/.qodo/$qodo_file"
      else
        cp -L "$HOST_QODO_DIR/$qodo_file" "$PEER_HOME/.qodo/$qodo_file"
        chmod 644 "$PEER_HOME/.qodo/$qodo_file"
      fi
    fi
  done
  if [ -e "$HOST_QODO_DIR/libexec" ]; then
    rm -rf "$PEER_HOME/.qodo/libexec"
    ln -s "$HOST_QODO_DIR/libexec" "$PEER_HOME/.qodo/libexec"
  fi
  QODO_MJS_REL="bin/qodo.mjs"
  if is_safe_qodo_rel_path "${PI_PEER_HOST_QODO_MJS_REL:-}"; then
    QODO_MJS_REL="$PI_PEER_HOST_QODO_MJS_REL"
  fi
  QODO_BIN_REL="bin/qodo"
  if is_safe_qodo_rel_path "${PI_PEER_HOST_QODO_BIN_REL:-}"; then
    QODO_BIN_REL="$PI_PEER_HOST_QODO_BIN_REL"
  fi
  if [ -f "$HOST_QODO_DIR/$QODO_MJS_REL" ] && [ -r "$HOST_QODO_DIR/$QODO_MJS_REL" ]; then
    rm -f "$PEER_HOME/.qodo/bin/qodo.mjs" "$PEER_HOME/.qodo/bin/qodo"
    ln -s "$HOST_QODO_DIR/$QODO_MJS_REL" "$PEER_HOME/.qodo/bin/qodo.mjs"
    printf '#!/bin/sh\nexport QODO_HOME="${QODO_HOME:-$HOME/.qodo}"\nexec node "$HOME/.qodo/bin/qodo.mjs" "$@"\n' > "$PEER_HOME/.qodo/bin/qodo"
    chmod 755 "$PEER_HOME/.qodo/bin/qodo"
  elif [ -f "$HOST_QODO_DIR/$QODO_BIN_REL" ] && [ -r "$HOST_QODO_DIR/$QODO_BIN_REL" ]; then
    rm -f "$PEER_HOME/.qodo/bin/qodo" "$PEER_HOME/.qodo/bin/qodo.mjs"
    ln -s "$HOST_QODO_DIR/$QODO_BIN_REL" "$PEER_HOME/.qodo/bin/qodo"
  fi
fi

# 2c. Auto-install the repo's pre-commit hook on fresh Podman clones (which never copy .git/hooks/)
#     when .pre-commit-config.yaml exists, core.hooksPath is unset, and no pre-commit hook exists yet.
#     Runs via background+wait so TERM/INT traps stay responsive; never aborts startup on failure.
if git rev-parse --git-dir >/dev/null 2>&1; then
  REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  PRE_COMMIT_HOOK="$(git rev-parse --git-path hooks/pre-commit 2>/dev/null || true)"
  if [ -n "$REPO_ROOT" ] \
    && [ -f "$REPO_ROOT/.pre-commit-config.yaml" ] \
    && ! git config --get core.hooksPath >/dev/null 2>&1 \
    && [ -n "$PRE_COMMIT_HOOK" ] \
    && [ ! -e "$PRE_COMMIT_HOOK" ] \
    && [ ! -L "$PRE_COMMIT_HOOK" ]; then
    HOOK_MGR=""
    if command -v prek >/dev/null 2>&1; then
      HOOK_MGR="prek"
    elif command -v pre-commit >/dev/null 2>&1; then
      HOOK_MGR="pre-commit"
    fi
    if [ -n "$HOOK_MGR" ]; then
      (cd "$REPO_ROOT" && exec "$HOOK_MGR" install >/dev/null 2>&1) &
      if ! wait "$!"; then
        echo "[entrypoint] warning: $HOOK_MGR install returned non-zero (continuing)" >&2
      fi
    fi
  fi
fi

# Warm git index before Pi starts so initial git status reports branch immediately
# Run via background+wait so TERM/INT traps interrupt setup immediately and reap the child job.
git status --porcelain=v1 -b >/dev/null 2>&1 &
wait "$!" || true

# Allow behavioral unit tests to exercise git/qodo setup without invoking gh/pi.
if [ "${PI_PEER_ENTRYPOINT_SETUP_ONLY:-}" = "1" ]; then
  exit 0
fi

# 3. Configure git HTTPS auth via gh if a GitHub token is provided (zero ~/.ssh, never print token)
if [ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]; then
  gh auth setup-git >/dev/null 2>&1 &
  if ! wait "$!"; then
    echo "[entrypoint] warning: gh auth setup-git returned non-zero (continuing)" >&2
  fi
fi

# 4. Launch Pi in RPC + COMS mode with Node stdin-holder keeping stdin open & draining stdout.
#    No socat: when PI_PIDASH_BRIDGE_SOCK and/or PI_PIDIFF_BRIDGE_SOCK are mounted from the host
#    supervisor, lightweight Node loopback TCP→UDS proxies forward 127.0.0.1:$PI_PIDASH_PORT and
#    127.0.0.1:$PI_PIDIFF_PORT inside the container to the host daemons regardless of host bind IP.
#    Pi is spawned in its own process group (`detached: true`) so SIGTERM/SIGINT and exit teardown
#    reap detached child/grandchild process groups cleanly (escalating to SIGKILL after grace window).
exec node -e '
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const cname = process.env.PI_PEER_CNAME;
const project = process.env.PI_PEER_PROJECT || "default";
if (!cname) {
  process.stderr.write("[entrypoint] PI_PEER_CNAME is required\n");
  process.exit(2);
}
const args = ["--mode", "rpc", "--coms", "--cname", cname, "--project", project];
// Keep PI_PEER_PURPOSE in childEnv (read by coms-wrapper.ts) rather than --purpose on Pi CLI argv
// so leading-dash purpose strings like "--model" never trip the upstream Pi CLI flag parser.
if (process.env.PI_PEER_SESSION) args.push("--session", process.env.PI_PEER_SESSION);
const isValidModelToken = (v) =>
  typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f\s]/.test(v) && !v.startsWith("-");
if (Boolean(process.env.PI_PEER_PROVIDER) !== Boolean(process.env.PI_PEER_MODEL)) {
  process.stderr.write("[entrypoint] PI_PEER_PROVIDER and PI_PEER_MODEL must be set together\n");
  process.exit(2);
}
if (process.env.PI_PEER_PROVIDER) {
  if (!isValidModelToken(process.env.PI_PEER_PROVIDER)) {
    process.stderr.write("[entrypoint] invalid PI_PEER_PROVIDER\n");
    process.exit(2);
  }
  args.push("--provider", process.env.PI_PEER_PROVIDER);
}
if (process.env.PI_PEER_MODEL) {
  if (!isValidModelToken(process.env.PI_PEER_MODEL)) {
    process.stderr.write("[entrypoint] invalid PI_PEER_MODEL\n");
    process.exit(2);
  }
  args.push("--model", process.env.PI_PEER_MODEL);
}

function parseReapGraceMs(raw) {
  const trimmed = String(raw || "").trim();
  if (!/^\d+$/.test(trimmed)) return 3000;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 50 && parsed <= 15000 ? parsed : 3000;
}
function parseScanIntervalMs(raw) {
  const trimmed = String(raw || "").trim();
  if (!/^\d+$/.test(trimmed)) return 500;
  const parsed = Number.parseInt(trimmed, 10);
  return parsed >= 25 && parsed <= 5000 ? parsed : 500;
}
const REAP_GRACE_MS = parseReapGraceMs(process.env.PI_PEER_REAP_GRACE_MS);
const DESCENDANT_SCAN_MS = parseScanIntervalMs(process.env.PI_PEER_DESCENDANT_SCAN_MS);
const REAP_POLL_MS = 25;

const bridgeSpecs = [
  {
    name: "pidash",
    sock: (process.env.PI_PIDASH_BRIDGE_SOCK || "").trim(),
    port: Number.parseInt((process.env.PI_PIDASH_PORT || "").trim(), 10),
    stripEnvKeys: ["PI_PIDASH_PORT", "PI_PIDASH_HOST", "PI_PIDASH_BRIDGE_SOCK"],
  },
  {
    name: "pidiff",
    sock: (process.env.PI_PIDIFF_BRIDGE_SOCK || "").trim(),
    port: Number.parseInt((process.env.PI_PIDIFF_PORT || "").trim(), 10),
    stripEnvKeys: ["PI_PIDIFF_PORT", "PI_PIDIFF_HOST", "PI_PIDIFF_BRIDGE_SOCK"],
  },
];
const bridgeServers = [];
const activeBridgeSockets = new Set();
const failedBridgeEnvKeys = new Set();
let launched = false;
let child = null;
let childPid = 0;
let shutdownSignal = null;
let shutdownDeadline = 0;
let exiting = false;
let escalationTimer = null;
let scanTimer = null;
// Map<pid, starttime> prevents signaling recycled PIDs across long peer lifetimes.
const trackedDescendants = new Map();

function closeAllBridges() {
  for (const sock of activeBridgeSockets) {
    try { sock.destroy(); } catch {}
  }
  activeBridgeSockets.clear();
  while (bridgeServers.length > 0) {
    const srv = bridgeServers.pop();
    try { srv.close(); } catch {}
  }
}

function readProcStat(pid) {
  if (pid <= 1 || pid === process.pid) return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const rest = stat.slice(closeIdx + 2).split(" ");
    const state = rest[0] || "";
    const ppid = Number(rest[1]);
    const starttime = rest[19] || "";
    if (!Number.isInteger(ppid) || ppid < 0 || !starttime) return null;
    return { state, ppid, starttime };
  } catch {
    return null;
  }
}

function refreshDescendants() {
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return;
  }
  const statByPid = new Map();
  const childrenByParent = new Map();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const info = readProcStat(pid);
    if (!info) continue;
    statByPid.set(pid, info);
    if (info.ppid > 0) {
      let list = childrenByParent.get(info.ppid);
      if (!list) {
        list = [];
        childrenByParent.set(info.ppid, list);
      }
      list.push(pid);
    }
  }
  // Prune exited, zombie, or PID-recycled entries before walking live descendants.
  for (const [pid, expectedStart] of trackedDescendants) {
    const cur = statByPid.get(pid);
    if (!cur || cur.state === "Z" || cur.starttime !== expectedStart) {
      trackedDescendants.delete(pid);
    }
  }
  const roots = [];
  if (childPid > 1) roots.push(childPid);
  for (const pid of trackedDescendants.keys()) roots.push(pid);
  const seen = new Set(roots);
  const stack = [];
  for (const root of roots) {
    const kids = childrenByParent.get(root);
    if (kids) stack.push(...kids);
  }
  while (stack.length > 0) {
    const p = stack.pop();
    if (seen.has(p) || p <= 1 || p === process.pid) continue;
    seen.add(p);
    const info = statByPid.get(p);
    if (info && info.state !== "Z") {
      trackedDescendants.set(p, info.starttime);
    }
    const kids = childrenByParent.get(p);
    if (kids) stack.push(...kids);
  }
}

function isTrackedPidAlive(pid, expectedStart) {
  if (pid <= 1 || pid === process.pid) return false;
  const info = readProcStat(pid);
  if (info) {
    if (info.state === "Z" || info.starttime !== expectedStart) return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function isPgrpAlive(pgid) {
  if (pgid <= 1 || pgid === process.pid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function anySurvivorsAlive() {
  if (isPgrpAlive(childPid)) return true;
  for (const [p, expectedStart] of trackedDescendants) {
    if (isTrackedPidAlive(p, expectedStart)) return true;
  }
  return false;
}

function signalTree(sig) {
  if (childPid > 1 && childPid !== process.pid) {
    try { process.kill(-childPid, sig); } catch {}
  }
  for (const [p, expectedStart] of trackedDescendants) {
    if (p > 1 && p !== process.pid && isTrackedPidAlive(p, expectedStart)) {
      try { process.kill(p, sig); } catch {}
    }
  }
  if (child && child.exitCode === null && child.signalCode === null) {
    try { child.kill(sig); } catch {}
  }
}

function reapRemainingAndExit(exitCode) {
  if (exiting) return;
  exiting = true;
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
  if (escalationTimer) {
    clearTimeout(escalationTimer);
    escalationTimer = null;
  }
  closeAllBridges();
  refreshDescendants();
  if (!anySurvivorsAlive()) {
    process.exit(exitCode);
    return;
  }
  const now = Date.now();
  const deadline = shutdownDeadline > 0 ? Math.min(shutdownDeadline, now + REAP_GRACE_MS) : now + REAP_GRACE_MS;
  if (now >= deadline) {
    signalTree("SIGKILL");
    setTimeout(() => process.exit(exitCode), REAP_POLL_MS);
    return;
  }
  signalTree("SIGTERM");
  const poll = () => {
    refreshDescendants();
    if (!anySurvivorsAlive()) {
      process.exit(exitCode);
      return;
    }
    if (Date.now() >= deadline) {
      signalTree("SIGKILL");
      setTimeout(() => process.exit(exitCode), REAP_POLL_MS);
      return;
    }
    setTimeout(poll, REAP_POLL_MS);
  };
  setTimeout(poll, REAP_POLL_MS);
}

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (shutdownSignal) return;
    shutdownSignal = sig;
    shutdownDeadline = Date.now() + REAP_GRACE_MS;
    if (!child) {
      closeAllBridges();
      process.exit(sig === "SIGINT" ? 130 : 143);
      return;
    }
    refreshDescendants();
    // Close stdin first so Pi runs its graceful EOF shutdown sequence before receiving signal.
    try { child.stdin.end(); } catch {}
    signalTree(sig);
    escalationTimer = setTimeout(() => {
      escalationTimer = null;
      refreshDescendants();
      signalTree("SIGKILL");
    }, REAP_GRACE_MS);
  });
}

function launchPi() {
  if (launched || shutdownSignal) return;
  launched = true;
  const childEnv = { ...process.env, RTK_TELEMETRY_DISABLED: "1" };
  // Strip any bridge endpoint vars whose loopback proxy failed to bind so Pi never targets an occupied/unbound port.
  for (const key of failedBridgeEnvKeys) {
    delete childEnv[key];
  }
  child = spawn("pi", args, { stdio: ["pipe", "pipe", "inherit"], env: childEnv, detached: true });
  childPid = typeof child.pid === "number" ? child.pid : 0;
  if (childPid > 1) {
    scanTimer = setInterval(refreshDescendants, DESCENDANT_SCAN_MS);
    if (typeof scanTimer.unref === "function") scanTimer.unref();
  }
  child.stdout.on("data", () => {});
  child.on("error", (err) => {
    process.stderr.write(`[entrypoint] failed to spawn pi: ${err.message}\n`);
    reapRemainingAndExit(1);
  });
  child.on("exit", (code, signal) => {
    const exitCode = code ?? (signal ? 128 : 0);
    reapRemainingAndExit(exitCode);
  });
}

function startLoopbackBridge(spec) {
  if (!spec.sock || !Number.isInteger(spec.port) || spec.port <= 0 || spec.port > 65535) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const srv = net.createServer((localSock) => {
      const uds = net.connect(spec.sock);
      activeBridgeSockets.add(localSock);
      activeBridgeSockets.add(uds);
      const done = () => {
        activeBridgeSockets.delete(localSock);
        activeBridgeSockets.delete(uds);
        if (!localSock.destroyed) localSock.destroy();
        if (!uds.destroyed) uds.destroy();
      };
      localSock.on("error", done);
      uds.on("error", done);
      localSock.on("close", done);
      uds.on("close", done);
      localSock.pipe(uds);
      uds.pipe(localSock);
    });
    const onStartupError = (err) => {
      process.stderr.write(`[entrypoint] warning: ${spec.name} bridge failed: ${err.message}\n`);
      for (const key of spec.stripEnvKeys) failedBridgeEnvKeys.add(key);
      try { srv.close(); } catch {}
      finish();
    };
    srv.once("error", onStartupError);
    srv.listen(spec.port, "127.0.0.1", () => {
      srv.off("error", onStartupError);
      if (shutdownSignal || exiting) {
        try { srv.close(); } catch {}
        finish();
        return;
      }
      bridgeServers.push(srv);
      srv.on("error", (err) => {
        process.stderr.write(`[entrypoint] warning: ${spec.name} bridge error: ${err.message}\n`);
      });
      finish();
    });
  });
}

Promise.all(bridgeSpecs.map(startLoopbackBridge)).then(() => {
  launchPi();
});
'
