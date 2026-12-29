import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DEPLOY_ALL_SRC = join(REPO_ROOT, "development", "deploy-all.sh");
const DEPLOY_EXT_SRC = join(REPO_ROOT, "development", "deploy-extensions.sh");

// Resolve the Python interpreter ONCE via uv — the same resolution the deploy
// script itself uses. Never bare python3, and never silently skip: if uv or
// Python is unavailable these tests must fail loudly, not pass vacuously.
const uvPythonProbe = spawnSync(
  "uv",
  ["run", "--no-project", "python3", "-c", "import sys; print(sys.executable)"],
  { cwd: REPO_ROOT, encoding: "utf8" },
);
assert.equal(
  uvPythonProbe.status,
  0,
  `uv run --no-project python3 failed: ${uvPythonProbe.stderr || uvPythonProbe.stdout || "(no output)"}`,
);
const UV_PYTHON = (uvPythonProbe.stdout ?? "").trim();
assert.ok(UV_PYTHON.length > 0, "uv run --no-project python3 printed no interpreter path");

interface DeployFixture {
  repoDir: string;
  homeDir: string;
  pkgDir: string;
  scriptPath: string;
}

function createDeployFixture(homeDir?: string): DeployFixture {
  const root = makeTempDir("deploy-ext-");
  const repoDir = join(root, "repo");
  const resolvedHomeDir = homeDir ?? join(root, "home");
  const pkgDir = join(resolvedHomeDir, ".pi", "agent", "npm", "node_modules", "pi-orchestrator-config");

  mkdirSync(join(repoDir, "development"), { recursive: true });
  const scriptPath = join(repoDir, "development", "deploy-extensions.sh");
  copyFileSync(DEPLOY_EXT_SRC, scriptPath);
  writeFileSync(join(repoDir, "settings-keys.json"), "{}\n", "utf8");
  mkdirSync(join(repoDir, "extensions", "orchestrator"), { recursive: true });
  writeFileSync(join(repoDir, "extensions", "orchestrator", "index.ts"), "// ok\n", "utf8");

  mkdirSync(join(pkgDir, "extensions"), { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), "{}\n", "utf8");

  return { repoDir, homeDir: resolvedHomeDir, pkgDir, scriptPath };
}

function runDeploy(fixture: DeployFixture) {
  return spawnSync("bash", [fixture.scriptPath], {
    cwd: fixture.repoDir,
    env: isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
    encoding: "utf8",
  });
}

/**
 * Async variant of runDeploy for tests with live child processes.
 * deploy-extensions.sh polls killed servers with `kill -0` until they are
 * reaped; with spawnSync the Node event loop is blocked and cannot reap them,
 * so every run pays the full 1.5s zombie timeout. An async spawn keeps the
 * loop reaping, so the wait loop finishes as soon as the servers die.
 */
function runDeployAsync(
  fixture: DeployFixture,
  env: NodeJS.ProcessEnv = isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [fixture.scriptPath], {
      cwd: fixture.repoDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", () => resolve({ status: child.exitCode, stdout, stderr }));
  });
}

describe("development/deploy-extensions.sh copy_glob and target guards", () => {
  it("skips a trailing directory entry in scripts/statuspage under set -e", () => {
    const fixture = createDeployFixture();
    const statuspageSrc = join(fixture.repoDir, "scripts", "statuspage");
    mkdirSync(join(statuspageSrc, "zzz_pycache"), { recursive: true });
    writeFileSync(join(statuspageSrc, "statuspage.py"), "# statuspage\n", "utf8");
    writeFileSync(join(statuspageSrc, "zzz_pycache", "dummy.pyc"), "bytecode", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "statuspage", "statuspage.py"), "utf8"), "# statuspage\n");
    assert.equal(existsSync(join(fixture.pkgDir, "scripts", "statuspage", "zzz_pycache")), false);
  });

  it("copies valid symlinked source files into the installed package", () => {
    const fixture = createDeployFixture();
    const externalFile = join(makeTempDir("deploy-ext-link-"), "linked-pitasks.ts");
    writeFileSync(externalFile, "// linked edit\n", "utf8");
    const pitasksSrc = join(fixture.repoDir, "extensions", "pitasks");
    mkdirSync(pitasksSrc, { recursive: true });
    symlinkSync(externalFile, join(pitasksSrc, "index.ts"));

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "extensions", "pitasks", "index.ts"), "utf8"), "// linked edit\n");
  });

  it("succeeds cleanly when a glob group only contains directories or matches zero files", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "shared", "ui", "__pycache__"), { recursive: true });

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(join(fixture.pkgDir, "extensions", "shared", "ui")), false);
  });

  it("deploys ws-hub extension files into the installed package", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.repoDir, "extensions", "ws-hub", "index.ts"), "// ws-hub ext\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "extensions", "ws-hub", "index.ts"), "utf8"), "// ws-hub ext\n");
  });

  it("deploys pi-ws-server daemon scripts into the installed package", () => {
    const fixture = createDeployFixture();
    const hubSrc = join(fixture.repoDir, "scripts", "ws-hub");
    mkdirSync(hubSrc, { recursive: true });
    writeFileSync(join(hubSrc, "hub.ts"), "// hub\n", "utf8");
    writeFileSync(join(fixture.repoDir, "scripts", "pi-ws-server.ts"), "// ws server\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "pi-ws-server.ts"), "utf8"), "// ws server\n");
    assert.equal(readFileSync(join(fixture.pkgDir, "scripts", "ws-hub", "hub.ts"), "utf8"), "// hub\n");
  });

  it("prunes stale .ts files from ws-hub install directories during deploy", () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.repoDir, "extensions", "ws-hub", "index.ts"), "// ws-hub ext\n", "utf8");
    mkdirSync(join(fixture.repoDir, "scripts", "ws-hub"), { recursive: true });
    writeFileSync(join(fixture.repoDir, "scripts", "ws-hub", "hub.ts"), "// hub\n", "utf8");
    mkdirSync(join(fixture.pkgDir, "extensions", "ws-hub"));
    writeFileSync(join(fixture.pkgDir, "extensions", "ws-hub", "stale.ts"), "// stale\n", "utf8");
    mkdirSync(join(fixture.pkgDir, "scripts", "ws-hub"), { recursive: true });
    writeFileSync(join(fixture.pkgDir, "scripts", "ws-hub", "stale.ts"), "// stale\n", "utf8");

    const res = runDeploy(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(join(fixture.pkgDir, "extensions", "ws-hub", "stale.ts")), false);
    assert.equal(existsSync(join(fixture.pkgDir, "scripts", "ws-hub", "stale.ts")), false);
  });

  it("refuses to deploy when PI_PKG_DIR resolves to a git worktree", () => {
    const fixture = createDeployFixture();
    writeFileSync(join(fixture.pkgDir, ".git"), "gitdir: /tmp/fake-worktree\n", "utf8");

    const res = runDeploy(fixture);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /git checkout\/worktree/);
  });
});

/**
 * Fake statuspage_server.py replacement: a tiny stdlib http.server daemon that
 * mirrors the real server's observable contract — same flags (including
 * abbreviated --no-l via argparse), atomic lockfile write after binding,
 * GET /api/health, lockfile removal on SIGTERM, and a deterministic
 * `READY:<pid>` handshake on stdout (awaited by the tests instead of polling
 * `ps`, which does not exist in minimal CI containers). Because it writes the
 * real lockfile and serves real health responses, the deploy's post-restart
 * health check passes on both Linux (/proc) and macOS (ps fallback) hosts.
 */
const FAKE_SERVER_PY = `import argparse
import json
import os
import signal
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, default=0)
parser.add_argument("--bind", default="127.0.0.1")
parser.add_argument("--lockfile", default="")
parser.add_argument("--hub", action="store_true")
parser.add_argument("--no-lockfile", action="store_true")
args, _unknown = parser.parse_known_args()


class ReusableHTTPServer(HTTPServer):
    allow_reuse_address = True


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/health":
            body = json.dumps(
                {"service": "statuspage", "status": "ok", "pid": os.getpid()}
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def log_message(self, fmt, *log_args):
        pass


srv = ReusableHTTPServer((args.bind, args.port), Handler)

if args.no_lockfile:
    lock_path = None
elif args.lockfile:
    lock_path = Path(args.lockfile).expanduser().resolve()
else:
    lock_path = Path.home().joinpath(".pi", "statuspage-server.lock").resolve()

if lock_path is not None:
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = lock_path.with_name(f"{lock_path.name}.tmp{os.getpid()}")
    tmp.write_text(
        json.dumps(
            {
                "pid": os.getpid(),
                "port": srv.server_port,
                "bind": args.bind,
                "hub": bool(args.hub),
            }
        ),
        encoding="utf-8",
    )
    os.replace(tmp, lock_path)


def remove_lock():
    if lock_path is None:
        return
    try:
        data = json.loads(lock_path.read_text(encoding="utf-8"))
        if data.get("pid") == os.getpid():
            lock_path.unlink()
    except (OSError, ValueError):
        pass


def handle_term(signum, frame):
    remove_lock()
    threading.Thread(target=srv.shutdown, daemon=True).start()


signal.signal(signal.SIGTERM, handle_term)
# v2-marker hook
print(f"READY:{os.getpid()}", flush=True)
try:
    srv.serve_forever()
finally:
    srv.server_close()
`;

/** v2 fake: additionally appends `v2:<pid>` to $DEPLOY_EXT_V2_MARKER, proving the freshly deployed script booted. */
const FAKE_V2_PY = FAKE_SERVER_PY.replace(
  "# v2-marker hook",
  [
    'marker = os.environ.get("DEPLOY_EXT_V2_MARKER")',
    "if marker:",
    '    with open(marker, "a", encoding="utf-8") as fh:',
    '        fh.write(f"v2:{os.getpid()}\\n")',
  ].join("\n"),
);

/** v2 script that exits immediately: the deploy must report the failed respawn instead of success. */
const FAKE_V2_EXIT_1_PY = "import sys\nsys.exit(1)\n";

/**
 * Test `ps` shim for the ps-fallback test. Emits a fabricated
 * `ps -ww -eo uid=,pid=,args=` listing: a foreign-UID decoy entry carrying the
 * host lockfile (which must be ignored) plus the real host server entry, and
 * answers `ps -o lstart= -p <pid>` with a per-invocation-stable token for as
 * long as the pid is actually alive (so the deploy's kill-wait sees reaped
 * processes as gone).
 */
const PS_SHIM = `#!/usr/bin/env bash
if [ "\${1:-}" = "-ww" ]; then
  uid=\$(id -u)
  foreign=\$((uid + 1))
  if [ -n "\${DEPLOY_EXT_PS_DECOY_PID:-}" ]; then
    echo "\$foreign \${DEPLOY_EXT_PS_DECOY_PID} \${DEPLOY_EXT_PS_EXE} \${DEPLOY_EXT_PS_SCRIPT} --hub --port \${DEPLOY_EXT_PS_PORT} --lockfile \${DEPLOY_EXT_PS_LOCK}"
  fi
  echo "\$uid \${DEPLOY_EXT_PS_HOST_PID} \${DEPLOY_EXT_PS_EXE} \${DEPLOY_EXT_PS_SCRIPT} --hub --port \${DEPLOY_EXT_PS_PORT} --lockfile \${DEPLOY_EXT_PS_LOCK}\${DEPLOY_EXT_PS_EXTRA_ARGS:+ \${DEPLOY_EXT_PS_EXTRA_ARGS}}"
  exit 0
fi
pid=""
prev=""
for a in "\$@"; do
  if [ "\$prev" = "-p" ]; then pid="\$a"; fi
  prev="\$a"
done
if [ -n "\$pid" ] && kill -0 "\$pid" 2>/dev/null; then
  echo "Mon Jan  1 00:00:00 2024"
  exit 0
fi
exit 1
`;

function hostServerScriptPath(fixture: DeployFixture): string {
  return join(fixture.pkgDir, "scripts", "statuspage", "statuspage_server.py");
}

/** Place a fake sleeping server at the given script path. */
function writeFakeServer(scriptPath: string, content = FAKE_SERVER_PY): string {
  mkdirSync(dirname(scriptPath), { recursive: true });
  writeFileSync(scriptPath, content, "utf8");
  return scriptPath;
}

interface SpawnedServer {
  child: ReturnType<typeof spawn>;
  ready: Promise<boolean>;
}

/** Spawn a python argv and await the fake server's `READY:<pid>` handshake (~20ms, no `ps`). */
function spawnPython(argv: string[], env?: NodeJS.ProcessEnv): SpawnedServer {
  const child = spawn(UV_PYTHON, argv, { stdio: ["ignore", "pipe", "ignore"], env });
  child.on("error", () => {});
  let out = "";
  const ready = new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (value: boolean) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      if (out.includes("READY:")) settle(true);
    });
    child.on("close", () => settle(out.includes("READY:")));
  });
  return { child, ready };
}

function spawnServer(script: string, args: string[], env?: NodeJS.ProcessEnv): SpawnedServer {
  return spawnPython([script, ...args], env);
}

function exited(child: ReturnType<typeof spawn>): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitUntil(claim: () => boolean, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  for (;;) {
    if (claim()) return true;
    if (Date.now() - startedAt > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** SIGKILL every still-running child and wait for it to be reaped (ignore errors). */
async function killAndWait(children: ReturnType<typeof spawn>[]): Promise<void> {
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (exited(child)) return resolve();
          const timer = setTimeout(resolve, 2000);
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill("SIGKILL");
        }),
    ),
  );
}

/** SIGKILL a detached pid (a deploy-respawned server is not our child), ignoring "already gone". */
function killPid(pid: number | null): void {
  if (pid === null) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already exited
  }
}

/** Extract the pid from the deploy's restart or error output so cleanup works even on failure. */
function parseRestartedPid(stdout: string, stderr = ""): number | null {
  const match =
    stdout.match(/Restarted host statuspage_server\.py \(pid=(\d+)\)/) ??
    stderr.match(/restarted statuspage_server\.py \(pid=(\d+)\)/);
  return match ? Number(match[1]) : null;
}

function readLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n");
  } catch {
    return [];
  }
}

interface FakeServerLock {
  pid?: unknown;
  port?: unknown;
  bind?: unknown;
  hub?: unknown;
}

function readLockJson(path: string): FakeServerLock | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FakeServerLock;
  } catch {
    return null;
  }
}

/** Direct HTTP health probe of the fake server (Node fetch ignores HTTP_PROXY). */
async function probeHealth(port: number, pid: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    if (!res.ok) return false;
    const body = (await res.json()) as { service?: string; status?: string; pid?: number };
    return body.service === "statuspage" && body.status === "ok" && body.pid === pid;
  } catch {
    return false;
  }
}

/**
 * Wait until the deploy-respawned server has actually booted: the deploy
 * redirects its stdout to <home>/.pi/statuspage-server.log, where the fake
 * server writes its READY:<pid> handshake.
 */
async function waitForRespawnReady(fixture: DeployFixture, pid: number): Promise<boolean> {
  const logPath = join(fixture.homeDir, ".pi", "statuspage-server.log");
  return waitUntil(
    () => readLines(logPath).some((line) => line.trim() === `READY:${pid}`),
    5000,
  );
}

/**
 * Spawn a host server, run the deploy, and verify the full restart contract:
 * the old process exits, the deploy prints the restart line with a NEW pid,
 * and the respawned replacement actually boots. Both the spawned child and
 * the detached respawned pid are always cleaned up. The server is spawned
 * with --hub because the macOS ps fallback only reconstructs hub launches
 * from the lockfile.
 */
async function assertHostServerStoppedAndRespawned(
  fixture: DeployFixture,
  serverScript: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const { child, ready } = spawnServer(serverScript, ["--hub", ...args], env);
  let restartedPid: number | null = null;
  try {
    assert.ok(await ready, "server never became ready");
    const res = await runDeployAsync(fixture);
    restartedPid = parseRestartedPid(res.stdout, res.stderr);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Restarting statuspage_server\.py/);
    assert.ok(restartedPid !== null, `deploy did not restart the server: ${res.stdout}`);
    assert.notEqual(restartedPid, child.pid, "deploy must respawn a NEW pid");
    assert.ok(
      await waitUntil(() => exited(child), 3000),
      "host server was not stopped by the deploy",
    );
    assert.ok(await waitForRespawnReady(fixture, restartedPid), "respawned server never booted");
  } finally {
    await killAndWait([child]);
    killPid(restartedPid);
  }
}

/**
 * Run the deploy against pre-spawned servers that must all survive: the
 * restart line must not appear and every child must still be running.
 */
async function assertServersSurviveDeploy(
  fixture: DeployFixture,
  servers: Array<{ name: string; server: SpawnedServer }>,
): Promise<void> {
  let restartedPid: number | null = null;
  try {
    for (const { name, server } of servers) {
      assert.ok(await server.ready, `${name}: server never became ready`);
    }
    const res = await runDeployAsync(fixture);
    restartedPid = parseRestartedPid(res.stdout, res.stderr);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Restarting statuspage_server\.py/);
    assert.doesNotMatch(res.stdout, /Restarted host statuspage_server\.py/);
    // A wrongful match would have been killed inside the deploy run; give
    // reaping a moment before checking liveness.
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const { name, server } of servers) {
      assert.ok(!exited(server.child), `${name}: server must survive the deploy`);
    }
  } finally {
    await killAndWait(servers.map((entry) => entry.server.child));
    killPid(restartedPid);
  }
}

describe("development/deploy-extensions.sh statuspage restart", () => {
  it("replaces running v1 host server with freshly deployed v2 script for --lockfile space syntax", async () => {
    const fixture = createDeployFixture();
    const markerPath = join(fixture.homeDir, "v2-marker.txt");
    const installedScript = writeFakeServer(hostServerScriptPath(fixture));
    // v2 source in the repo: the deploy copies it over the installed v1
    // BEFORE respawning, so the respawned process must boot the new script.
    writeFakeServer(join(fixture.repoDir, "scripts", "statuspage", "statuspage_server.py"), FAKE_V2_PY);
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const { child, ready } = spawnServer(
      installedScript,
      ["--hub", "--lockfile", hostLock],
      isolatedChildEnv(fixture.homeDir, { DEPLOY_EXT_V2_MARKER: markerPath }),
    );
    let restartedPid: number | null = null;
    try {
      assert.ok(await ready, "v1 server never became ready");
      const oldPid = child.pid ?? -1;
      // Pass DEPLOY_EXT_V2_MARKER to the deploy subprocess too so non-/proc
      // (macOS) fallbacks that inherit deploy env also write the v2 marker.
      const res = await runDeployAsync(
        fixture,
        isolatedChildEnv(fixture.homeDir, {
          RELOAD_FLAG_DEFERRED: "1",
          DEPLOY_EXT_V2_MARKER: markerPath,
        }),
      );
      const newPid = parseRestartedPid(res.stdout, res.stderr);
      restartedPid = newPid;
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Restarting statuspage_server\.py/);
      assert.ok(newPid !== null, `deploy did not restart the server: ${res.stdout}`);
      assert.notEqual(newPid, oldPid, "deploy must respawn a NEW pid");
      assert.ok(await waitUntil(() => exited(child), 3000), "v1 server was not stopped by the deploy");
      // The respawned process must boot the freshly deployed v2 script (not v1).
      assert.ok(
        await waitUntil(() => readLines(markerPath).includes(`v2:${newPid}`), 5000),
        "respawned server never wrote the v2 marker",
      );
      assert.equal(readFileSync(markerPath, "utf8"), `v2:${newPid}\n`);
    } finally {
      await killAndWait([child]);
      killPid(restartedPid);
    }
  });

  // A stub stands for the service manager; the real one is never called.
  it("restarts the server through its user service when that runs it (#2361)", { skip: process.platform !== "linux" }, async () => {
    for (const { owner, unitFile, enabled } of [
      { owner: "service", unitFile: "/bin/sh", enabled: true },
      { owner: "service", unitFile: "/bin/sh", enabled: false },
      { owner: "service", unitFile: "/gone/node", enabled: true },
      { owner: "other", unitFile: "/bin/sh", enabled: true },
    ]) {
      const startsService = owner === "service" && unitFile === "/bin/sh";
      const fixture = createDeployFixture();
      const serverScript = writeFakeServer(hostServerScriptPath(fixture));
      const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
      const unitDir = join(fixture.homeDir, ".pi", "run", "service");
      mkdirSync(unitDir, { recursive: true });
      writeFileSync(join(unitDir, "pi-config-statuspage.service"), `[Service]\nExecStart="${unitFile}" "statuspage"\n`, "utf8");
      const { child, ready } = spawnServer(serverScript, ["--hub", "--lockfile", hostLock], isolatedChildEnv(fixture.homeDir));
      let restartedPid: number | null = null;
      try {
        assert.ok(await ready, "server never became ready");
        const binDir = join(fixture.homeDir, "stub-bin");
        const callsFile = join(fixture.homeDir, "systemctl-calls");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(
          join(binDir, "systemctl"),
          `#!/usr/bin/env bash
echo "$*" >> "${callsFile}"
case "$2" in
  show) if [[ "$*" == *MainPID* ]]; then echo ${owner === "service" ? child.pid : 0}; else printf 'ActiveState=${enabled ? "active" : "inactive"}\\nExecMainStatus=0\\n'; fi ;;
  start) ${enabled ? "" : "exit 0;"} setsid "${UV_PYTHON}" "${serverScript}" --hub --lockfile "${hostLock}" >/dev/null 2>&1 </dev/null & ;;
esac
`,
          { encoding: "utf8", mode: 0o755 },
        );
        const env = isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" });
        const res = await runDeployAsync(fixture, { ...env, PATH: `${binDir}:${env.PATH}` });
        restartedPid = parseRestartedPid(res.stdout, res.stderr);
        assert.equal(res.status, 0, res.stderr || res.stdout);
        if (enabled) assert.ok(restartedPid !== null && restartedPid !== child.pid, res.stdout);
        else assert.match(res.stdout, /statuspage_enable is off/);
        assert.equal(/through its service/.test(res.stdout), startsService && enabled);
        assert.equal(readLines(callsFile).includes("--user start pi-config-statuspage.service"), startsService);
      } finally {
        await killAndWait([child]);
        killPid(restartedPid);
      }
    }
  });

  it("restarts host server using --lockfile= equals syntax", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    await assertHostServerStoppedAndRespawned(fixture, serverScript, [`--lockfile=${hostLock}`], isolatedChildEnv(fixture.homeDir));
  });

  it("restarts host server using default lockfile under host HOME", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, [], isolatedChildEnv(fixture.homeDir));
  });

  it("restarts host server using tilde lockfile under host HOME", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, ["--lockfile", "~/.pi/statuspage-server.lock"], isolatedChildEnv(fixture.homeDir));
  });

  it("restarts host server using empty --lockfile= under host HOME", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, ["--lockfile="], isolatedChildEnv(fixture.homeDir));
  });

  it("restarts host server launched via resolved realpath under symlinked HOME", async () => {
    const root = makeTempDir("deploy-ext-symlink-");
    const realHome = join(root, "home-real");
    mkdirSync(realHome);
    const homeLink = join(root, "home-link");
    symlinkSync(realHome, homeLink);
    const fixture = createDeployFixture(homeLink);
    writeFakeServer(hostServerScriptPath(fixture));
    // Launch with the fully resolved realpath for script and lockfile, as
    // statuspage_server.py's resolve() produces under a symlinked $HOME
    // (macOS /var -> /private/var, or a symlinked home directory).
    const resolvedHome = realpathSync(realHome);
    const resolvedScript = join(
      resolvedHome,
      ".pi",
      "agent",
      "npm",
      "node_modules",
      "pi-orchestrator-config",
      "scripts",
      "statuspage",
      "statuspage_server.py",
    );
    const resolvedLock = join(resolvedHome, ".pi", "statuspage-server.lock");
    await assertHostServerStoppedAndRespawned(fixture, resolvedScript, ["--lockfile", resolvedLock], isolatedChildEnv(homeLink));
  });

  it("fails deploy when replacement statuspage_server.py exits before passing health check", async () => {
    const fixture = createDeployFixture();
    const installedScript = writeFakeServer(hostServerScriptPath(fixture));
    // v2 source exits immediately: the respawn must fail the deploy loudly
    // instead of reporting success while no daemon owns the lockfile.
    writeFakeServer(join(fixture.repoDir, "scripts", "statuspage", "statuspage_server.py"), FAKE_V2_EXIT_1_PY);
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const { child, ready } = spawnServer(installedScript, ["--hub", "--lockfile", hostLock], isolatedChildEnv(fixture.homeDir));
    try {
      assert.ok(await ready, "v1 server never became ready");
      const res = await runDeployAsync(fixture);
      assert.notEqual(res.status, 0, "deploy must fail when the respawned server dies before health check");
      assert.match(res.stderr, /exited with code|health/);
      assert.doesNotMatch(res.stdout, /Restarted host statuspage_server\.py/);
      assert.ok(await waitUntil(() => exited(child), 3000), "old server was not stopped by the deploy");
    } finally {
      await killAndWait([child]);
    }
  });

  it("restarts host hub via ps fallback while bypassing HTTP_PROXY", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir, {
      RELOAD_FLAG_DEFERRED: "1",
      PI_DEPLOY_FORCE_PS_FALLBACK: "1",
      // Broken proxies: the deploy's direct HTTPConnection health probe must
      // bypass them (a proxied probe would miss the live local daemon).
      HTTP_PROXY: "http://127.0.0.1:1",
      http_proxy: "http://127.0.0.1:1",
    });
    // Bind port 0 so the OS assigns an ephemeral port with zero TOCTOU race,
    // then feed the bound port from the lockfile into the ps shim.
    const host = spawnServer(serverScript, ["--hub", "--port", "0", "--lockfile", hostLock], env);
    let restartedPid: number | null = null;
    try {
      assert.ok(await host.ready, "host server never became ready");
      const hostPid = host.child.pid;
      assert.ok(typeof hostPid === "number", "host server did not spawn");
      const initialLock = readLockJson(hostLock);
      assert.ok(initialLock !== null && typeof initialLock.port === "number", "host lockfile missing bound port");
      const port = initialLock.port;
      const binDir = makeTempDir("deploy-ext-psbin-");
      writeFileSync(join(binDir, "ps"), PS_SHIM, { mode: 0o755 });
      const res = await runDeployAsync(fixture, {
        ...env,
        PATH: `${binDir}:${env.PATH ?? ""}`,
        DEPLOY_EXT_PS_HOST_PID: String(hostPid),
        DEPLOY_EXT_PS_EXE: UV_PYTHON,
        DEPLOY_EXT_PS_SCRIPT: serverScript,
        DEPLOY_EXT_PS_PORT: String(port),
        DEPLOY_EXT_PS_LOCK: hostLock,
      });
      restartedPid = parseRestartedPid(res.stdout, res.stderr);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.ok(restartedPid !== null && restartedPid !== hostPid, `expected new pid: ${res.stdout}`);
      assert.ok(await waitUntil(() => exited(host.child), 3000), "host server was not stopped by the deploy");
      const lock = readLockJson(hostLock);
      assert.ok(lock !== null && lock.pid === restartedPid && lock.port === port && lock.hub === true);
      assert.ok(await probeHealth(port, restartedPid), "respawned server failed /api/health");
    } finally {
      await killAndWait([host.child]);
      killPid(restartedPid);
    }
  });

  it("ignores foreign-UID processes during ps fallback restart", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir, {
      RELOAD_FLAG_DEFERRED: "1",
      PI_DEPLOY_FORCE_PS_FALLBACK: "1",
    });
    const host = spawnServer(serverScript, ["--hub", "--port", "0", "--lockfile", hostLock], env);
    const decoy = spawnServer(serverScript, ["--no-lockfile"], env);
    let restartedPid: number | null = null;
    try {
      assert.ok(await host.ready, "host server never became ready");
      assert.ok(await decoy.ready, "decoy server never became ready");
      const hostPid = host.child.pid;
      const decoyPid = decoy.child.pid;
      assert.ok(typeof hostPid === "number" && typeof decoyPid === "number");
      const initialLock = readLockJson(hostLock);
      assert.ok(initialLock !== null && typeof initialLock.port === "number");
      const binDir = makeTempDir("deploy-ext-psbin-");
      writeFileSync(join(binDir, "ps"), PS_SHIM, { mode: 0o755 });
      const res = await runDeployAsync(fixture, {
        ...env,
        PATH: `${binDir}:${env.PATH ?? ""}`,
        DEPLOY_EXT_PS_DECOY_PID: String(decoyPid),
        DEPLOY_EXT_PS_HOST_PID: String(hostPid),
        DEPLOY_EXT_PS_EXE: UV_PYTHON,
        DEPLOY_EXT_PS_SCRIPT: serverScript,
        DEPLOY_EXT_PS_PORT: String(initialLock.port),
        DEPLOY_EXT_PS_LOCK: hostLock,
      });
      restartedPid = parseRestartedPid(res.stdout, res.stderr);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(!exited(decoy.child), "foreign-UID decoy entry must be ignored by the restart");
    } finally {
      await killAndWait([host.child, decoy.child]);
      killPid(restartedPid);
    }
  });

  it("skips ps fallback restart when hub has non-canonical flags", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir, {
      RELOAD_FLAG_DEFERRED: "1",
      PI_DEPLOY_FORCE_PS_FALLBACK: "1",
    });
    const host = spawnServer(serverScript, ["--hub", "--port", "0", "--lockfile", hostLock], env);
    let restartedPid: number | null = null;
    try {
      assert.ok(await host.ready, "host server never became ready");
      const hostPid = host.child.pid;
      assert.ok(typeof hostPid === "number");
      const initialLock = readLockJson(hostLock);
      assert.ok(initialLock !== null && typeof initialLock.port === "number");
      const binDir = makeTempDir("deploy-ext-psbin-");
      writeFileSync(join(binDir, "ps"), PS_SHIM, { mode: 0o755 });
      for (const extraArgs of [
        "--registry /tmp/custom-repos.json",
        "--reg /tmp/abbrev-repos.json",
        "--no-watch",
        "-- --extra",
      ]) {
        const res = await runDeployAsync(fixture, {
          ...env,
          PATH: `${binDir}:${env.PATH ?? ""}`,
          DEPLOY_EXT_PS_HOST_PID: String(hostPid),
          DEPLOY_EXT_PS_EXE: UV_PYTHON,
          DEPLOY_EXT_PS_SCRIPT: serverScript,
          DEPLOY_EXT_PS_PORT: String(initialLock.port),
          DEPLOY_EXT_PS_LOCK: hostLock,
          DEPLOY_EXT_PS_EXTRA_ARGS: extraArgs,
        });
        restartedPid = parseRestartedPid(res.stdout, res.stderr);
        assert.equal(res.status, 0, `${extraArgs}: ${res.stderr || res.stdout}`);
        assert.match(res.stderr, /cannot safely reconstruct custom\/non-hub/);
        assert.equal(restartedPid, null, `${extraArgs}: must not restart non-canonical hub`);
        assert.ok(!exited(host.child), `${extraArgs}: live hub must remain running`);
      }
    } finally {
      await killAndWait([host.child]);
      killPid(restartedPid);
    }
  });

  it("preserves isolated E2E servers using custom --lockfile paths", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const foreignLock = join(fixture.repoDir, "sandbox", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const servers: Array<{ name: string; server: SpawnedServer }> = (
      [
        ["isolated E2E --lockfile <foreignLock> (space syntax)", ["--lockfile", foreignLock]],
        ["isolated E2E --lockfile=<foreignLock> (equals syntax)", [`--lockfile=${foreignLock}`]],
        ["prefix-trap --lockfile <hostLock>.e2e", ["--lockfile", `${hostLock}.e2e`]],
        ["space-suffix filename --lockfile '<hostLock> extra'", ["--lockfile", `${hostLock} extra`]],
        ["last flag wins: --lockfile <hostLock> --lockfile <foreignLock>", ["--lockfile", hostLock, "--lockfile", foreignLock]],
      ] as Array<[string, string[]]>
    ).map(([name, args]) => ({ name, server: spawnServer(serverScript, args, env) }));
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("preserves servers running with --no-lockfile", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const servers: Array<{ name: string; server: SpawnedServer }> = (
      [
        ["--no-lockfile", ["--no-lockfile"]],
        ["--lockfile <hostLock> --no-lockfile", ["--lockfile", hostLock, "--no-lockfile"]],
      ] as Array<[string, string[]]>
    ).map(([name, args]) => ({ name, server: spawnServer(serverScript, args, env) }));
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("preserves servers running with abbreviated --no-l opt-out", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const servers: Array<{ name: string; server: SpawnedServer }> = (
      [
        ["--no-l (abbreviation)", ["--no-l"]],
        ["--no-lock (abbreviation)", ["--no-lock"]],
        ["--lockfile <hostLock> --no-l", ["--lockfile", hostLock, "--no-l"]],
      ] as Array<[string, string[]]>
    ).map(([name, args]) => ({ name, server: spawnServer(serverScript, args, env) }));
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("preserves isolated-HOME default-lockfile server despite stale host lockfile PID reuse", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const isolatedHome = makeTempDir("deploy-ext-isohome-");
    const server = spawnServer(serverScript, [], isolatedChildEnv(isolatedHome));
    try {
      assert.ok(await server.ready, "server never became ready");
      const serverPid = server.child.pid;
      assert.ok(typeof serverPid === "number", "server did not spawn");
      // Stale host lockfile whose recorded pid happens to match the isolated
      // server: a stale lockfile pid must never be trusted when the process's
      // own $HOME (from /proc/<pid>/environ) says the lockfile is not the host's.
      writeFileSync(
        join(fixture.homeDir, ".pi", "statuspage-server.lock"),
        JSON.stringify({ pid: serverPid, port: 47145 }, null, 2) + "\n",
        "utf8",
      );
    } catch (err) {
      await killAndWait([server.child]);
      throw err;
    }
    await assertServersSurviveDeploy(fixture, [
      { name: "isolated-HOME default-lockfile server (stale host lockfile pid)", server },
    ]);
  });

  it("preserves other scripts passed the host lockfile", async () => {
    const fixture = createDeployFixture();
    writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const statuspageClient = writeFakeServer(join(fixture.pkgDir, "scripts", "statuspage", "statuspage.py"));
    const outsideServer = writeFakeServer(join(makeTempDir("deploy-ext-outside-"), "statuspage_server.py"));
    const servers: Array<{ name: string; server: SpawnedServer }> = [
      {
        name: "different script: scripts/statuspage/statuspage.py",
        server: spawnServer(statuspageClient, ["--lockfile", hostLock], env),
      },
      {
        name: "statuspage_server.py outside PI_PKG_DIR",
        server: spawnServer(outsideServer, ["--lockfile", hostLock], env),
      },
    ];
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("preserves python -c or -m invocations passed the host lockfile", async () => {
    const fixture = createDeployFixture();
    writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const modDir = makeTempDir("deploy-ext-mod-");
    writeFakeServer(join(modDir, "deployextsleepmod.py"));
    const servers: Array<{ name: string; server: SpawnedServer }> = [
      {
        name: "python -c inline code",
        server: spawnPython(["-c", FAKE_SERVER_PY.trim(), "--lockfile", hostLock], env),
      },
      {
        name: "python -m module",
        server: spawnPython(["-m", "deployextsleepmod", "--lockfile", hostLock], isolatedChildEnv(fixture.homeDir, { PYTHONPATH: modDir })),
      },
    ];
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("skips restart when no host statuspage_server.py is running", async () => {
    const fixture = createDeployFixture();
    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Restarting statuspage_server\.py/);
    assert.doesNotMatch(res.stdout, /Restarted host statuspage_server\.py/);
  });

  it("copies extensions/shared .cjs/.d.cts files (#1958)", async () => {
    const fixture = createDeployFixture();
    const srcShared = join(fixture.repoDir, "extensions", "shared");
    mkdirSync(srcShared, { recursive: true });
    writeFileSync(join(srcShared, "podman-peer-spec.cjs"), "module.exports = { ok: true };\n", "utf8");
    writeFileSync(join(srcShared, "podman-peer-spec.d.cts"), "export declare const ok: boolean;\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const deployedShared = join(fixture.pkgDir, "extensions", "shared");
    assert.equal(readFileSync(join(deployedShared, "podman-peer-spec.cjs"), "utf8"), "module.exports = { ok: true };\n");
    assert.equal(readFileSync(join(deployedShared, "podman-peer-spec.d.cts"), "utf8"), "export declare const ok: boolean;\n");
  });

  it("prunes stale .cjs/.d.cts files absent from source (#1958)", async () => {
    const fixture = createDeployFixture();
    const deployedShared = join(fixture.pkgDir, "extensions", "shared");
    mkdirSync(deployedShared, { recursive: true });
    const staleCjs = join(deployedShared, "stale-removed-helper.cjs");
    const staleDcts = join(deployedShared, "stale-removed-helper.d.cts");
    writeFileSync(staleCjs, "module.exports = {};\n", "utf8");
    writeFileSync(staleDcts, "export {};\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleCjs), false, "must prune stale .cjs files absent from source");
    assert.equal(existsSync(staleDcts), false, "must prune stale .d.cts files absent from source");
  });

  it("builds and cleanly deploys extensions-dist and syncs package.json pi field (#2042)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/sub", { recursive: true });',
        'writeFileSync("extensions-dist/index.mjs", "export default function () { return \\"built\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/sub/mod.mjs", "export const ok = true;\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"111111111111\\"}\\n", "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "9.9.9-dev",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "8.11.0",
          dependencies: { ws: "^8.0.0" },
          pi: { extensions: ["./extensions"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    // Pre-populate stale module in target extensions-dist to verify clean swap.
    mkdirSync(join(fixture.pkgDir, "extensions-dist"), { recursive: true });
    const staleDist = join(fixture.pkgDir, "extensions-dist", "stale.mjs");
    writeFileSync(staleDist, "// stale\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleDist), false, "stale files in extensions-dist must not linger");
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "built"; }\n',
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "sub", "mod.mjs"), "utf8"),
      "export const ok = true;\n",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"111111111111"}\n',
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.equal(deployedPkg.version, "8.11.0", "must preserve installed package version");
    assert.deepEqual(deployedPkg.dependencies, { ws: "^8.0.0" }, "must preserve installed dependencies");
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] });

    // Running again with EXTENSIONS_DIST_BUILT=1 must preserve pre-built extensions-dist/ files
    // without re-running build-extensions.mjs and overwriting them.
    writeFileSync(
      join(fixture.repoDir, "extensions-dist", "index.mjs"),
      'export default function () { return "prebuilt"; }\n',
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "extensions-dist", "build-id.json"),
      '{"buildId":"222222222222"}\n',
      "utf8",
    );
    const resSkip = await runDeployAsync(
      fixture,
      isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1", EXTENSIONS_DIST_BUILT: "1" }),
    );
    assert.equal(resSkip.status, 0, resSkip.stderr || resSkip.stdout);
    assert.equal(
      readFileSync(join(fixture.repoDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "prebuilt"; }\n',
      "EXTENSIONS_DIST_BUILT=1 must not overwrite pre-built repo extensions-dist/ files",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "prebuilt"; }\n',
      "EXTENSIONS_DIST_BUILT=1 must deploy the pre-built extensions-dist/ files intact",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"222222222222"}\n',
    );
  });

  it("deploy-all.sh builds and deploys extensions-dist without overwriting via deploy-extensions.sh (#2042)", () => {
    const fixture = createDeployFixture();
    const devDir = join(fixture.repoDir, "development");
    copyFileSync(DEPLOY_ALL_SRC, join(devDir, "deploy-all.sh"));
    for (const sub of [
      "deploy-python.sh",
      "deploy-agents.sh",
      "deploy-prompts.sh",
      "deploy-rules.sh",
      "deploy-skills.sh",
      "deploy-pidash.sh",
      "deploy-pidiff.sh",
    ]) {
      writeFileSync(join(devDir, sub), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    }
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { existsSync, mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist", { recursive: true });',
        'const marker = existsSync("extensions-dist/index.mjs") ? "rebuilt-twice" : "built-once";',
        'writeFileSync("extensions-dist/index.mjs", `export default function () { return ${JSON.stringify(marker)}; }\\n`, "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    mkdirSync(join(fixture.pkgDir, "extensions-dist"), { recursive: true });
    const staleDist = join(fixture.pkgDir, "extensions-dist", "stale.mjs");
    writeFileSync(staleDist, "// stale\n", "utf8");

    const res = spawnSync("bash", [join(devDir, "deploy-all.sh")], {
      cwd: fixture.repoDir,
      env: isolatedChildEnv(fixture.homeDir),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(existsSync(staleDist), false, "deploy-all.sh must prune stale files in extensions-dist");
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "utf8"),
      'export default function () { return "built-once"; }\n',
      "deploy-all.sh must build extensions-dist once and preserve it through deploy-extensions.sh",
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions-dist/index.mjs"] });
  });

  it("reverts pi.extensions to ./extensions and removes stale extensions-dist when build-extensions.mjs is absent (#2042)", async () => {
    const fixture = createDeployFixture();
    assert.equal(
      existsSync(join(fixture.repoDir, "scripts", "build-extensions.mjs")),
      false,
      "fixture repoDir must not contain scripts/build-extensions.mjs",
    );
    writeFileSync(
      join(fixture.pkgDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          version: "8.11.0",
          dependencies: { ws: "^8.0.0" },
          pi: { extensions: ["./extensions-dist/index.mjs"], prompts: ["./prompts"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    mkdirSync(join(fixture.pkgDir, "extensions-dist", "sub"), { recursive: true });
    writeFileSync(join(fixture.pkgDir, "extensions-dist", "index.mjs"), "export default function () {}\n", "utf8");
    writeFileSync(join(fixture.pkgDir, "extensions-dist", "sub", "mod.js"), "export const stale = true;\n", "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(
      existsSync(join(fixture.pkgDir, "extensions-dist")),
      false,
      "stale $PI_PKG_DIR/extensions-dist must be removed when build-extensions.mjs is absent",
    );
    const deployedPkg = JSON.parse(readFileSync(join(fixture.pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
    assert.equal(deployedPkg.version, "8.11.0", "must preserve installed package version");
    assert.deepEqual(deployedPkg.dependencies, { ws: "^8.0.0" }, "must preserve installed dependencies");
    assert.deepEqual(deployedPkg.pi, { extensions: ["./extensions"], prompts: ["./prompts"] });
  });

  it("atomically deploys content-addressed extensions-dist/<buildId>/ while retaining the previous build (#2048)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/bbbbbbbbbbbb/coms", { recursive: true });',
        'writeFileSync("extensions-dist/package.json", "{\\n  \\"type\\": \\"module\\"\\n}\\n", "utf8");',
        'writeFileSync("extensions-dist/bbbbbbbbbbbb/coms/index.js", "export default function () { return \\"v2\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/index.mjs", "export default async function () {}\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"bbbbbbbbbbbb\\"}\\n", "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    // Pre-populate previous content-addressed build dir in target pkgDir.
    mkdirSync(join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms"), { recursive: true });
    writeFileSync(
      join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms", "index.js"),
      'export default function () { return "v1"; }\n',
      "utf8",
    );
    writeFileSync(
      join(fixture.pkgDir, "extensions-dist", "build-id.json"),
      '{"buildId":"aaaaaaaaaaaa"}\n',
      "utf8",
    );

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "aaaaaaaaaaaa", "coms", "index.js"), "utf8"),
      'export default function () { return "v1"; }\n',
      "previous <oldBuildId>/ directory must be retained within the 2-build window for live sessions",
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "bbbbbbbbbbbb", "coms", "index.js"), "utf8"),
      'export default function () { return "v2"; }\n',
    );
    assert.equal(
      readFileSync(join(fixture.pkgDir, "extensions-dist", "build-id.json"), "utf8"),
      '{"buildId":"bbbbbbbbbbbb"}\n',
    );
  });

  it("retains active plus 2 most recent previous <buildId>/ dirs while pruning older builds (#2048)", async () => {
    const fixture = createDeployFixture();
    mkdirSync(join(fixture.repoDir, "scripts"), { recursive: true });
    writeFileSync(
      join(fixture.repoDir, "scripts", "build-extensions.mjs"),
      [
        'import { mkdirSync, writeFileSync } from "node:fs";',
        'mkdirSync("extensions-dist/444444444444/coms", { recursive: true });',
        // Also simulate a repo-side retained previous build that deploy should not blindly copy over.
        'mkdirSync("extensions-dist/000000000000/coms", { recursive: true });',
        'writeFileSync("extensions-dist/000000000000/coms/index.js", "export default function () { return \\"repo-old\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/package.json", "{\\n  \\"type\\": \\"module\\"\\n}\\n", "utf8");',
        'writeFileSync("extensions-dist/444444444444/coms/index.js", "export default function () { return \\"v4\\"; }\\n", "utf8");',
        'writeFileSync("extensions-dist/index.mjs", "export default async function () {}\\n", "utf8");',
        'writeFileSync("extensions-dist/build-id.json", "{\\"buildId\\":\\"444444444444\\"}\\n", "utf8");',
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(fixture.repoDir, "package.json"),
      JSON.stringify(
        {
          name: "pi-orchestrator-config",
          type: "module",
          scripts: { "build:extensions": "node scripts/build-extensions.mjs" },
          pi: { extensions: ["./extensions-dist/index.mjs"] },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const distDir = join(fixture.pkgDir, "extensions-dist");
    const preExisting = [
      { id: "111111111111", ts: 1_700_000_100 },
      { id: "222222222222", ts: 1_700_000_200 },
      { id: "333333333333", ts: 1_700_000_300 },
    ] as const;
    for (const item of preExisting) {
      const buildRoot = join(distDir, item.id);
      mkdirSync(join(buildRoot, "coms"), { recursive: true });
      writeFileSync(join(buildRoot, "coms", "index.js"), `export const id = "${item.id}";\n`, "utf8");
      const when = new Date(item.ts * 1000);
      utimesSync(buildRoot, when, when);
    }
    writeFileSync(join(distDir, "stale-root.mjs"), "// stale\n", "utf8");
    writeFileSync(join(distDir, "build-id.json"), '{"buildId":"333333333333"}\n', "utf8");

    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);

    assert.equal(existsSync(join(distDir, "444444444444", "coms", "index.js")), true, "active build must exist");
    assert.equal(existsSync(join(distDir, "333333333333", "coms", "index.js")), true, "most recent previous build must be retained");
    assert.equal(existsSync(join(distDir, "222222222222", "coms", "index.js")), true, "2nd most recent previous build must be retained");
    assert.equal(existsSync(join(distDir, "111111111111")), false, "3rd oldest previous build must be pruned");
    assert.equal(existsSync(join(distDir, "000000000000")), false, "repo-local previous build must not be copied into target");
    assert.equal(existsSync(join(distDir, "stale-root.mjs")), false, "stale root files must be pruned");
    assert.equal(readFileSync(join(distDir, "build-id.json"), "utf8"), '{"buildId":"444444444444"}\n');
  });
});
