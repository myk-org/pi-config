#!/usr/bin/env bash
set -euo pipefail

# 1. Seed writable ~/.gitconfig from read-only seed (never mutate a :ro mount)
if [ -r /opt/gitconfig.seed ]; then
  cp /opt/gitconfig.seed /home/peer/.gitconfig
  chmod 600 /home/peer/.gitconfig
fi
# Ensure safe.directory=* so bind-mounted repos never fail git status/branch checks
git config --global --get-all safe.directory 2>/dev/null | grep -qxF '*' || git config --global --add safe.directory '*'

# 2. Configure global gitignore: keep the read-only mounted host global gitignore when
#    present, otherwise ensure a writable default containing .pi/ and .worktrees/.
if [ -r /opt/gitignore.global ]; then
  if ! git config --global --get core.excludesfile >/dev/null 2>&1; then
    git config --global core.excludesfile /opt/gitignore.global
  fi
else
  GITIGNORE_PATH="/home/peer/.config/git/ignore"
  mkdir -p "$(dirname "$GITIGNORE_PATH")"
  touch "$GITIGNORE_PATH"
  git config --global core.excludesfile "$GITIGNORE_PATH"
  for entry in ".pi/" ".worktrees/"; do
    if ! grep -qxF "$entry" "$GITIGNORE_PATH"; then
      printf '%s\n' "$entry" >> "$GITIGNORE_PATH"
    fi
  done
fi

# Warm git index before Pi starts so initial git status reports branch immediately
git status --porcelain=v1 -b >/dev/null 2>&1 || true

# 3. Configure git HTTPS auth via gh if a GitHub token is provided (zero ~/.ssh, never print token)
if [ -n "${GITHUB_TOKEN:-${GH_TOKEN:-}}" ]; then
  if ! gh auth setup-git >/dev/null 2>&1; then
    echo "[entrypoint] warning: gh auth setup-git returned non-zero (continuing)" >&2
  fi
fi

# 4. Launch Pi in RPC + COMS mode with Node stdin-holder keeping stdin open & draining stdout.
#    No socat: PI_PIDASH_HOST reaches host.containers.internal directly, and when PI_PIDIFF_BRIDGE_SOCK
#    is mounted from the host supervisor, a lightweight Node loopback TCP→UDS proxy forwards
#    127.0.0.1:$PI_PIDIFF_PORT inside the container to the host's 127.0.0.1-only pidiff-server.
exec node -e '
const { spawn } = require("node:child_process");
const net = require("node:net");
const cname = process.env.PI_PEER_CNAME;
const project = process.env.PI_PEER_PROJECT || "default";
if (!cname) {
  process.stderr.write("[entrypoint] PI_PEER_CNAME is required\n");
  process.exit(2);
}
const args = ["--mode", "rpc", "--coms", "--cname", cname, "--project", project];
if (process.env.PI_PEER_PURPOSE) args.push("--purpose", process.env.PI_PEER_PURPOSE);
if (process.env.PI_PEER_SESSION) args.push("--session", process.env.PI_PEER_SESSION);

const bridgeSock = (process.env.PI_PIDIFF_BRIDGE_SOCK || "").trim();
const bridgePort = Number.parseInt((process.env.PI_PIDIFF_PORT || "").trim(), 10);
let bridgeServer = null;
let launched = false;

function launchPi(bridgeFailed = false) {
  if (launched) return;
  launched = true;
  const childEnv = { ...process.env };
  if (bridgeFailed) {
    // Strip broken bridge endpoint vars so Pi does not target an occupied or unbound local port.
    delete childEnv.PI_PIDIFF_PORT;
    delete childEnv.PI_PIDIFF_HOST;
    delete childEnv.PI_PIDIFF_BRIDGE_SOCK;
  }
  const child = spawn("pi", args, { stdio: ["pipe", "pipe", "inherit"], env: childEnv });
  child.stdout.on("data", () => {});
  child.on("error", (err) => {
    process.stderr.write(`[entrypoint] failed to spawn pi: ${err.message}\n`);
    if (bridgeServer) { try { bridgeServer.close(); } catch {} }
    process.exit(1);
  });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      // Close stdin first so Pi runs its graceful EOF shutdown sequence before receiving signal.
      try { child.stdin.end(); } catch {}
      try { child.kill(sig); } catch {}
    });
  }
  child.on("exit", (code, signal) => {
    if (bridgeServer) { try { bridgeServer.close(); } catch {} }
    process.exit(code ?? (signal ? 128 : 0));
  });
}

if (bridgeSock && Number.isInteger(bridgePort) && bridgePort > 0 && bridgePort <= 65535) {
  bridgeServer = net.createServer((localSock) => {
    const uds = net.connect(bridgeSock);
    const done = () => {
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
    process.stderr.write(`[entrypoint] warning: pidiff bridge failed: ${err.message}\n`);
    bridgeServer = null;
    launchPi(true);
  };
  bridgeServer.once("error", onStartupError);
  bridgeServer.listen(bridgePort, "127.0.0.1", () => {
    bridgeServer.off("error", onStartupError);
    bridgeServer.on("error", (err) => {
      process.stderr.write(`[entrypoint] warning: pidiff bridge error: ${err.message}\n`);
    });
    launchPi(false);
  });
} else {
  launchPi(false);
}
'
