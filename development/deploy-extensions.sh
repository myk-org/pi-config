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

# Restart the host statuspage_server.py so it serves the freshly deployed
# sources. Called BEFORE the reload-flag block so it also fires when
# deploy-all.sh invokes us mid-sequence with RELOAD_FLAG_DEFERRED=1.
#
# Discovery and matching live in the inline Python helper below, run via
# `uv run --no-project python3` (never bare python3; --no-project so any cwd
# works without touching a local .venv). Linux reads /proc directly — no `ps`
# needed, which fixes minimal CI containers — and `ps` is only a fallback for
# non-Linux hosts like macOS. A process matches when its argv script is the
# deployed package's statuspage_server.py AND its effective --lockfile is the
# host lockfile (~/.pi/statuspage-server.lock, literal or resolved); the
# default lockfile is resolved against the process's own $HOME from
# /proc/<pid>/environ, so a stale lockfile pid is never trusted. Foreign
# --lockfile (sandboxes/containers) and --no-lockfile servers are left alone.
# Matched servers are SIGTERM'd, waited on, and SIGKILL'd if stubborn — the
# deploy FAILS (exit 1) rather than falsely reporting success while a dead
# daemon still owns the port — then the primary one is respawned: through its
# user service when that ran it (`/pi-service on`), otherwise directly.
# With no match the helper exits 0 silently: no daemon is started from nothing.
restart_host_statuspage() {
  local STATUSPAGE_SCRIPT STATUSPAGE_SCRIPT_RAW HOST_LOCKFILE RESOLVED_HOST_LOCKFILE
  STATUSPAGE_SCRIPT="$RESOLVED_PKG_DIR/scripts/statuspage/statuspage_server.py"
  STATUSPAGE_SCRIPT_RAW="$PI_PKG_DIR/scripts/statuspage/statuspage_server.py"
  HOST_LOCKFILE="$HOME/.pi/statuspage-server.lock"
  # Match the server side: statuspage_server.py resolve()s the lockfile path,
  # so a symlinked ~/.pi needs the resolved form too.
  if [ -d "$HOME/.pi" ]; then
    RESOLVED_HOST_LOCKFILE="$(cd "$HOME/.pi" && pwd -P)/statuspage-server.lock"
  elif [ -d "$HOME" ]; then
    RESOLVED_HOST_LOCKFILE="$(cd "$HOME" && pwd -P)/.pi/statuspage-server.lock"
  else
    RESOLVED_HOST_LOCKFILE="$HOST_LOCKFILE"
  fi
  echo "Restarting statuspage_server.py for $PI_PKG_DIR..."
  uv run --no-project python3 - \
    "$STATUSPAGE_SCRIPT" "$STATUSPAGE_SCRIPT_RAW" \
    "$HOST_LOCKFILE" "$RESOLVED_HOST_LOCKFILE" "$HOME" "$$" <<'PYEOF'
import http.client
import json
import os
import re
import signal
import stat as stat_mod
import subprocess
import sys
import time
from pathlib import Path

target_script = sys.argv[1]
target_script_raw = sys.argv[2]
host_lockfile = sys.argv[3]
resolved_host_lockfile = sys.argv[4]
host_home = sys.argv[5]
parent_shell_pid = int(sys.argv[6])


def norm_lock_path(p):
    # Match Path(p).resolve() (resolves directory symlinks BEFORE collapsing
    # '..') while refusing to dereference a symlink at the lockfile leaf itself,
    # staying consistent with read_host_lock() and extensions/statuspage.
    if os.path.islink(p):
        return None
    return os.path.realpath(p)


my_uid = os.getuid()
use_proc = Path("/proc").is_dir() and os.environ.get("PI_DEPLOY_FORCE_PS_FALLBACK") != "1"
_norm_host_lock = norm_lock_path(host_lockfile)
host_locks = {host_lockfile, resolved_host_lockfile}
if _norm_host_lock is not None:
    host_locks.add(_norm_host_lock)
skip_pids = {os.getpid(), os.getppid(), parent_shell_pid}

PY_EXE = re.compile(r"(^|/)python(\d+(\.\d+)*)?$")
# Value-taking long options of statuspage_server.py; unambiguous argparse
# abbreviations (allow_abbrev=True) of these consume the next token too.
VALUE_OPTS = (
    "--port", "--bind", "--out", "--out-dir", "--repo-dir", "--repo-path",
    "--registry", "--register", "--config", "--watch-interval", "--debounce",
    "--refresh-interval-minutes",
)


def proc_start_id(pid):
    # Return a process-incarnation token (kernel starttime ticks on Linux,
    # ps lstart on non-/proc) or None when the process has exited / is a zombie.
    if use_proc:
        try:
            st = os.stat(f"/proc/{pid}")
            if st.st_uid != my_uid:
                return None
            stat_raw = Path(f"/proc/{pid}/stat").read_bytes()
        except OSError:
            return None
        rp = stat_raw.rfind(b")")
        if rp == -1:
            return None
        fields = stat_raw[rp + 2:].split()
        if len(fields) <= 19 or fields[0] in (b"Z", b"X"):
            return None
        return fields[19].decode("ascii", "ignore") or None
    try:
        res = subprocess.run(
            ["ps", "-o", "lstart=", "-p", str(pid)],
            capture_output=True, text=True,
        )
    except OSError:
        return None
    val = res.stdout.strip()
    return val if res.returncode == 0 and val else None


def pid_still_same(pid, expected_start):
    if expected_start is None:
        return False
    cur = proc_start_id(pid)
    return cur is not None and cur == expected_start


def read_host_lock():
    try:
        st = os.lstat(host_lockfile)
        if not stat_mod.S_ISREG(st.st_mode) or st.st_uid != my_uid:
            return None
        with open(host_lockfile, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def health_probe_confirms(pid, lock):
    # Direct HTTPConnection bypasses HTTP_PROXY/ALL_PROXY and never follows
    # redirects, preventing proxied deploys from missing a live local daemon.
    try:
        port = int(lock["port"])
    except (KeyError, TypeError, ValueError):
        return False
    if port <= 0 or port > 65535:
        return False
    bind = str(lock.get("bind") or "127.0.0.1").strip()
    if bind == "0.0.0.0":
        connect_host = "127.0.0.1"
    elif bind in ("::", "::0", "[::]"):
        connect_host = "::1"
    else:
        connect_host = bind.strip("[]")
    conn = None
    try:
        conn = http.client.HTTPConnection(connect_host, port, timeout=1.0)
        conn.request("GET", "/api/health")
        resp = conn.getresponse()
        if resp.status != 200:
            return False
        body = json.loads(resp.read(16384).decode("utf-8", "replace"))
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass
    return (
        isinstance(body, dict)
        and body.get("service") == "statuspage"
        and body.get("status") == "ok"
        and body.get("pid") == pid
    )


def owns_host_lockfile(pid, proc_home, proc_cwd, lockfile_val):
    # Stay consistent with read_host_lock() and extensions/statuspage: never
    # treat a symlink at the host lockfile leaf itself as a valid host lock.
    if os.path.islink(host_lockfile):
        return False
    # Explicit non-tilde value: match only the host lockfile paths, absolute
    # or relative to the process's cwd.
    if lockfile_val and not lockfile_val.startswith("~"):
        if os.path.isabs(lockfile_val):
            cand = norm_lock_path(lockfile_val)
            return cand is not None and (lockfile_val in host_locks or cand in host_locks)
        if proc_cwd:
            cand = norm_lock_path(os.path.join(proc_cwd, lockfile_val))
            return cand is not None and cand in host_locks
        return False
    if lockfile_val.startswith("~") and lockfile_val != "~" \
            and not lockfile_val.startswith("~/"):
        return False  # ~otheruser/... — never the host lockfile
    # Default lockfile or a ~/... path: expand against the process's own HOME
    # — never trust a stale lockfile pid when environ is readable.
    if proc_home is not None:
        if lockfile_val == "~":
            eff = proc_home
        elif lockfile_val.startswith("~/"):
            eff = os.path.join(proc_home, lockfile_val[2:])
        else:
            eff = os.path.join(proc_home, ".pi", "statuspage-server.lock")
        cand = norm_lock_path(eff)
        return cand is not None and (eff in host_locks or cand in host_locks)
    lock = read_host_lock()
    return (
        lock is not None
        and lock.get("pid") == pid
        and health_probe_confirms(pid, lock)
    )


def iter_procs():
    if use_proc:
        with os.scandir("/proc") as entries:
            for entry in entries:
                if not entry.name.isdigit():
                    continue
                pid = int(entry.name)
                if pid in skip_pids:
                    continue
                try:
                    if entry.stat().st_uid != my_uid:
                        continue
                except OSError:
                    continue
                start_id = proc_start_id(pid)
                if start_id is None:
                    continue
                try:
                    raw = Path(entry.path, "cmdline").read_bytes()
                except OSError:
                    continue
                # NUL split keeps spaces in paths and lockfiles verbatim.
                argv = [a.decode("utf-8", "surrogateescape")
                        for a in raw.split(b"\x00")]
                if argv and argv[-1] == "":
                    argv.pop()  # trailing NUL
                if not argv:
                    continue
                env = None
                try:
                    eraw = Path(entry.path, "environ").read_bytes()
                    env = {}
                    for kv in eraw.split(b"\x00"):
                        if b"=" in kv:
                            k, _, v = kv.partition(b"=")
                            env[k.decode("utf-8", "surrogateescape")] = v.decode(
                                "utf-8", "surrogateescape")
                except OSError:
                    pass
                try:
                    cwd = os.readlink(Path(entry.path, "cwd"))
                except OSError:
                    cwd = None
                yield pid, start_id, argv, env, cwd, None
        return
    # Non-/proc fallback (e.g. macOS): restrict to current UID via ps.
    try:
        out = subprocess.run(
            ["ps", "-ww", "-eo", "uid=,pid=,args="],
            capture_output=True, text=True,
        ).stdout
    except OSError:
        return
    for line in out.splitlines():
        m = re.match(r"\s*(\d+)\s+(\d+)\s+(.+)$", line)
        if not m:
            continue
        uid, pid, raw_args = int(m.group(1)), int(m.group(2)), m.group(3)
        if uid != my_uid or pid in skip_pids:
            continue
        start_id = proc_start_id(pid)
        if start_id is None:
            continue
        yield pid, start_id, None, None, None, raw_args


def split_script_args(argv):
    # exe must be a python interpreter; first plain token is the script.
    if not PY_EXE.search(argv[0]):
        return None
    i = 1
    while i < len(argv):
        tok = argv[i]
        if tok in ("-c", "-m") or tok.startswith("-c") or tok.startswith("-m"):
            return None  # inline code / -m module — never a script run
        if tok in ("-W", "-X", "--check-hash-based-pycs"):
            i += 2  # flag plus its value
            continue
        if tok.startswith("-"):
            i += 1
            continue
        return tok, argv[1:i], argv[i + 1:]
    return None


def split_script_args_from_ps(raw_args):
    # Space-safe script matcher for flattened ps text: strip exe and python
    # flags, then match target_script / target_script_raw at a token boundary.
    rest = raw_args.lstrip()
    m = re.match(r"(\S+)(?:\s+(.*))?$", rest)
    if not m or not PY_EXE.search(m.group(1)):
        return None
    exe, rest = m.group(1), (m.group(2) or "").lstrip()
    while rest:
        m = re.match(r"(\S+)(?:\s+(.*))?$", rest)
        if not m:
            return None
        tok, tail = m.group(1), (m.group(2) or "").lstrip()
        if tok in ("-c", "-m") or tok.startswith("-c") or tok.startswith("-m"):
            return None
        if tok in ("-W", "-X", "--check-hash-based-pycs"):
            m2 = re.match(r"\S+(?:\s+(.*))?$", tail)
            rest = (m2.group(1) or "").lstrip() if m2 else ""
            continue
        if tok.startswith("-"):
            rest = tail
            continue
        for cand in (target_script, target_script_raw):
            if rest == cand or (rest.startswith(cand) and rest[len(cand):len(cand) + 1].isspace()):
                after = rest[len(cand):].strip()
                return exe, cand, after.split() if after else []
        return None
    return None


def parse_lockfile_flag(script_args, from_ps=False):
    # Left-to-right argparse-compatible scan: last --lockfile wins, stop at
    # --. Abbreviations follow allow_abbrev=True (--l..--lockfile,
    # --no-l..--no-lockfile). On non-/proc ps fallback, any trailing non-flag
    # token after --lockfile belongs to a spaced filename (statuspage_server.py
    # takes no positional args), preventing "<hostLock> extra" false matches.
    has_lockfile = False
    lockfile_val = ""
    no_lockfile = False
    i = 0
    n = len(script_args)
    while i < n:
        arg = script_args[i]
        if arg == "--":
            break
        if not arg.startswith("--"):
            i += 1
            continue
        if "=" in arg:
            opt, eq_val = arg.split("=", 1)
            has_eq = True
        else:
            opt, eq_val = arg, ""
            has_eq = False
        if not opt.startswith("--l") and not opt.startswith("--no-"):
            if any(full.startswith(opt) for full in VALUE_OPTS):
                if not has_eq:
                    i += 1  # consume the separate value token
            i += 1
            continue
        if not has_eq and len(opt) >= 6 and "--no-lockfile".startswith(opt):
            no_lockfile = True
        elif len(opt) >= 3 and "--lockfile".startswith(opt):
            has_lockfile = True
            if has_eq:
                lockfile_val = eq_val
            elif i + 1 < n:
                lockfile_val = script_args[i + 1]
                i += 1
            else:
                lockfile_val = ""
            if from_ps:
                while i + 1 < n and not script_args[i + 1].startswith("-"):
                    i += 1
                    lockfile_val = f"{lockfile_val} {script_args[i]}"
        i += 1
    return has_lockfile, lockfile_val, no_lockfile


matches = []
for pid, start_id, argv, env, cwd, raw_args in iter_procs():
    if argv is not None:
        parts = split_script_args(argv)
        if parts is None:
            continue
        script, pre_flags, script_args = parts
        if script not in (target_script, target_script_raw):
            continue
        exe = argv[0]
    else:
        ps_parts = split_script_args_from_ps(raw_args)
        if ps_parts is None:
            continue
        exe, script, script_args = ps_parts
        pre_flags = []
    has_lockfile, lockfile_val, no_lockfile = parse_lockfile_flag(
        script_args, from_ps=not use_proc
    )
    if no_lockfile:
        continue
    proc_home = env.get("HOME") if env else None
    if not owns_host_lockfile(
        pid, proc_home, cwd, lockfile_val if has_lockfile else ""
    ):
        continue
    matches.append({
        "pid": pid,
        "start_id": start_id,
        "exe": exe,
        "pre_flags": pre_flags,
        "script_args": script_args,
        "env": env,
        "cwd": cwd,
    })

if not matches:
    sys.exit(0)  # nothing was running — do not start a daemon from nothing

host_lock = read_host_lock()
host_lock_pid = host_lock.get("pid") if host_lock else None
primary = next((m for m in matches if m["pid"] == host_lock_pid), matches[0])


def service_output(*args):
    try:
        res = subprocess.run(args, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired) as err:
        return False, str(err)
    return res.returncode == 0, (res.stdout if res.returncode == 0 else res.stderr).strip()


def unit_is_usable(unit_file):
    # An update can move Node, jiti or the launcher; the service cannot start then.
    parts = re.findall(r'"(/[^"]*)"|<string>(/[^<]*)</string>', unit_file.read_text(encoding="utf-8"))
    missing = [p for p in (a or b for a, b in parts[:3]) if not os.path.exists(p)]
    if missing:
        print(
            f"warning: the statuspage service needs {missing[0]}, which is gone; starting the server "
            "without its service. Run /pi-service on inside Pi",
            file=sys.stderr,
        )
    return not missing


# The unit of extensions/shared/user-service.ts. The service manager must start
# the server again itself, or it shows the service as stopped.
service_start = None
if sys.platform == "darwin":
    service_label = "org.myk-org.pi-config.statuspage"
    unit_file = Path(host_home, "Library", "LaunchAgents", f"{service_label}.plist")
    if unit_file.exists():
        service_target = f"gui/{my_uid}/{service_label}"
        pid_match = re.search(r"\bpid = (\d+)", service_output("launchctl", "print", service_target)[1])
        if pid_match and int(pid_match.group(1)) == primary["pid"] and unit_is_usable(unit_file):
            service_start = ("launchctl", "kickstart", service_target)
else:
    service_unit = "pi-config-statuspage.service"
    unit_file = Path(host_home, ".pi", "run", "service", service_unit)
    if unit_file.exists():
        main_pid = service_output("systemctl", "--user", "show", "--property=MainPID", "--value", service_unit)[1]
        if main_pid == str(primary["pid"]) and unit_is_usable(unit_file):
            service_start = ("systemctl", "--user", "start", service_unit)


def service_ended_cleanly():
    if sys.platform == "darwin":
        state = service_output("launchctl", "print", service_target)[1]
        return "state = running" not in state and re.search(r"last exit code = 0\b", state) is not None
    state = service_output(
        "systemctl", "--user", "show", "--property=ActiveState", "--property=ExecMainStatus", service_unit
    )[1]
    return "ActiveState=inactive" in state and "ExecMainStatus=0" in state


def ps_args_are_canonical_hub(script_args):
    # On non-/proc (macOS) flattened ps output cannot reliably separate spaced
    # paths from flags. Only auto-restart when every option token belongs
    # strictly to the canonical lockfile-recoverable hub flags (--hub, --port,
    # --bind, --lockfile, --repo-dir, --repo-path); bail out safely without
    # stopping the live hub if any custom flag (--registry, --no-watch,
    # --skip-qodo, --refresh-interval-minutes, etc.) or flag-like text appears.
    canonical_opts = (
        "--hub", "--port", "--bind", "--lockfile", "--repo-dir", "--repo-path",
    )
    for arg in script_args:
        if arg == "--":
            return False
        if not arg.startswith("-"):
            continue
        opt = arg.partition("=")[0]
        if not opt.startswith("--") or len(opt) < 3:
            return False
        if not any(full.startswith(opt) for full in canonical_opts):
            return False
        if opt.startswith("--r") and not (
            len(opt) >= 5 and ("--repo-dir".startswith(opt) or "--repo-path".startswith(opt))
        ):
            return False
    return True


# On Linux (/proc) we have exact argv, cwd, and env and can replay them
# verbatim. On non-/proc hosts (macOS) flattened ps output is lossy, so only
# auto-restart canonical default-registry hubs reconstructed from the verified
# host lockfile; leave custom-flag/non-hub daemons running with a warning.
if service_start:
    cmd = None
elif use_proc:
    cmd = [primary["exe"], *primary["pre_flags"], target_script,
           *primary["script_args"]]
    cwd = primary["cwd"] if primary["cwd"] and os.path.isdir(primary["cwd"]) else host_home
    env = primary["env"] if primary["env"] is not None else os.environ.copy()
else:
    if (
        host_lock is None
        or not host_lock.get("hub")
        or not all(ps_args_are_canonical_hub(m["script_args"]) for m in matches)
        or not health_probe_confirms(primary["pid"], host_lock)
    ):
        print(
            "warning: cannot safely reconstruct custom/non-hub statuspage_server.py "
            "launch settings without /proc; restart manually or run /statuspage restart",
            file=sys.stderr,
        )
        sys.exit(0)
    cmd = [
        sys.executable,
        target_script,
        "--hub",
        "--port", str(int(host_lock["port"])),
        "--bind", str(host_lock.get("bind") or "127.0.0.1"),
        "--lockfile", host_lockfile,
    ]
    cwd = host_home
    env = os.environ.copy()

targets = []
for m in matches:
    pid, start_id = m["pid"], m["start_id"]
    if not pid_still_same(pid, start_id):
        continue
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        continue
    except PermissionError:
        pass  # still watch it: never respawn against a server we cannot stop
    targets.append((pid, start_id))

if not targets:
    sys.exit(0)  # all matched processes already exited before we signaled them


def wait_gone(items, timeout):
    deadline = time.monotonic() + timeout
    while True:
        alive = [(p, sid) for p, sid in items if pid_still_same(p, sid)]
        if not alive:
            return []
        if time.monotonic() >= deadline:
            return alive
        time.sleep(0.1)


remaining = wait_gone(targets, 8.0)
if remaining:
    for pid, start_id in remaining:
        if pid_still_same(pid, start_id):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
    remaining = wait_gone(remaining, 2.0)
if remaining:
    print(
        "error: could not stop statuspage_server.py pid(s) "
        + ", ".join(str(p) for p, _ in remaining)
        + " even after SIGKILL; NOT respawning to avoid a port clash",
        file=sys.stderr,
    )
    sys.exit(1)

if service_start:
    started, detail = service_output(*service_start)
    if not started:
        print(f"error: {' '.join(service_start)} failed: {detail}", file=sys.stderr)
        sys.exit(1)
    deadline = time.monotonic() + 15.0
    while time.monotonic() < deadline:
        lock = read_host_lock()
        if lock is not None and isinstance(lock.get("pid"), int) and health_probe_confirms(lock["pid"], lock):
            print(f"   Restarted host statuspage_server.py (pid={lock['pid']}) through its service")
            sys.exit(0)
        if service_ended_cleanly():
            print("   The statuspage service ended at once: statuspage_enable is off, so the server stays stopped")
            sys.exit(0)
        time.sleep(0.3)
    print(
        "error: the statuspage service did not become healthy within 15s; "
        "check ~/.pi/statuspage-server.log",
        file=sys.stderr,
    )
    sys.exit(1)

try:
    Path(host_home, ".pi").mkdir(parents=True, exist_ok=True)
    log_fh = open(Path(host_home, ".pi", "statuspage-server.log"), "ab")
except OSError:
    log_fh = None
out_sink = log_fh if log_fh is not None else subprocess.DEVNULL
proc = subprocess.Popen(
    cmd,
    cwd=cwd,
    env=env,
    stdin=subprocess.DEVNULL,
    stdout=out_sink,
    stderr=out_sink,
    start_new_session=True,
    close_fds=True,
)
if log_fh is not None:
    log_fh.close()

# Verify the replacement stays alive, records its PID in the host lockfile,
# and passes /api/health within 15s (matching extensions/statuspage/statuspage.ts
# STARTUP_WAIT_SECONDS) before reporting the deploy restart successful.
deadline = time.monotonic() + 15.0
while time.monotonic() < deadline:
    rc = proc.poll()
    if rc is not None:
        print(
            f"error: restarted statuspage_server.py (pid={proc.pid}) exited "
            f"with code {rc}; check ~/.pi/statuspage-server.log",
            file=sys.stderr,
        )
        sys.exit(1)
    lock = read_host_lock()
    if lock is not None and lock.get("pid") == proc.pid and health_probe_confirms(proc.pid, lock):
        print(f"   Restarted host statuspage_server.py (pid={proc.pid})")
        sys.exit(0)
    time.sleep(0.1)

# Clean up the unhealthy replacement so a failed deploy never leaves an orphan
# daemon holding the listening socket.
if proc.poll() is None:
    try:
        proc.terminate()
        proc.wait(timeout=2.0)
    except (OSError, subprocess.TimeoutExpired):
        try:
            proc.kill()
            proc.wait(timeout=1.0)
        except (OSError, subprocess.TimeoutExpired):
            pass

print(
    f"error: restarted statuspage_server.py (pid={proc.pid}) did not become "
    "healthy within 15s; check ~/.pi/statuspage-server.log",
    file=sys.stderr,
)
sys.exit(1)
PYEOF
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

# Restart the host statuspage_server.py so it serves the freshly deployed
# sources. Runs BEFORE the reload-flag block so it also fires when
# deploy-all.sh invokes us mid-sequence with RELOAD_FLAG_DEFERRED=1.
restart_host_statuspage

# Stop any pi-ws-server.ts running from this package so sessions respawn it
# (with the fresh sources) on their next reload. Matching the resolved package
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
