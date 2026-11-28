/**
 * Focused unit tests for host pidiff port discovery and PI_PIDIFF_PORT passthrough into Podman peers (#1542).
 * Run with: npx tsx --test tests/node/coms/podman-pidiff-port.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildPodmanRunArgs,
  prepareSandboxWorkspace,
  resolveHostPidiffPort,
  resolveSandboxBaseDir,
} from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

function initGitRepo(dir: string, branch = "main"): void {
  execFileSync("git", ["init", "-b", branch], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

function makeBaseRunOpts(overrides: Record<string, unknown> = {}) {
  return {
    imageTag: "localhost/pi-peer:deadbeef1234",
    uid: 1000,
    gid: 1000,
    piConfigDir: "/opt/pi-config",
    agentDir: "/tmp/sb/agent",
    entrypointPath: "/opt/pi-config/scripts/podman-peer-entrypoint.sh",
    gitconfigSeedPath: "/tmp/sb/gitconfig.seed",
    workspacePath: "/tmp/sb/workspace",
    comsDir: "/tmp/coms",
    cname: "peer-diff",
    project: "demo-proj",
    env: {},
    ...overrides,
  };
}

describe("resolveHostPidiffPort (#1542)", () => {
  it("discovers live pidiff port from main repo .pi/run lockfiles", () => {
    const dir = makeTempDir("podman-pidiff-main-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "54321\n");

      const port = resolveHostPidiffPort(dir, { pidAliveFn: (pid) => pid === 54321 });
      assert.equal(port, 41234);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves main repo pidiff port from a linked worktree via git common dir", () => {
    const dir = makeTempDir("podman-pidiff-wt-");
    const repoDir = join(dir, "repo");
    const wtDir = join(dir, "wt-1");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      execFileSync("git", ["worktree", "add", "-b", "feat/wt", wtDir], { cwd: repoDir, stdio: "ignore" });
      const runDir = join(repoDir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "42345\n");
      writeFileSync(join(runDir, "pidiff.pid"), "7777\n");

      const port = resolveHostPidiffPort(wtDir, { pidAliveFn: (pid) => pid === 7777 });
      assert.equal(port, 42345);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to legacy .pi/tmp lockfiles when .pi/run pid is dead", () => {
    const dir = makeTempDir("podman-pidiff-legacy-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      const tmpDir = join(dir, ".pi", "tmp");
      mkdirSync(runDir, { recursive: true });
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "40001\n");
      writeFileSync(join(runDir, "pidiff.pid"), "11111\n");
      writeFileSync(join(tmpDir, "pidiff.port"), "40002\n");
      writeFileSync(join(tmpDir, "pidiff.pid"), "22222\n");

      const port = resolveHostPidiffPort(dir, { pidAliveFn: (pid) => pid === 22222 });
      assert.equal(port, 40002);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when pidiff.pid belongs to a dead process", () => {
    const dir = makeTempDir("podman-pidiff-dead-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");
      writeFileSync(join(runDir, "pidiff.pid"), "99999\n");

      const port = resolveHostPidiffPort(dir, { pidAliveFn: () => false });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null when pidiff.pid is missing", () => {
    const dir = makeTempDir("podman-pidiff-nopid-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "pidiff.port"), "41234\n");

      const port = resolveHostPidiffPort(dir, { pidAliveFn: () => true });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects symlinked pidiff.port files", () => {
    const dir = makeTempDir("podman-pidiff-sym-");
    try {
      initGitRepo(dir);
      const runDir = join(dir, ".pi", "run");
      mkdirSync(runDir, { recursive: true });
      const target = join(dir, "real-port");
      writeFileSync(target, "41234\n");
      symlinkSync(target, join(runDir, "pidiff.port"));
      writeFileSync(join(runDir, "pidiff.pid"), "12345\n");

      const port = resolveHostPidiffPort(dir, { pidAliveFn: () => true });
      assert.equal(port, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null without creating lockfiles when pidiff is not running", () => {
    const dir = makeTempDir("podman-pidiff-none-");
    try {
      initGitRepo(dir);
      const port = resolveHostPidiffPort(dir, { pidAliveFn: () => true });
      assert.equal(port, null);
      assert.equal(existsSync(join(dir, ".pi", "run", "pidiff.port")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("buildPodmanRunArgs PI_PIDIFF_PORT (#1542)", () => {
  it("passes PI_PIDIFF_PORT when pidiffPort is valid", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 43210 }));
    const idx = args.indexOf("PI_PIDIFF_PORT=43210");
    assert.ok(idx > 0, "expected PI_PIDIFF_PORT=43210 in args");
    assert.equal(args[idx - 1], "-e");
  });

  it("omits PI_PIDIFF_PORT when pidiffPort is undefined", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: undefined }));
    assert.equal(args.some((a) => a.startsWith("PI_PIDIFF_PORT=")), false);
  });

  it("omits PI_PIDIFF_PORT when pidiffPort is out of range", () => {
    const args = buildPodmanRunArgs(makeBaseRunOpts({ pidiffPort: 70000 }));
    assert.equal(args.some((a) => a.startsWith("PI_PIDIFF_PORT=")), false);
  });
});

describe("resolveSandboxBaseDir PI_COMS_SANDBOX_DIR (#1542)", () => {
  it("uses PI_COMS_SANDBOX_DIR when homeDir is omitted", () => {
    const custom = resolveSandboxBaseDir(undefined, { PI_COMS_SANDBOX_DIR: "/tmp/custom-sandboxes" });
    assert.equal(custom, resolve("/tmp/custom-sandboxes"));
  });
});

describe("prepareSandboxWorkspace sourceCwd preservation on revive (#1542)", () => {
  it("returns original host sourceCwd when reviving an existing sandbox workspace", () => {
    const dir = makeTempDir("podman-revive-src-");
    const repoDir = join(dir, "repo");
    const sandboxDir = join(dir, "sandbox");
    try {
      mkdirSync(repoDir, { recursive: true });
      initGitRepo(repoDir);
      const first = prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: repoDir,
        project: "demo",
        cname: "peer-a",
      });
      assert.equal(first.sourceCwd, resolve(repoDir));

      const revived = prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: first.workspaceDir,
        project: "demo",
        cname: "peer-a",
      });
      assert.equal(revived.revived, true);
      assert.equal(revived.sourceCwd, resolve(repoDir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
