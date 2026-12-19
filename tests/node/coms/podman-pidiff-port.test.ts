/**
 * Unit tests for Podman sandbox workspace preparation and entrypoint late bridge error guard (#1542, #1892).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildPodmanRunArgs,
  prepareSandboxWorkspace,
  resolveSandboxBaseDir,
} from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

function initGitRepo(dir: string): void {
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env });
}

function makeBaseRunOpts(overrides: Record<string, unknown> = {}) {
  return {
    imageTag: "localhost/pi-peer:deadbeef1234",
    uid: 1000, gid: 1000,
    piConfigDir: "/opt/pi-config", agentDir: "/tmp/sb/agent",
    entrypointPath: "/opt/pi-config/scripts/podman-peer-entrypoint.sh",
    gitconfigSeedPath: "/tmp/sb/gitconfig.seed", workspacePath: "/tmp/sb/workspace",
    comsDir: "/tmp/coms", cname: "peer-diff", project: "demo-proj", env: {},
    ...overrides,
  };
}

describe("Podman sandbox workspace & entrypoint bridge lifecycle (#1542, #1892)", () => {
  it("spawns pi once on late bridge error, omits retired PI_PIDIFF_* env, and preserves sourceCwd on revive", async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const src = readFileSync(join(repoRoot, "scripts", "podman-peer-entrypoint.sh"), "utf8");
    const script = /exec node -e '([\s\S]*)'\s*$/.exec(src)![1];

    const dir = makeTempDir("podman-entry-lateerr-");
    const binDir = join(dir, "bin");
    const launchesFile = join(dir, "launches.log");
    const preloadPath = join(dir, "inject-late-error.cjs");
    const probeServer = net.createServer();
    try {
      mkdirSync(binDir, { recursive: true });
      await new Promise<void>((r) => probeServer.listen(0, "127.0.0.1", r));
      const freePort = (probeServer.address() as net.AddressInfo).port;
      await new Promise<void>((r) => probeServer.close(() => r()));

      writeFileSync(join(binDir, "pi"), `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(launchesFile)}, "spawn\\n");\nsetTimeout(() => process.exit(0), 120);\n`);
      chmodSync(join(binDir, "pi"), 0o755);
      writeFileSync(preloadPath, `const net = require("node:net"); const orig = net.createServer; net.createServer = function(...a) { const srv = orig.apply(this, a); srv.once("listening", () => setTimeout(() => srv.emit("error", new Error("EMFILE")), 25)); return srv; };\n`);

      const res = spawnSync(process.execPath, ["-r", preloadPath, "-e", script], {
        encoding: "utf8", timeout: 10_000,
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}`, PI_PEER_CNAME: "peer-le", PI_PEER_PROJECT: "demo", PI_PIDASH_HOST: "127.0.0.1", PI_PIDASH_PORT: String(freePort), PI_PIDASH_BRIDGE_SOCK: join(dir, "u.sock") },
      });
      assert.equal(res.status, 0);
      assert.equal(readFileSync(launchesFile, "utf8").trim().split("\n").length, 1);

      // Retired PiDiff UDS bridge flags are no longer injected into Podman run args
      const runArgs = buildPodmanRunArgs(makeBaseRunOpts());
      assert.equal(runArgs.some((a) => a.startsWith("PI_PIDIFF_")), false);
      assert.equal(resolveSandboxBaseDir(undefined, { PI_COMS_SANDBOX_DIR: "/tmp/custom-sb" }), resolve("/tmp/custom-sb"));

      // prepareSandboxWorkspace preserves host sourceCwd on revive
      const repoDir = join(dir, "repo");
      const sandboxDir = join(dir, "sandbox");
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repoDir, project: "demo", cname: "peer-a" });
      const revived = prepareSandboxWorkspace({ sandboxDir, sourceCwd: first.workspaceDir, project: "demo", cname: "peer-a" });
      assert.equal(revived.revived, true);
      assert.equal(revived.sourceCwd, resolve(repoDir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
