import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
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
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [fixture.scriptPath], {
      cwd: fixture.repoDir,
      env: isolatedChildEnv(fixture.homeDir, { RELOAD_FLAG_DEFERRED: "1" }),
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

  it("refuses to deploy when PI_PKG_DIR resolves to a git worktree", () => {
    const fixture = createDeployFixture();
    writeFileSync(join(fixture.pkgDir, ".git"), "gitdir: /tmp/fake-worktree\n", "utf8");

    const res = runDeploy(fixture);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /git checkout\/worktree/);
  });
});

/**
 * Fake statuspage_server.py replacement: prints a deterministic `READY:<pid>`
 * handshake on stdout (awaited by the tests instead of polling `ps`, which
 * does not exist in minimal CI containers) and then sleeps until killed.
 */
const FAKE_SERVER_PY = `import os, time
print(f"READY:{os.getpid()}", flush=True)
time.sleep(60)
`;

/** v2 fake: additionally appends `v2:<pid>` to $DEPLOY_EXT_V2_MARKER, proving the freshly deployed script booted. */
const FAKE_V2_PY = `import os, time
marker = os.environ.get("DEPLOY_EXT_V2_MARKER")
if marker:
    with open(marker, "a", encoding="utf-8") as fh:
        fh.write(f"v2:{os.getpid()}\\n")
print(f"READY:{os.getpid()}", flush=True)
time.sleep(60)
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

/** Extract the pid from the deploy's `   Restarted host statuspage_server.py (pid=<n>)` line. */
function parseRestartedPid(stdout: string): number | null {
  const match = stdout.match(/Restarted host statuspage_server\.py \(pid=(\d+)\)/);
  return match ? Number(match[1]) : null;
}

function readLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split("\n");
  } catch {
    return [];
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
 * the detached respawned pid are always cleaned up.
 */
async function assertHostServerStoppedAndRespawned(
  fixture: DeployFixture,
  serverScript: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const { child, ready } = spawnServer(serverScript, args, env);
  let restartedPid: number | null = null;
  try {
    assert.ok(await ready, "server never became ready");
    const res = await runDeployAsync(fixture);
    restartedPid = parseRestartedPid(res.stdout);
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
    restartedPid = parseRestartedPid(res.stdout);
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
  it("stops and respawns an updated statuspage_server.py bound to the host --lockfile (space syntax)", async () => {
    const fixture = createDeployFixture();
    const markerPath = join(fixture.homeDir, "v2-marker.txt");
    const installedScript = writeFakeServer(hostServerScriptPath(fixture));
    // v2 source in the repo: the deploy copies it over the installed v1
    // BEFORE respawning, so the respawned process must boot the new script.
    writeFakeServer(join(fixture.repoDir, "scripts", "statuspage", "statuspage_server.py"), FAKE_V2_PY);
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const { child, ready } = spawnServer(installedScript, ["--lockfile", hostLock], isolatedChildEnv(fixture.homeDir, { DEPLOY_EXT_V2_MARKER: markerPath }));
    let restartedPid: number | null = null;
    try {
      assert.ok(await ready, "v1 server never became ready");
      const oldPid = child.pid ?? -1;
      const res = await runDeployAsync(fixture);
      const newPid = parseRestartedPid(res.stdout);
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

  it("stops and respawns a host server using --lockfile=<hostLock> (equals syntax)", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    await assertHostServerStoppedAndRespawned(fixture, serverScript, [`--lockfile=${hostLock}`], isolatedChildEnv(fixture.homeDir));
  });

  it("stops and respawns a host server with the default lockfile (no --lockfile) under host $HOME", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, [], isolatedChildEnv(fixture.homeDir));
  });

  it("stops and respawns a host server using a tilde lockfile (~/.pi/statuspage-server.lock)", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, ["--lockfile", "~/.pi/statuspage-server.lock"], isolatedChildEnv(fixture.homeDir));
  });

  it("stops and respawns a host server with an empty --lockfile= under host $HOME", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    await assertHostServerStoppedAndRespawned(fixture, serverScript, ["--lockfile="], isolatedChildEnv(fixture.homeDir));
  });

  it("stops and respawns a host server launched via the resolved realpath when $HOME is a symlink", async () => {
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

  it("leaves isolated E2E custom --lockfile servers running", async () => {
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

  it("leaves --no-lockfile and abbreviated --no-l/--no-lock opt-out servers running even when combined with --lockfile <hostLock>", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const servers: Array<{ name: string; server: SpawnedServer }> = (
      [
        ["--no-lockfile", ["--no-lockfile"]],
        ["--no-l (abbreviation)", ["--no-l"]],
        ["--no-lock (abbreviation)", ["--no-lock"]],
        ["--lockfile <hostLock> --no-lockfile", ["--lockfile", hostLock, "--no-lockfile"]],
        ["--lockfile <hostLock> --no-l", ["--lockfile", hostLock, "--no-l"]],
      ] as Array<[string, string[]]>
    ).map(([name, args]) => ({ name, server: spawnServer(serverScript, args, env) }));
    await assertServersSurviveDeploy(fixture, servers);
  });

  it("leaves an isolated-HOME default-lockfile server running even when a stale host lockfile holds its reused PID", async () => {
    const fixture = createDeployFixture();
    const serverScript = writeFakeServer(hostServerScriptPath(fixture));
    const isolatedHome = makeTempDir("deploy-ext-isohome-");
    const server = spawnServer(serverScript, [], isolatedChildEnv(isolatedHome));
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
    await assertServersSurviveDeploy(fixture, [
      { name: "isolated-HOME default-lockfile server (stale host lockfile pid)", server },
    ]);
  });

  it("leaves other scripts and python -c/-m invocations untouched even with --lockfile <hostLock>", async () => {
    const fixture = createDeployFixture();
    writeFakeServer(hostServerScriptPath(fixture));
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const env = isolatedChildEnv(fixture.homeDir);
    const statuspageClient = writeFakeServer(join(fixture.pkgDir, "scripts", "statuspage", "statuspage.py"));
    const outsideServer = writeFakeServer(join(makeTempDir("deploy-ext-outside-"), "statuspage_server.py"));
    const modDir = makeTempDir("deploy-ext-mod-");
    writeFakeServer(join(modDir, "deployextsleepmod.py"));
    const servers: Array<{ name: string; server: SpawnedServer }> = [
      {
        name: "different script: scripts/statuspage/statuspage.py",
        server: spawnServer(statuspageClient, ["--lockfile", hostLock], env),
      },
      {
        name: "statuspage_server.py outside PI_PKG_DIR",
        server: spawnServer(outsideServer, ["--lockfile", hostLock], env),
      },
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

  it("starts nothing when no host statuspage_server.py is running", async () => {
    const fixture = createDeployFixture();
    const res = await runDeployAsync(fixture);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /Restarting statuspage_server\.py/);
    assert.doesNotMatch(res.stdout, /Restarted host statuspage_server\.py/);
  });
});
