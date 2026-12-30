#!/bin/bash
# Deploys the hub, PiDash, PiDiff and the Status Page to the machine of the remote hub (`pi_ws_remote_url`).
# deploy-all.sh calls it. By hand: deploy-remote.sh [--rollback] [ssh-host]
# The machine comes from the settings; ssh-host is for a machine that ssh knows under another name.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$SCRIPT_DIR")"
cd "$REPO_DIR"

ROLLBACK=0
if [ "${1:-}" = "--rollback" ]; then
  ROLLBACK=1
  shift
fi

HOST="$(node --import tsx development/remote-hub-target.ts host)"
# A rollback with a host also works after a switch back to a local hub.
if [ -z "$HOST" ] && { [ "$ROLLBACK" -eq 0 ] || [ -z "${1:-}" ]; }; then
  echo "The hub runs on this computer: no remote deploy."
  exit 0
fi
HOST="${1:-$HOST}"
case "$HOST" in -*) echo "❌ Not a host name: $HOST" >&2; exit 1 ;; esac

# A linked worktree has a .git file.
if [ "$ROLLBACK" -eq 0 ] && { [ ! -d .git ] || [ "$(git branch --show-current)" != "stage" ]; }; then
  echo "The servers on $HOST were not changed: they are deployed only from the main checkout on branch stage."
  exit 0
fi

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=10 "$HOST")

# Runs remote-servers.mjs there, with the Node of the hub's service: a login without a shell may not find one.
# One at a time, because other computers can deploy to the same machine.
on_hub() {
  # shellcheck disable=SC2016 # expands on the other machine
  "${SSH[@]}" 'node=$(sed -n "s/^ExecStart=\"\([^\"]*\)\".*/\1/p" ~/.pi/run/service/pi-config-hub.service 2>/dev/null | sed "s/%%/%/g; s/[$][$]/$/g"); mkdir -p ~/.pi/run && exec flock ~/.pi/run/stage-servers.lock "${node:-node}" --input-type=module - '"$*" \
    < "$SCRIPT_DIR/remote-servers.mjs"
}

if ! "${SSH[@]}" true; then
  echo "❌ The hub runs on $HOST, but 'ssh $HOST' does not work without a password. The servers there were not changed." >&2
  exit 1
fi

if [ "$ROLLBACK" -eq 1 ]; then
  on_hub rollback
  exit
fi

HASH="$(node --import tsx development/remote-hub-target.ts hash)"
CURRENT="$(on_hub status)"
if [ "$CURRENT" = "$HASH" ]; then
  echo "✅ The servers on $HOST already run this code ($HASH)."
  exit 0
fi

echo "Building the package for the servers on $HOST..."
TMP="$(mktemp -d)"
trap 'rm -rf -- "$TMP"' EXIT
npm pack --pack-destination "$TMP" > "$TMP/pack.log" 2>&1 || {
  tail -20 "$TMP/pack.log" >&2
  echo "❌ The package could not be built. The servers on $HOST were not changed." >&2
  exit 1
}

REMOTE_DIR="$("${SSH[@]}" 'mktemp -d')"
trap 'rm -rf -- "$TMP"; "${SSH[@]}" "rm -rf -- $REMOTE_DIR" || true' EXIT
"${SSH[@]}" "cat > $REMOTE_DIR/package.tgz" < "$(echo "$TMP"/*.tgz)"

echo "Installing it on $HOST and restarting the servers..."
on_hub install "$HASH" "$REMOTE_DIR/package.tgz"
echo "✅ The servers on $HOST run $HASH. Back to the release: development/deploy-remote.sh --rollback"
