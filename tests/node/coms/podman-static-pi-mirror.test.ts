import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearSettingsCache,
  getCachedSettingsLayers,
  getGlobalSettingsPath,
  getSetting,
  loadGlobalSettings,
  loadSettingsSourceSnapshot,
  resolveSetting,
  resolveSettingForScope,
  setGlobalSettingsPath,
  setPublishSettingsFileForTests,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildPodmanRunArgs,
  isExcludedProjectPiDirName,
  isExcludedProjectPiFileName,
  isMountableHostMemoryDir,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  prepareWorkspaceProjectDataMountpoint,
  prepareWorkspaceProjectMemoryMountpoint,
  PROJECT_PI_EXCLUDED_DIRS,
  PROJECT_PI_RESOURCE_DIRS,
  resolveHostGlobalDataDir,
  resolveHostGlobalMemoryDir,
  resolveHostProjectDataDir,
  resolveHostProjectMemoryDir,
  syncProjectPiResources,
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
  it("syncs static project .pi/ files/dirs, overlays worktree over main, allows linked skills, and stays git-clean", () => {
    assert.ok(PROJECT_PI_RESOURCE_DIRS.includes("rules"));
    const fakeHome = makeTempDir("pi-proj-wt-home-");
    const linkedSkills = path.join(fakeHome, ".any", "pi-skills");
    fs.mkdirSync(path.join(linkedSkills, "shared-skill"), { recursive: true });
    fs.writeFileSync(path.join(linkedSkills, "shared-skill", "SKILL.md"), "# Linked Skill\n");
    const hostAgentDir = path.join(fakeHome, ".pi", "agent");
    fs.mkdirSync(hostAgentDir, { recursive: true });
    fs.symlinkSync(linkedSkills, path.join(hostAgentDir, "skills"));

    const mainRepo = path.join(fakeHome, "git", "main-repo");
    const wtRoot = path.join(makeTempDir("pi-wt-static-"), "wt-feature");
    initTempGitRepo(mainRepo);
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-feature", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });

    fs.mkdirSync(path.join(mainRepo, ".pi", "rules"), { recursive: true });
    fs.mkdirSync(path.join(mainRepo, ".pi", "skills"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, ".pi", "rules", "base.md"), "main-rule");
    fs.writeFileSync(path.join(mainRepo, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }));
    fs.writeFileSync(path.join(mainRepo, ".pi", "work-status.json"), JSON.stringify({ from: "main" }));
    fs.writeFileSync(path.join(mainRepo, ".pi", "secrets.jsonc"), '{"patterns":["FOO_.*"]}\n');
    fs.symlinkSync(path.join(hostAgentDir, "skills", "shared-skill"), path.join(mainRepo, ".pi", "skills", "shared-skill"));

    fs.mkdirSync(path.join(wtRoot, ".pi", "rules"), { recursive: true });
    fs.writeFileSync(path.join(wtRoot, ".pi", "rules", "base.md"), "wt-rule");
    fs.writeFileSync(path.join(wtRoot, ".pi", "work-status.json"), JSON.stringify({ from: "worktree" }));

    const sandboxDir = makeTempDir("pi-sb-wt-static-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({ sandboxDir, sourceCwd: wtRoot, project: "proj", cname: "w1", homeDir: fakeHome, hostAgentDir, logger });

    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "rules", "base.md"), "utf8"), "wt-rule");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workspaceDir, ".pi", "work-status.json"), "utf8")), { from: "worktree" });
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "shared-skill", "SKILL.md"), "utf8"), "# Linked Skill\n");
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "secrets.jsonc")), true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");
  });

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

  it("handles reuse edits/deletions, host deletions, and clean vs dirty HEAD advance backups", () => {
    const repo = makeTempDir("pi-proj-life-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 1 }));
    fs.writeFileSync(path.join(repo, ".pi", "gortex.json"), JSON.stringify({ v: 1 }));

    const sandboxDir = makeTempDir("pi-sb-life-");
    const { logger } = makeSilentLogger();
    prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });

    // Clean advance -> no backup
    advanceHead(repo, "v2\n");
    const clean = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(clean.cloned, true);
    assert.equal(clean.backupPath, null);

    // Peer edit + deletion preserved across reuse, backed up on HEAD advance
    fs.writeFileSync(path.join(clean.workspaceDir, ".pi", "work-status.json"), JSON.stringify({ step: 99 }));
    fs.unlinkSync(path.join(clean.workspaceDir, ".pi", "gortex.json"));
    fs.writeFileSync(path.join(repo, ".pi", "work-status.json"), JSON.stringify({ step: 2 }));
    const reused = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(reused.cloned, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(reused.workspaceDir, ".pi", "work-status.json"), "utf8")), { step: 99 });
    assert.equal(fs.existsSync(path.join(reused.workspaceDir, ".pi", "gortex.json")), false);

    advanceHead(repo, "v3\n");
    const backedUp = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.ok(backedUp.backupPath);

    // Host deletion removes unchanged staged file
    fs.unlinkSync(path.join(repo, ".pi", "gortex.json"));
    const marker = JSON.parse(fs.readFileSync(path.join(sandboxDir, "source.json"), "utf8"));
    const synced = syncProjectPiResources({ sandboxDir, workspaceDir: backedUp.workspaceDir, sourceCwd: repo, previousStagedFiles: marker.stagedProjectPiFiles, logger });
    assert.equal(fs.existsSync(path.join(backedUp.workspaceDir, ".pi", "gortex.json")), false);
    assert.equal(synced.stagedFiles[".pi/gortex.json"], undefined);
  });
});

describe("Read-only global settings & direct :rw memory/data bind-mounts (#1606)", () => {
  it("reads read-only global pi-config-settings.json and legacy-only .jsonc with zero write attempts", () => {
    const prevHome = process.env.HOME;
    let publishCalls = 0;
    setPublishSettingsFileForTests(() => { publishCalls += 1; throw Object.assign(new Error("EROFS"), { code: "EROFS" }); });

    try {
      // Standard .json + ignored .jsonc inside 0555 ~/.pi
      const home1 = makeTempDir("pi-ro-home-");
      const piDir1 = path.join(home1, ".pi");
      const sFile1 = path.join(piDir1, "pi-config-settings.json");
      const lFile1 = path.join(piDir1, "pi-config-settings.jsonc");
      const repoDir = makeTempDir("pi-ro-repo-");
      fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
      fs.mkdirSync(piDir1, { recursive: true });
      fs.writeFileSync(sFile1, JSON.stringify({ dco: true, auto_compact_threshold_pct: 77 }));
      fs.writeFileSync(lFile1, '{"dco": false}\n');
      fs.chmodSync(sFile1, 0o444);
      fs.chmodSync(lFile1, 0o444);
      fs.chmodSync(piDir1, 0o555);
      restoreModes.push({ target: piDir1, mode: 0o755 }, { target: sFile1, mode: 0o644 }, { target: lFile1, mode: 0o644 });

      process.env.HOME = home1;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      assert.equal(getGlobalSettingsPath(), sFile1);
      assert.equal(loadGlobalSettings().dco, true);
      assert.equal(getSetting(repoDir, "auto_compact_threshold_pct"), 77);
      assert.equal(resolveSetting(repoDir, "dco")?.source, "G");
      assert.equal(resolveSettingForScope(repoDir, "dco", "global")?.value, true);
      assert.equal(getCachedSettingsLayers(repoDir, { verifyFresh: true }).global.dco, true);
      assert.equal(resolveSettingForScope(repoDir, "dco", "project", loadSettingsSourceSnapshot(repoDir))?.source, "G");

      // Legacy-only .jsonc read-only
      const home2 = makeTempDir("pi-ro-leg-");
      const piDir2 = path.join(home2, ".pi");
      const lFile2 = path.join(piDir2, "pi-config-settings.jsonc");
      fs.mkdirSync(piDir2, { recursive: true });
      fs.writeFileSync(lFile2, '// legacy\n{"dco": true, "auto_compact_threshold_pct": 81}\n');
      fs.chmodSync(lFile2, 0o444);
      restoreModes.push({ target: lFile2, mode: 0o644 });

      process.env.HOME = home2;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      assert.equal(getGlobalSettingsPath(), lFile2);
      assert.equal(getSetting(repoDir, "auto_compact_threshold_pct"), 81);
      assert.equal(publishCalls, 0);
    } finally {
      process.env.HOME = prevHome;
    }
  });

  it("mounts global ~/.pi/{memory,data} :rw, supports createIfMissing, rejects unsafe symlinks/colons, and handles /var homes", () => {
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

    // /var/tmp home resolution (only when /var/tmp is writable on this host/sandbox)
    const canWriteVarTmp = (() => {
      try {
        fs.accessSync("/var/tmp", fs.constants.W_OK);
        return true;
      } catch {
        return false;
      }
    })();
    if (canWriteVarTmp) {
      const varHome = fs.mkdtempSync(path.join("/var/tmp", "pi-var-home-"));
      tempDirs.push(varHome);
      fs.mkdirSync(path.join(varHome, ".pi", "memory"), { recursive: true });
      fs.mkdirSync(path.join(varHome, ".pi", "agent"), { recursive: true });
      fs.writeFileSync(path.join(varHome, ".pi", "pi-config-settings.json"), JSON.stringify({ dco: true }));
      const agentRes = prepareSandboxAgentDir({ sandboxDir: makeTempDir("pi-sb-var-"), hostAgentDir: path.join(varHome, ".pi", "agent"), homeDir: varHome, env: {}, logger });
      assert.ok(agentRes.hostMounts.some((m) => m.containerPath === "/home/peer/.pi/pi-config-settings.json"));
      assert.equal(resolveHostGlobalMemoryDir(varHome, { logger }), fs.realpathSync(path.join(varHome, ".pi", "memory")));
    }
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
