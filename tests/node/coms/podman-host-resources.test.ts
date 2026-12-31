import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  prepareSandboxWorkspace,
  resolveHostPackageInstallPath,
  resolveProjectPiSourceRoots,
  syncProjectPiResources,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSilentLogger() {
  const events: Array<{ level: string; event: unknown; meta: unknown }> = [];
  return {
    events,
    logger: {
      debug: (event: unknown, meta?: unknown) => events.push({ level: "debug", event, meta }),
      info: (event: unknown, meta?: unknown) => events.push({ level: "info", event, meta }),
      warn: (event: unknown, meta?: unknown) => events.push({ level: "warn", event, meta }),
      error: (event: unknown, meta?: unknown) => events.push({ level: "error", event, meta }),
      isDebugEnabled: () => true,
    },
  };
}

function initTempGitRepo(dir: string, filename = "README.md", content = "init\n"): void {
  fs.mkdirSync(dir, { recursive: true });
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env });
  fs.writeFileSync(path.join(dir, filename), content);
  execFileSync("git", ["add", filename], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env });
}

function advanceHead(repo: string, filename: string, content: string): void {
  const env = isolatedGitEnv();
  fs.writeFileSync(path.join(repo, filename), content);
  execFileSync("git", ["add", filename], { cwd: repo, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", content.trim()], { cwd: repo, stdio: "ignore", env });
}


afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Project .pi/{skills,agents,prompts} staging", () => {
  it("overlays worktree over main repo, dereferences approved symlinks, and keeps git status clean", () => {
    const fakeHome = makeTempDir("pi-fake-home-");
    const mainRepo = path.join(fakeHome, "git", "main-repo");
    const wtRoot = path.join(makeTempDir("pi-wt-"), "wt-branch");
    const extSkill = path.join(fakeHome, "personal", "skills", "pr-workflow");
    fs.mkdirSync(extSkill, { recursive: true });
    fs.writeFileSync(path.join(extSkill, "SKILL.md"), "# Ext Skill\n");
    initTempGitRepo(mainRepo);

    // Tracked in-repo symlink must remain intact and clean
    fs.mkdirSync(path.join(mainRepo, "shared", "in-repo"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "shared", "in-repo", "SKILL.md"), "# Tracked\n");
    fs.mkdirSync(path.join(mainRepo, ".pi", "skills"), { recursive: true });
    fs.symlinkSync("../../shared/in-repo", path.join(mainRepo, ".pi", "skills", "tracked-link"));
    execFileSync("git", ["add", "-f", "shared", ".pi/skills/tracked-link"], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-m", "track symlink"], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });
    execFileSync("git", ["worktree", "add", "-b", "wt-branch", wtRoot], { cwd: mainRepo, stdio: "ignore", env: isolatedGitEnv() });

    const roots = resolveProjectPiSourceRoots(wtRoot);
    assert.deepEqual(roots.map((r) => fs.realpathSync(r)), [fs.realpathSync(mainRepo), fs.realpathSync(wtRoot)]);

    fs.mkdirSync(path.join(mainRepo, ".pi", "skills", "shared"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, ".pi", "skills", "shared", "SKILL.md"), "main-v");
    fs.symlinkSync(extSkill, path.join(mainRepo, ".pi", "skills", "pr-workflow"));
    fs.mkdirSync(path.join(mainRepo, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, ".pi", "agents", "main-agent.md"), "main-agent");
    fs.mkdirSync(path.join(wtRoot, ".pi", "skills", "shared"), { recursive: true });
    fs.writeFileSync(path.join(wtRoot, ".pi", "skills", "shared", "SKILL.md"), "wt-override");

    const sandboxDir = makeTempDir("pi-sb-wt-");
    const { logger } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir, sourceCwd: wtRoot, project: "proj", cname: "w1",
      homeDir: fakeHome, hostAgentDir: path.join(fakeHome, ".pi", "agent"), logger,
    });

    assert.equal(fs.lstatSync(path.join(workspaceDir, ".pi", "skills", "pr-workflow")).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "pr-workflow", "SKILL.md"), "utf8"), "# Ext Skill\n");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "shared", "SKILL.md"), "utf8"), "wt-override");
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "agents", "main-agent.md"), "utf8"), "main-agent");
    assert.equal(fs.lstatSync(path.join(workspaceDir, ".pi", "skills", "tracked-link")).isSymbolicLink(), true);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: workspaceDir, encoding: "utf8", env: isolatedGitEnv() }).trim(), "");
  });

  it("blocks project .pi symlinks pointing to host secrets (~/.ssh, auth.json)", () => {
    const fakeHome = makeTempDir("pi-home-sec-");
    const fakeSsh = path.join(fakeHome, ".ssh");
    const fakeAuth = path.join(fakeHome, ".pi", "agent", "auth.json");
    fs.mkdirSync(fakeSsh, { recursive: true });
    fs.writeFileSync(path.join(fakeSsh, "id_ed25519"), "SECRET");
    fs.mkdirSync(path.dirname(fakeAuth), { recursive: true });
    fs.writeFileSync(fakeAuth, '{"token":"secret"}');

    const repo = path.join(fakeHome, "git", "sec-repo");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi", "skills", "safe"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "safe", "SKILL.md"), "# Safe\n");
    fs.symlinkSync(fakeSsh, path.join(repo, ".pi", "skills", "stolen-ssh"));
    fs.symlinkSync(fakeAuth, path.join(repo, ".pi", "skills", "stolen-auth.json"));

    const { logger, events } = makeSilentLogger();
    const { workspaceDir } = prepareSandboxWorkspace({
      sandboxDir: makeTempDir("pi-sb-sec-"), sourceCwd: repo, project: "proj", cname: "w1",
      homeDir: fakeHome, hostAgentDir: path.join(fakeHome, ".pi", "agent"), logger,
    });

    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "skills", "stolen-ssh")), false);
    assert.equal(fs.existsSync(path.join(workspaceDir, ".pi", "skills", "stolen-auth.json")), false);
    assert.equal(fs.readFileSync(path.join(workspaceDir, ".pi", "skills", "safe", "SKILL.md"), "utf8"), "# Safe\n");
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_target_rejected"));
  });

  it("refreshes unchanged skills, removes host-deleted prompts, and preserves peer edits/deletions/collisions", () => {
    const repo = makeTempDir("pi-proj-sync-");
    initTempGitRepo(repo);
    fs.mkdirSync(path.join(repo, ".pi", "skills", "s-refresh"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "s-refresh", "SKILL.md"), "v1");
    fs.mkdirSync(path.join(repo, ".pi", "skills", "s-edit"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "s-edit", "SKILL.md"), "host-v1");
    fs.mkdirSync(path.join(repo, ".pi", "skills", "s-del"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "s-del", "SKILL.md"), "host-v1");
    fs.mkdirSync(path.join(repo, ".pi", "prompts"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "prompts", "old.md"), "old");

    const sandboxDir = makeTempDir("pi-sb-sync-");
    const { logger, events } = makeSilentLogger();
    const first = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });

    // Host updates s-refresh and adds collision file; peer edits s-edit, deletes s-del, creates dir foo
    fs.writeFileSync(path.join(repo, ".pi", "skills", "s-refresh", "SKILL.md"), "v2");
    fs.writeFileSync(path.join(repo, ".pi", "skills", "foo"), "host-file");
    fs.writeFileSync(path.join(first.workspaceDir, ".pi", "skills", "s-edit", "SKILL.md"), "peer-modified");
    fs.rmSync(path.join(first.workspaceDir, ".pi", "skills", "s-del"), { recursive: true, force: true });
    fs.mkdirSync(path.join(first.workspaceDir, ".pi", "skills", "foo"), { recursive: true });
    fs.writeFileSync(path.join(first.workspaceDir, ".pi", "skills", "foo", "notes.md"), "peer-dir");

    const second = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(second.cloned, false);
    assert.equal(fs.readFileSync(path.join(second.workspaceDir, ".pi", "skills", "s-refresh", "SKILL.md"), "utf8"), "v2");
    assert.equal(fs.readFileSync(path.join(second.workspaceDir, ".pi", "skills", "s-edit", "SKILL.md"), "utf8"), "peer-modified");
    assert.equal(fs.existsSync(path.join(second.workspaceDir, ".pi", "skills", "s-del")), false);
    assert.equal(fs.readFileSync(path.join(second.workspaceDir, ".pi", "skills", "foo", "notes.md"), "utf8"), "peer-dir");
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_project_pi_peer_collision_preserved"));
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_project_pi_peer_deletion_preserved"));

    const marker = JSON.parse(fs.readFileSync(path.join(sandboxDir, "source.json"), "utf8"));
    fs.rmSync(path.join(repo, ".pi", "prompts"), { recursive: true, force: true });
    syncProjectPiResources({ sandboxDir, workspaceDir: second.workspaceDir, sourceCwd: repo, previousStagedFiles: marker.stagedProjectPiFiles, logger });
    assert.equal(fs.existsSync(path.join(second.workspaceDir, ".pi", "prompts")), false);
  });

  it("backs up on HEAD advance for peer skill edits/deletions and avoids spurious backups when unmodified", () => {
    const repo = makeTempDir("pi-proj-bak-");
    initTempGitRepo(repo, "file.txt", "v1\n");
    fs.mkdirSync(path.join(repo, ".pi", "skills", "s1"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "skills", "s1", "SKILL.md"), "v1");

    const sandboxDir = makeTempDir("pi-sb-bak-");
    const { logger } = makeSilentLogger();
    prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });

    // Unmodified staged skills -> no backup
    advanceHead(repo, "file.txt", "v2\n");
    const clean = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.equal(clean.cloned, true);
    assert.equal(clean.backupPath, null);

    // Peer edit -> backed up
    fs.writeFileSync(path.join(clean.workspaceDir, ".pi", "skills", "s1", "SKILL.md"), "peer-edited");
    advanceHead(repo, "file.txt", "v3\n");
    const edited = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.ok(edited.backupPath?.endsWith(".bak"));
    assert.equal(fs.readFileSync(path.join(edited.backupPath!, ".pi", "skills", "s1", "SKILL.md"), "utf8"), "peer-edited");

    // Peer deletion -> backed up
    fs.rmSync(path.join(edited.workspaceDir, ".pi"), { recursive: true, force: true });
    advanceHead(repo, "file.txt", "v4\n");
    const deleted = prepareSandboxWorkspace({ sandboxDir, sourceCwd: repo, project: "proj", cname: "w1", logger });
    assert.ok(deleted.backupPath?.endsWith(".bak"));
  });
});

describe("Host settings.json package resolution & user resource mirroring", () => {
  it("rejects path traversal in a package spec", () => {
    const opts = { hostAgentDir: "/host/.pi/agent", homeDir: "/host" };
    assert.equal(resolveHostPackageInstallPath("git:github.com/../../etc/passwd", opts), null);
  });

});
