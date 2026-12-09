import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  MAX_COPY_DEPTH,
  buildPodmanRunArgs,
  prepareSandboxAgentDir,
  prepareSandboxWorkspace,
  resolveHostPackageInstallPath,
  resolveProjectPiSourceRoots,
  syncHostTreeDereferenced,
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

function setupHostPackageFixture() {
  const fakeHome = makeTempDir("pi-home-pkgs-");
  const hostAgentDir = path.join(fakeHome, ".pi", "agent");
  const fakePiConfigDir = makeTempDir("pi-local-piconfig-");
  fs.mkdirSync(hostAgentDir, { recursive: true });
  fs.writeFileSync(path.join(fakePiConfigDir, "package.json"), JSON.stringify({ name: "pi-orchestrator-config" }));
  return { fakeHome, hostAgentDir, fakePiConfigDir, sandboxDir: makeTempDir("pi-sb-pkgs-") };
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("syncHostTreeDereferenced", () => {
  it("dereferences symlinks/DAGs, skips .git, and survives broken symlinks", () => {
    const extDir = makeTempDir("pi-ext-");
    fs.writeFileSync(path.join(extDir, "SKILL.md"), "# Ext\n");
    const srcDir = makeTempDir("pi-src-");
    fs.mkdirSync(path.join(srcDir, ".git", "objects"), { recursive: true });
    fs.writeFileSync(path.join(srcDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.symlinkSync(extDir, path.join(srcDir, "skill-a"));
    fs.symlinkSync(extDir, path.join(srcDir, "skill-b"));
    fs.symlinkSync("/nonexistent/missing-target", path.join(srcDir, "broken-link"));
    const dstDir = path.join(makeTempDir("pi-dst-"), "snapshot");
    const { logger, events } = makeSilentLogger();

    const res = syncHostTreeDereferenced(srcDir, dstDir, { logger });
    assert.equal(res.synced, true);
    assert.equal(res.copiedFiles, 2);
    assert.equal(res.skipped, 1);
    assert.equal(fs.lstatSync(path.join(dstDir, "skill-a")).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(dstDir, "skill-b", "SKILL.md"), "utf8"), "# Ext\n");
    assert.equal(fs.existsSync(path.join(dstDir, ".git")), false);
    assert.equal(fs.existsSync(path.join(dstDir, "broken-link")), false);
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_entry_skipped"));
  });

  it("terminates safely on direct/mutual symlink cycles and enforces MAX_COPY_DEPTH", () => {
    const srcDir = makeTempDir("pi-src-loop-");
    fs.mkdirSync(path.join(srcDir, "dir-a"));
    fs.mkdirSync(path.join(srcDir, "dir-b"));
    fs.writeFileSync(path.join(srcDir, "dir-a", "a.txt"), "a");
    fs.symlinkSync(srcDir, path.join(srcDir, "self-loop"));
    fs.symlinkSync(path.join(srcDir, "dir-b"), path.join(srcDir, "dir-a", "to-b"));
    fs.symlinkSync(path.join(srcDir, "dir-a"), path.join(srcDir, "dir-b", "to-a"));
    let deep = srcDir;
    for (let i = 0; i <= MAX_COPY_DEPTH + 1; i++) {
      deep = path.join(deep, `d${i}`);
      fs.mkdirSync(deep);
    }
    fs.writeFileSync(path.join(deep, "too-deep.txt"), "deep");
    const dstDir = path.join(makeTempDir("pi-dst-loop-"), "snapshot");
    const { logger, events } = makeSilentLogger();

    const res = syncHostTreeDereferenced(srcDir, dstDir, { logger });
    assert.equal(res.synced, true);
    assert.ok(res.skipped >= 3);
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_symlink_loop"));
    assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_max_depth"));
  });

  it("preserves prior snapshot when source is unreadable and removes stale snapshot when source is absent", () => {
    const dstMissing = path.join(makeTempDir("pi-dst-miss-"), "stale");
    fs.mkdirSync(dstMissing, { recursive: true });
    fs.writeFileSync(path.join(dstMissing, "old.md"), "stale");
    const { logger, events } = makeSilentLogger();
    assert.equal(syncHostTreeDereferenced(path.join(makeTempDir("pi-no-"), "absent"), dstMissing, { logger }).synced, false);
    assert.equal(fs.existsSync(dstMissing), false);

    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const srcDir = makeTempDir("pi-src-unreadable-");
    fs.writeFileSync(path.join(srcDir, "SKILL.md"), "v1");
    const dstDir = path.join(makeTempDir("pi-dst-unreadable-"), "snapshot");
    assert.equal(syncHostTreeDereferenced(srcDir, dstDir, { logger }).synced, true);

    fs.chmodSync(srcDir, 0o000);
    try {
      const second = syncHostTreeDereferenced(srcDir, dstDir, { logger });
      assert.equal(second.synced, false);
      assert.equal(second.incomplete, true);
      assert.equal(fs.readFileSync(path.join(dstDir, "SKILL.md"), "utf8"), "v1");
      assert.ok(events.some((e) => e.level === "warn" && e.event === "sandbox_host_tree_incomplete_preserved"));
    } finally {
      fs.chmodSync(srcDir, 0o755);
    }
  });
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
  it("resolves git/npm/bundled package specs and rejects path traversal", () => {
    const opts = { hostAgentDir: "/host/.pi/agent", homeDir: "/host" };
    const gitPkg = resolveHostPackageInstallPath("git:github.com/DietrichGebert/ponytail@main", opts);
    assert.equal(gitPkg?.kind, "git");
    assert.equal(gitPkg?.bundled, false);
    assert.equal(gitPkg?.hostPath, path.resolve("/host/.pi/agent/git/github.com/DietrichGebert/ponytail"));

    const npmPkg = resolveHostPackageInstallPath("npm:@acme/my-ext@1.2.3", opts);
    assert.equal(npmPkg?.kind, "npm");
    assert.equal(npmPkg?.hostPath, path.resolve("/host/.pi/agent/npm/node_modules/@acme/my-ext"));

    for (const spec of ["npm:pi-orchestrator-config@6.2.0", "npm:@myk-org/pi-vertex-claude@1.0.0", "npm:pi-web-access"]) {
      assert.equal(resolveHostPackageInstallPath(spec, opts)?.bundled, true);
    }
    assert.equal(resolveHostPackageInstallPath("git:github.com/../../etc/passwd", opts), null);
  });

  it("stages dereferenced user resources, refreshes/retains snapshots, and seeds trust.json", () => {
    const { fakeHome, hostAgentDir, sandboxDir } = setupHostPackageFixture();
    const extSkill = makeTempDir("pi-user-ext-");
    fs.writeFileSync(path.join(extSkill, "SKILL.md"), "v1");
    fs.mkdirSync(path.join(hostAgentDir, "skills"), { recursive: true });
    fs.symlinkSync(extSkill, path.join(hostAgentDir, "skills", "qodo-review"));
    fs.mkdirSync(path.join(fakeHome, ".agents", "skills", "unslop"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".agents", "skills", "unslop", "SKILL.md"), "# Unslop\n");
    fs.mkdirSync(path.join(hostAgentDir, "agents"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "agents", "rev.md"), "agent");
    fs.mkdirSync(path.join(hostAgentDir, "prompts"), { recursive: true });
    fs.writeFileSync(path.join(hostAgentDir, "prompts", "retro.md"), "prompt");
    const workspacePath = path.join(sandboxDir, "workspace");
    fs.mkdirSync(workspacePath, { recursive: true });
    const { logger } = makeSilentLogger();

    const first = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, workspacePath, logger });
    assert.equal(fs.lstatSync(path.join(first.hostSkillsDir!, "qodo-review")).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(first.hostAgentsSkillsDir!, "unslop", "SKILL.md"), "utf8"), "# Unslop\n");
    assert.equal(fs.readFileSync(path.join(first.hostAgentsDir!, "rev.md"), "utf8"), "agent");
    assert.equal(fs.readFileSync(path.join(first.hostPromptsDir!, "retro.md"), "utf8"), "prompt");
    assert.equal(JSON.parse(fs.readFileSync(path.join(first.agentDir, "trust.json"), "utf8"))[path.resolve(workspacePath)], true);

    fs.writeFileSync(path.join(extSkill, "SKILL.md"), "v2");
    const refreshed = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
    assert.equal(fs.readFileSync(path.join(refreshed.hostSkillsDir!, "qodo-review", "SKILL.md"), "utf8"), "v2");

    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      fs.chmodSync(path.join(hostAgentDir, "skills"), 0o000);
      try {
        const preserved = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, logger });
        assert.equal(fs.readFileSync(path.join(preserved.hostSkillsDir!, "qodo-review", "SKILL.md"), "utf8"), "v2");
      } finally {
        fs.chmodSync(path.join(hostAgentDir, "skills"), 0o755);
      }
    }
  });

  it("mirrors git and local packages with resource filters, extension/prompt globs, and strips .git", () => {
    const { fakeHome, hostAgentDir, fakePiConfigDir, sandboxDir } = setupHostPackageFixture();
    const { logger } = makeSilentLogger();

    const gitPkg = path.join(hostAgentDir, "git", "github.com", "org", "my-pkg");
    fs.mkdirSync(path.join(gitPkg, ".git"), { recursive: true });
    fs.mkdirSync(path.join(gitPkg, "extensions"), { recursive: true });
    fs.writeFileSync(path.join(gitPkg, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(gitPkg, "extensions", "noisy.ts"), "export default () => {};\n");

    const localPkg = path.join(fakeHome, "my-local-pkg");
    fs.mkdirSync(localPkg, { recursive: true });
    fs.writeFileSync(path.join(localPkg, "package.json"), JSON.stringify({ name: "my-local-pkg" }));
    fs.writeFileSync(path.join(fakeHome, "standalone-ext.ts"), "export default () => {};\n");
    fs.mkdirSync(path.join(fakeHome, "extra-prompts"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, "extra-prompts", "triage.md"), "Triage\n");

    fs.writeFileSync(
      path.join(hostAgentDir, "settings.json"),
      JSON.stringify({
        enableSkillCommands: false,
        packages: [
          "npm:pi-orchestrator-config",
          fakePiConfigDir,
          "git:github.com/org/my-pkg",
          { source: "~/my-local-pkg", skills: [], extensions: ["!legacy.ts"] },
          "git:github.com/uninstalled/missing-pkg",
        ],
        extensions: ["builtin:mcp", "-~/.pi/agent/git/github.com/org/my-pkg/extensions/noisy.ts", "~/standalone-ext.ts", "!**/deprecated.ts"],
        prompts: ["~/extra-prompts/*.md"],
      }),
    );

    const first = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, piConfigDir: fakePiConfigDir, logger });
    const cfg = JSON.parse(fs.readFileSync(path.join(first.agentDir, "settings.json"), "utf8"));
    assert.equal(cfg.enableSkillCommands, false);
    assert.equal(JSON.stringify(cfg).includes("missing-pkg"), false);
    assert.deepEqual(cfg.packages.slice(0, 3), ["/opt/pi-config", "/opt/node_modules/@myk-org/pi-vertex-claude", "/opt/node_modules/pi-web-access"]);

    const gitMirrored = cfg.packages[3];
    const gitMount = first.hostPackageMounts.find((m) => m.containerPath === gitMirrored)!;
    assert.equal(fs.existsSync(path.join(gitMount.hostPath, ".git")), false);
    assert.deepEqual(cfg.extensions.slice(0, 2), ["builtin:mcp", `-${gitMirrored}/extensions/noisy.ts`]);
    assert.match(cfg.extensions[2], /^\/opt\/host-packages\/extensions-standalone-ext\.ts-[a-f0-9]{8}\/standalone-ext\.ts$/);
    assert.equal(cfg.extensions[3], "!**/deprecated.ts");
    assert.match(cfg.prompts[0], /^\/opt\/host-packages\/prompts-extra-prompts-[a-f0-9]{8}\/\*\.md$/);
    assert.deepEqual(cfg.packages[4].extensions, ["!legacy.ts"]);
  });

  it("mirrors npm packages with hoisted transitive dependencies and prunes stale mounts on respawn", () => {
    const { fakeHome, hostAgentDir, fakePiConfigDir, sandboxDir } = setupHostPackageFixture();
    const { logger } = makeSilentLogger();

    const npmRoot = path.join(hostAgentDir, "npm", "node_modules");
    fs.mkdirSync(path.join(npmRoot, "custom-helper"), { recursive: true });
    fs.mkdirSync(path.join(npmRoot, "hoisted-direct"), { recursive: true });
    fs.mkdirSync(path.join(npmRoot, "@acme", "hoisted-leaf"), { recursive: true });
    fs.writeFileSync(path.join(npmRoot, "custom-helper", "package.json"), JSON.stringify({ name: "custom-helper", main: "index.cjs", dependencies: { "hoisted-direct": "1.0.0" } }));
    fs.writeFileSync(path.join(npmRoot, "custom-helper", "index.cjs"), "module.exports = require('hoisted-direct')();\n");
    fs.writeFileSync(path.join(npmRoot, "hoisted-direct", "package.json"), JSON.stringify({ name: "hoisted-direct", main: "index.cjs", dependencies: { "@acme/hoisted-leaf": "1.0.0" } }));
    fs.writeFileSync(path.join(npmRoot, "hoisted-direct", "index.cjs"), "module.exports = () => require('@acme/hoisted-leaf').val;\n");
    fs.writeFileSync(path.join(npmRoot, "@acme", "hoisted-leaf", "package.json"), JSON.stringify({ name: "@acme/hoisted-leaf", main: "index.cjs" }));
    fs.writeFileSync(path.join(npmRoot, "@acme", "hoisted-leaf", "index.cjs"), "module.exports = { val: 'resolved-from-staged' };\n");

    fs.writeFileSync(path.join(hostAgentDir, "settings.json"), JSON.stringify({ packages: ["npm:custom-helper@1.0.0"] }));
    const first = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, piConfigDir: fakePiConfigDir, logger });
    const cfg = JSON.parse(fs.readFileSync(path.join(first.agentDir, "settings.json"), "utf8"));
    const npmMount = first.hostPackageMounts.find((m) => m.containerPath === cfg.packages[3])!;
    assert.equal(createRequire(path.join(npmMount.hostPath, "package.json"))("./index.cjs"), "resolved-from-staged");

    // Stale staged packages removed on respawn
    fs.writeFileSync(path.join(hostAgentDir, "settings.json"), JSON.stringify({ packages: [] }));
    const second = prepareSandboxAgentDir({ sandboxDir, hostAgentDir, homeDir: fakeHome, piConfigDir: fakePiConfigDir, logger });
    assert.equal(second.hostPackageMounts.length, 0);
    assert.equal(fs.existsSync(npmMount.hostPath), false);
  });

  it("mounts host resources strictly read-only without :Z/:z and rejects unsafe hostPackageMounts", () => {
    const argv = buildPodmanRunArgs({
      imageTag: "localhost/pi-peer:000000000001",
      uid: 12345, gid: 12345, selinuxEnforcing: true, cpus: 4, memory: "4g",
      piConfigDir: "/opt/host/pi-orchestrator-config", agentDir: "/tmp/sandbox/agent-dir",
      hostAuthJsonPath: "/tmp/host-agent/auth.json", hostModelsJsonPath: "/tmp/host-agent/models.json",
      hostSkillsDir: "/tmp/sandbox/host-skills", hostAgentsSkillsDir: "/tmp/sandbox/host-agents-skills",
      hostAgentsDir: "/tmp/sandbox/host-agents", hostPromptsDir: "/tmp/sandbox/host-prompts",
      hostPackageMounts: [
        { hostPath: "/tmp/sandbox/host-packages/ponytail-00001111", containerPath: "/opt/host-packages/ponytail-00001111" }, // pragma: allowlist secret
        { hostPath: "/tmp/evil", containerPath: "/etc/evil" },
        { hostPath: "/tmp/trav", containerPath: "/opt/host-packages/../etc/passwd" },
      ],
      entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
      gitconfigSeedPath: "/tmp/sandbox/gitconfig.seed", workspacePath: "/tmp/sandbox/workspace",
      comsDir: "/tmp/host-coms", cname: "worker-1", project: "my-project", env: {},
    });

    assert.ok(argv.includes("/tmp/sandbox/host-skills:/home/peer/.pi/agent/skills:ro"));
    assert.ok(argv.includes("/tmp/sandbox/host-agents-skills:/home/peer/.agents/skills:ro"));
    assert.ok(argv.includes("/tmp/sandbox/host-agents:/home/peer/.pi/agent/agents:ro"));
    assert.ok(argv.includes("/tmp/sandbox/host-prompts:/home/peer/.pi/agent/prompts:ro"));
    assert.ok(argv.includes("/tmp/sandbox/host-packages/ponytail-00001111:/opt/host-packages/ponytail-00001111:ro")); // pragma: allowlist secret
    assert.equal(argv.some((a) => a.includes("/tmp/evil") || a.includes("/tmp/trav")), false);
    for (const arg of argv) {
      assert.doesNotMatch(arg, /:[zZ](?:,|$)/);
    }
  });
});
