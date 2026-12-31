import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
  setPublishSettingsFileForTests,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildPodmanRunArgs,
  isExcludedProjectPiDirName,
  isExcludedProjectPiFileName,
  isMountableHostMemoryDir,
  prepareSandboxWorkspace,
  prepareWorkspaceProjectDataMountpoint,
  prepareWorkspaceProjectMemoryMountpoint,
  PROJECT_PI_EXCLUDED_DIRS,
  resolveHostGlobalDataDir,
  resolveHostGlobalMemoryDir,
  resolveHostProjectDataDir,
  resolveHostProjectMemoryDir,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const tempDirs: string[] = [];
const restoreModes: Array<{ target: string; mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSilentLogger() {
  const events: Array<{ level: string; event: string; meta?: unknown }> = [];
  const rec = (level: string) => (...args: unknown[]) => events.push({ level, event: String(args[0] ?? ""), meta: args[1] });
  return { events, logger: { debug: rec("debug"), info: rec("info"), warn: rec("warn"), error: rec("error"), isDebugEnabled: () => true } };
}

function initTempGitRepo(repoDir: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore", env });
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir, stdio: "ignore", env });
}

function advanceHead(repoDir: string, content: string) {
  const env = isolatedGitEnv();
  fs.writeFileSync(path.join(repoDir, "README.md"), content);
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-q", "-m", content.trim()], { cwd: repoDir, stdio: "ignore", env });
}

const BASE_RUN_OPTS = {
  imageTag: "localhost/pi-peer:000000000001",
  uid: 12345, gid: 12345, selinuxEnforcing: true, cpus: 4, memory: "4g",
  piConfigDir: "/opt/host/pi-orchestrator-config", agentDir: "/tmp/sandbox/agent-dir",
  entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
  gitconfigSeedPath: "/tmp/sandbox/gitconfig.seed", workspacePath: "/tmp/sandbox/workspace",
  comsDir: "/tmp/host-coms", cname: "worker-1", project: "my-project", env: {},
};

afterEach(() => {
  setPublishSettingsFileForTests(null);
  while (restoreModes.length > 0) {
    const entry = restoreModes.pop()!;
    try { fs.chmodSync(entry.target, entry.mode); } catch { /* removed */ }
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Project-local <repo>/.pi/ static mirroring (#1606)", () => {

  it("excludes dynamic/secret project .pi/ entries and blocks malicious project .pi/ symlinks", () => {
    assert.equal(isExcludedProjectPiDirName("cron"), true);
    assert.equal(isExcludedProjectPiDirName("rules"), false);
    assert.equal(isExcludedProjectPiFileName(".approval-hmac-key"), true);

    const fakeHome = makeTempDir("pi-home-psec-");
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_rsa"), "SSH-KEY");
    const repo = path.join(fakeHome, "git", "sec-proj");
    initTempGitRepo(repo);

    for (const dir of PROJECT_PI_EXCLUDED_DIRS) {
      if (dir === ".git") continue;
      fs.mkdirSync(path.join(repo, ".pi", dir), { recursive: true });
      fs.writeFileSync(path.join(repo, ".pi", dir, "state.txt"), "dynamic");
    }
    for (const f of ["pi-config-settings.json.bak.1", "debug.log", "state.db", ".approval-hmac-key", ".env"]) {
      fs.writeFileSync(path.join(repo, ".pi", f), "EXCLUDED");
    }
    fs.symlinkSync("../.git/config", path.join(repo, ".pi", "metadata.json"));
    fs.symlinkSync(path.join(fakeHome, ".ssh", "id_rsa"), path.join(repo, ".pi", "stolen-ssh.json"));
    fs.symlinkSync(path.join(repo, ".pi", ".approval-hmac-key"), path.join(repo, ".pi", "stolen-hmac.json"));
    fs.symlinkSync(path.join(fakeHome, ".ssh"), path.join(repo, ".pi", "rules"));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ safe: true }));

    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir: makeTempDir("pi-sb-psec-"), sourceCwd: repo, project: "proj", cname: "w1",
      homeDir: fakeHome, hostAgentDir: path.join(fakeHome, ".pi", "agent"), logger,
    });

    for (const dir of PROJECT_PI_EXCLUDED_DIRS) assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", dir)), false);
    for (const f of ["pi-config-settings.json.bak.1", "debug.log", "state.db", ".approval-hmac-key", ".env", "metadata.json", "stolen-ssh.json", "stolen-hmac.json", "rules"]) {
      assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", f)), false);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "work-status.json"), "utf8")), { safe: true });
  });
});

describe("Read-only global settings & direct :rw memory/data bind-mounts (#1606)", () => {

  it("mounts global ~/.pi/{memory,data} :rw and rejects unsafe symlinks and colons", () => {
    const fakeHome = makeTempDir("pi-mem-home-");
    fs.mkdirSync(path.join(fakeHome, ".pi"), { recursive: true });
    const { logger } = makeSilentLogger();

    assert.equal(resolveHostGlobalMemoryDir(fakeHome, { logger }), null);
    const createdMem = resolveHostGlobalMemoryDir(fakeHome, { createIfMissing: true, logger });
    const hostData = path.join(fakeHome, ".pi", "data");
    fs.mkdirSync(hostData, { recursive: true });
    const resolvedData = resolveHostGlobalDataDir(fakeHome, { logger });

    const argv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostGlobalMemoryDir: createdMem, hostGlobalDataDir: resolvedData });
    assert.ok(argv.includes(`${createdMem}:/home/peer/.pi/memory:rw`));
    assert.ok(argv.includes(`${resolvedData}:/home/peer/.pi/data:rw`));
    for (const arg of argv) assert.doesNotMatch(arg, /:[zZ](?:,|$)/);

    // Unsafe symlinks & colon paths rejected
    const badHome = makeTempDir("pi-mem-bad-");
    const hostAgentDir = path.join(badHome, ".pi", "agent");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    fs.symlinkSync(hostAgentDir, path.join(badHome, ".pi", "memory"));
    fs.symlinkSync(hostAgentDir, path.join(badHome, ".pi", "data"));
    assert.equal(resolveHostGlobalMemoryDir(badHome, { logger }), null);
    assert.equal(resolveHostGlobalDataDir(badHome, { logger }), null);
    assert.equal(isMountableHostMemoryDir("/tmp/has:colon/memory"), false);
    const badArgv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostGlobalMemoryDir: "/tmp/has:colon/memory", hostGlobalDataDir: "/tmp/has:colon/data" });
    assert.equal(badArgv.some((a) => a.includes("has:colon")), false);
  });

  it("resolves worktree project .pi/{memory,data} to main repo :rw, skips tracked/symlinked/colliding, and stays backup-clean", () => {
    const mainRepo = makeTempDir("pi-mem-main-");
    const wtRoot = path.join(makeTempDir("pi-mem-wt-"), "wt-branch");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-branch", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });
    const mainMem = path.join(mainRepo, ".pi", "memory");
    const mainData = path.join(mainRepo, ".pi", "data");
    fs.mkdirSync(mainMem, { recursive: true });
    fs.mkdirSync(mainData, { recursive: true });
    fs.writeFileSync(path.join(mainMem, "lessons.md"), "# Main\n");
    fs.writeFileSync(path.join(mainData, "state.db"), "sqlite");

    const sandboxDir = makeTempDir("pi-sb-mem-wt-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({ sandboxDir, sourceCwd: wtRoot, project: "proj", cname: "w1", logger });
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "memory", "lessons.md")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "data", "state.db")), false);

    const hostProjectMemoryDir = resolveHostProjectMemoryDir(wtRoot, { workspaceDir, logger });
    const hostProjectDataDir = resolveHostProjectDataDir(wtRoot, { workspaceDir, logger });
    assert.equal(hostProjectMemoryDir, fs.realpathSync(mainMem));
    assert.equal(hostProjectDataDir, fs.realpathSync(mainData));
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(workspaceDir), true);
    assert.equal(prepareWorkspaceProjectDataMountpoint(workspaceDir), true);

    const argv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, workspacePath: workspaceDir, hostProjectMemoryDir, hostProjectDataDir });
    const wsIdx = argv.indexOf(`${workspaceDir}:${workspaceDir}:rw`);
    assert.ok(argv.indexOf(`${hostProjectMemoryDir}:${path.join(workspaceDir, ".pi", "memory")}:rw`) > wsIdx);
    assert.ok(argv.indexOf(`${hostProjectDataDir}:${path.join(workspaceDir, ".pi", "data")}:rw`) > wsIdx);

    // Empty mountpoints cause no spurious backups on HEAD advance
    advanceHead(wtRoot, "v2\n");
    const clean = prepareSandboxWorkspace({ sandboxDir, sourceCwd: wtRoot, project: "proj", cname: "w1", logger });
    assert.equal(clean.backupPath, null);

    // Peer colliding regular files at .pi/memory and .pi/data are preserved
    fs.mkdirSync(path.join(clean.workspaceDir, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(clean.workspaceDir, ".pi", "memory"), "peer-note");
    fs.writeFileSync(path.join(clean.workspaceDir, ".pi", "data"), "peer-data");
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(clean.workspaceDir, { logger }), false);
    assert.equal(prepareWorkspaceProjectDataMountpoint(clean.workspaceDir, { logger }), false);
    assert.equal(fs.readFileSync(path.join(clean.workspaceDir, ".pi", "memory"), "utf8"), "peer-note");

    // Tracked .pi/memory & .pi/data skipped
    const trackedRepo = makeTempDir("pi-mem-tracked-");
    initTempGitRepo(trackedRepo);
    fs.mkdirSync(path.join(trackedRepo, ".pi", "memory"), { recursive: true });
    fs.mkdirSync(path.join(trackedRepo, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(trackedRepo, ".pi", "memory", "t.md"), "t\n");
    fs.writeFileSync(path.join(trackedRepo, ".pi", "data", "t.db"), "t\n");
    execFileSync("git", ["add", "-f", ".pi/memory/t.md", ".pi/data/t.db"], { cwd: trackedRepo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-q", "-m", "track"], { cwd: trackedRepo, stdio: "ignore", env: isolatedGitEnv() });
    const trackedWs = prepareSandboxWorkspace({ sandboxDir: makeTempDir("pi-sb-tr-"), sourceCwd: trackedRepo, project: "proj", cname: "w1", logger }).workspaceDir;
    assert.equal(resolveHostProjectMemoryDir(trackedRepo, { workspaceDir: trackedWs, logger }), null);
    assert.equal(resolveHostProjectDataDir(trackedRepo, { workspaceDir: trackedWs, logger }), null);
    assert.equal(prepareWorkspaceProjectMemoryMountpoint(trackedWs), false);
    assert.equal(prepareWorkspaceProjectDataMountpoint(trackedWs), false);
  });
});
