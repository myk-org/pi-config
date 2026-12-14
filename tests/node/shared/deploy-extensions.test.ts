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

const pythonAvailable = spawnSync("python3", ["-c", "pass"], { encoding: "utf8" }).status === 0;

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

/** Place a sleeping fake server at the deployed package's statuspage_server.py path. */
function writeServerScript(fixture: DeployFixture): string {
  const serverScript = join(fixture.pkgDir, "scripts", "statuspage", "statuspage_server.py");
  mkdirSync(dirname(serverScript), { recursive: true });
  writeFileSync(serverScript, "import time\ntime.sleep(60)\n", "utf8");
  return serverScript;
}

function spawnServer(serverScript: string, args: string[], env?: NodeJS.ProcessEnv): ReturnType<typeof spawn> {
  const child = spawn("python3", [serverScript, ...args], { stdio: "ignore", env });
  child.on("error", () => {});
  return child;
}

/** Full argv of a pid as ps reports it, "" when the process is gone. */
function psArgs(pid: number | undefined): string {
  if (!pid) return "";
  return spawnSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
}

/** Wait until the server's script argv is visible in ps — the deploy's ps scan must see it. */
async function waitForServerVisible(child: ReturnType<typeof spawn>): Promise<boolean> {
  return waitUntil(() => psArgs(child.pid).includes("statuspage"), 5000);
}

describe("development/deploy-extensions.sh statuspage restart", () => {
  it("stops a statuspage_server.py bound to the host lockfile", async () => {
    if (!pythonAvailable) return;
    const fixture = createDeployFixture();
    const serverScript = writeServerScript(fixture);
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const child = spawnServer(serverScript, ["--hub", "--lockfile", hostLock]);
    try {
      assert.ok(await waitForServerVisible(child), "server never appeared in ps");
      const res = await runDeployAsync(fixture);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Restarting statuspage_server\.py/);
      assert.match(res.stdout, /Stopped host statuspage_server\.py/);
      assert.ok(await waitUntil(() => exited(child), 3000), "server was not stopped by the deploy");
    } finally {
      await killAndWait([child]);
    }
  });

  it("stops a default-lockfile statuspage_server.py recorded in the host lockfile", async () => {
    if (!pythonAvailable) return;
    const fixture = createDeployFixture();
    const serverScript = writeServerScript(fixture);
    const child = spawnServer(serverScript, ["--hub"]);
    try {
      assert.ok(await waitForServerVisible(child), "server never appeared in ps");
      // Real lockfile shape: JSON with a "pid" key (statuspage_server.py write_lockfile).
      writeFileSync(
        join(fixture.homeDir, ".pi", "statuspage-server.lock"),
        JSON.stringify({ pid: child.pid, port: 7777, hub: true }, null, 2) + "\n",
        "utf8",
      );
      const res = await runDeployAsync(fixture);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Stopped host statuspage_server\.py/);
      assert.ok(await waitUntil(() => exited(child), 3000), "server was not stopped by the deploy");
    } finally {
      await killAndWait([child]);
    }
  });

  it("leaves statuspage_server.py processes with a foreign lockfile running", async () => {
    if (!pythonAvailable) return;
    const fixture = createDeployFixture();
    const serverScript = writeServerScript(fixture);
    const foreignLock = join(fixture.repoDir, "sandbox", "statuspage-server.lock");
    const child = spawnServer(serverScript, ["--lockfile", foreignLock]);
    try {
      assert.ok(await waitForServerVisible(child), "server never appeared in ps");
      const res = await runDeployAsync(fixture);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.doesNotMatch(res.stdout, /Stopped host statuspage_server\.py/);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.ok(!exited(child), "foreign-lockfile server must survive the deploy");
    } finally {
      await killAndWait([child]);
    }
  });

  it("stops host lockfile servers (space and equals syntax) while leaving every foreign, --no-lockfile, unrecorded, or different-script server running", async () => {
    if (!pythonAvailable) return;
    const fixture = createDeployFixture();
    const serverScript = writeServerScript(fixture);
    const hostLock = join(fixture.homeDir, ".pi", "statuspage-server.lock");
    const foreignLock = join(fixture.repoDir, "sandbox", "statuspage-server.lock");

    // Different scripts that must never be stopped, even with the host lockfile.
    const statuspageClient = join(fixture.pkgDir, "scripts", "statuspage", "statuspage.py");
    writeFileSync(statuspageClient, "import time\ntime.sleep(60)\n", "utf8");
    const outsideServer = join(makeTempDir("deploy-ext-outside-"), "statuspage_server.py");
    writeFileSync(outsideServer, "import time\ntime.sleep(60)\n", "utf8");
    const isolatedHome = makeTempDir("deploy-ext-isohome-");

    // Host lockfile records a PID matching none of the spawned servers, so the
    // no---lockfile survivor is skipped by the PID mismatch, not an empty read.
    writeFileSync(hostLock, JSON.stringify({ pid: 999999 }, null, 2) + "\n", "utf8");

    const hostServers: Array<[string, ReturnType<typeof spawn>]> = [
      ["host --lockfile (space syntax)", spawnServer(serverScript, ["--lockfile", hostLock])],
      ["host --lockfile= (equals syntax)", spawnServer(serverScript, [`--lockfile=${hostLock}`])],
    ];
    const survivors: Array<[string, ReturnType<typeof spawn>]> = [
      ["isolated E2E --lockfile (space syntax)", spawnServer(serverScript, ["--lockfile", foreignLock])],
      ["isolated E2E --lockfile= (equals syntax)", spawnServer(serverScript, [`--lockfile=${foreignLock}`])],
      ["prefix-trap --lockfile <hostLock>.e2e", spawnServer(serverScript, ["--lockfile", `${hostLock}.e2e`])],
      ["--no-lockfile", spawnServer(serverScript, ["--no-lockfile"])],
      ["--lockfile <hostLock> --no-lockfile", spawnServer(serverScript, ["--lockfile", hostLock, "--no-lockfile"])],
      [
        "last flag wins: --lockfile <hostLock> --lockfile <foreignLock>",
        spawnServer(serverScript, ["--lockfile", hostLock, "--lockfile", foreignLock]),
      ],
      [
        "no --lockfile, PID absent from host lockfile (isolated HOME)",
        spawnServer(serverScript, [], isolatedChildEnv(isolatedHome)),
      ],
      ["different script: scripts/statuspage/statuspage.py", spawnServer(statuspageClient, ["--lockfile", hostLock])],
      ["statuspage_server.py outside PI_PKG_DIR", spawnServer(outsideServer, ["--lockfile", hostLock])],
    ];
    const all = [...hostServers, ...survivors];
    try {
      for (const [name, child] of all) {
        assert.ok(await waitForServerVisible(child), `${name}: server never appeared in ps`);
      }
      const res = await runDeployAsync(fixture);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Restarting statuspage_server\.py/);
      assert.match(res.stdout, /Stopped host statuspage_server\.py/);
      const [hostSpace, hostEquals] = hostServers.map(([, child]) => child);
      assert.ok(
        await waitUntil(() => exited(hostSpace) && exited(hostEquals), 3000),
        "host-lockfile servers were not stopped by the deploy",
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      for (const [name, child] of survivors) {
        assert.ok(!exited(child), `${name}: server must survive the deploy`);
      }
    } finally {
      await killAndWait(all.map(([, child]) => child));
    }
  });

  it("stops a host server launched via the resolved realpath when $HOME is a symlink", async () => {
    if (!pythonAvailable) return;
    const root = makeTempDir("deploy-ext-symlink-");
    const realHome = join(root, "home-real");
    mkdirSync(realHome);
    const homeLink = join(root, "home-link");
    symlinkSync(realHome, homeLink);
    const fixture = createDeployFixture(homeLink);
    writeServerScript(fixture);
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
    const child = spawnServer(resolvedScript, ["--lockfile", resolvedLock]);
    try {
      assert.ok(await waitForServerVisible(child), "server never appeared in ps");
      const res = await runDeployAsync(fixture);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.match(res.stdout, /Stopped host statuspage_server\.py/);
      assert.ok(await waitUntil(() => exited(child), 3000), "server was not stopped by the deploy");
    } finally {
      await killAndWait([child]);
    }
  });
});
