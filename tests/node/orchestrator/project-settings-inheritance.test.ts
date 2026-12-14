/**
 * Regression tests for bounded canonical ancestor project-settings inheritance (#1790).
 * Run with: npx tsx --test tests/node/orchestrator/project-settings-inheritance.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  clearAllDangerousSessionApprovals,
  clearBranchCache,
  clearTrackedSettingsCache,
  evaluateBashPolicy,
} from "../../../extensions/orchestrator/bash-policy.js";
import {
  clearSettingsCache,
  getEffectiveSettingsLayers,
  getSetting,
  getSettingsPath,
  resolveEffectiveOutsideCwdAccess,
  resolveProjectSettingsRoots,
  resolveSetting,
  resolveSettingForScope,
  setGlobalSettingsPath,
  setRepoRootResolverForTests,
  updateSetting,
  writeSettingsFile,
} from "../../../extensions/orchestrator/project-settings.js";
import { buildSettingBreakdown } from "../../../extensions/orchestrator/settings-tui-helpers.js";
import { collectSettings } from "../../../scripts/pidash-api.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const GIT_ENV = isolatedGitEnv();

function initRepo(dir: string, branch = "main"): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", branch], { cwd: dir, env: GIT_ENV, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, env: GIT_ENV, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir, env: GIT_ENV, stdio: "ignore" });
}

function writeProjectSettings(dir: string, settings: Record<string, unknown>): string {
  const piDir = join(dir, ".pi");
  mkdirSync(piDir, { recursive: true });
  const file = join(piDir, "pi-config-settings.json");
  writeFileSync(file, JSON.stringify(settings, null, 2));
  clearSettingsCache();
  return file;
}

afterEach(() => {
  setGlobalSettingsPath(null);
  setRepoRootResolverForTests(null);
  clearAllDangerousSessionApprovals();
  clearBranchCache();
  clearTrackedSettingsCache();
  clearSettingsCache();
});

describe("bounded canonical ancestor project-settings inheritance (#1790)", () => {
  it("inherits multiple project settings from enclosing parent repo with exact winning path", () => {
    const parent = makeTempDir("pi-inherit-multi-");
    initRepo(parent);
    const parentFile = writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      use_worktrees: true,
      commit_trailer: "Co-authored-by",
    });

    const nested = join(parent, "services", "app");
    initRepo(nested);

    for (const [key, expected] of [
      ["allow_push_to_protected_branches", true],
      ["dco", true],
      ["use_worktrees", true],
      ["commit_trailer", "Co-authored-by"],
    ] as const) {
      const resolved = resolveSetting(nested, key);
      assert.equal(resolved?.value, expected, `${key} value`);
      assert.equal(resolved?.source, "P", `${key} source`);
      assert.equal(realpathSync(resolved?.path ?? ""), realpathSync(parentFile), `${key} winning path`);
    }
  });

  it("enforces nearest-wins precedence across nested > parent > grandparent > env > global > default", () => {
    const gp = makeTempDir("pi-inherit-prec-");
    initRepo(gp);
    const gpFile = writeProjectSettings(gp, {
      dco: true,
      use_worktrees: true,
      commit_trailer: "GP-Trailer",
    });

    const parent = join(gp, "parent");
    initRepo(parent);
    const parentFile = writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      commit_trailer: "Parent-Trailer",
    });

    const nested = join(parent, "nested");
    initRepo(nested);
    const nestedFile = writeProjectSettings(nested, {
      dco: false,
    });

    const dco = resolveSetting(nested, "dco");
    assert.equal(dco?.value, false);
    assert.equal(dco?.source, "P");
    assert.equal(realpathSync(dco?.path ?? ""), realpathSync(nestedFile));

    const trailer = resolveSetting(nested, "commit_trailer");
    assert.equal(trailer?.value, "Parent-Trailer");
    assert.equal(realpathSync(trailer?.path ?? ""), realpathSync(parentFile));

    const allowPush = resolveSetting(nested, "allow_push_to_protected_branches");
    assert.equal(allowPush?.value, true);
    assert.equal(realpathSync(allowPush?.path ?? ""), realpathSync(parentFile));

    const wt = resolveSetting(nested, "use_worktrees");
    assert.equal(wt?.value, true);
    assert.equal(realpathSync(wt?.path ?? ""), realpathSync(gpFile));
  });

  it("enforces bash-policy uniformly for both git -C <nested> and cwd=<nested>", async () => {
    const parent = makeTempDir("pi-inherit-bash-");
    initRepo(parent, "main");
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      use_worktrees: true,
      commit_trailer: "Assisted-by",
    });

    const nested = join(parent, "services", "app");
    initRepo(nested, "main");

    // git -C <nested> from parent cwd: inherits allow_push_to_protected_branches, dco, commit_trailer, and use_worktrees
    const viaGitCCommit = await evaluateBashPolicy({
      command: 'git -C services/app commit -m "nested update\n\nAssisted-by: PI (test-model)"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(viaGitCCommit.action, "allow");
    assert.match(viaGitCCommit.modifiedCommand ?? "", /--signoff/);

    const viaCdCommit = await evaluateBashPolicy({
      command: 'cd services/app && git commit -m "nested cd update"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(viaCdCommit.action, "allow");
    assert.match(viaCdCommit.modifiedCommand ?? "", /--signoff/);
    assert.match(viaCdCommit.modifiedCommand ?? "", /Assisted-by: PI \(/);

    const viaGitCPush = await evaluateBashPolicy({
      command: "git -C services/app push origin main",
      cwd: parent,
      agentName: "git-expert",
    });
    assert.equal(viaGitCPush.action, "allow");

    const viaGitCSwitch = await evaluateBashPolicy({
      command: "git -C services/app switch -c feat/x",
      cwd: parent,
      agentName: "git-expert",
    });
    assert.equal(viaGitCSwitch.action, "block");
    assert.match(viaGitCSwitch.reason, /use_worktrees/);

    // cwd=<nested> directly
    const viaNestedCwdCommit = await evaluateBashPolicy({
      command: 'git commit -m "direct nested cwd update"',
      cwd: nested,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(viaNestedCwdCommit.action, "allow");
    assert.match(viaNestedCwdCommit.modifiedCommand ?? "", /--signoff/);
    assert.match(viaNestedCwdCommit.modifiedCommand ?? "", /Assisted-by: PI \(/);

    const viaNestedCwdPush = await evaluateBashPolicy({
      command: "git push origin main",
      cwd: nested,
      agentName: "git-expert",
    });
    assert.equal(viaNestedCwdPush.action, "allow");
  });

  it("honors explicit nested allow_push_to_protected_branches: false override over parent true", async () => {
    const parent = makeTempDir("pi-inherit-override-");
    initRepo(parent, "main");
    writeProjectSettings(parent, { allow_push_to_protected_branches: true });

    const nested = join(parent, "services", "app");
    initRepo(nested, "main");
    writeProjectSettings(nested, { allow_push_to_protected_branches: false });

    const commitRes = await evaluateBashPolicy({
      command: 'git -C services/app commit -m "blocked"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "block");
    assert.match(commitRes.reason, /Cannot commit to 'main'/);

    const pushRes = await evaluateBashPolicy({
      command: "git push origin main",
      cwd: nested,
      agentName: "git-expert",
    });
    assert.equal(pushRes.action, "block");
    assert.match(pushRes.reason, /Cannot push to 'main'/);
  });

  it("enforces most-restrictive-wins for outside_cwd_access across all ancestor layers and global", () => {
    const gp = makeTempDir("pi-inherit-outside-");
    initRepo(gp);
    const gpFile = writeProjectSettings(gp, { outside_cwd_access: "deny" });

    const parent = join(gp, "parent");
    initRepo(parent);
    writeProjectSettings(parent, { outside_cwd_access: "ask" });

    const nested = join(parent, "nested");
    initRepo(nested);
    writeProjectSettings(nested, { outside_cwd_access: "allow" });

    const resolved = resolveSetting(nested, "outside_cwd_access", { verifyFresh: true });
    assert.equal(resolved?.value, "deny");
    assert.equal(resolved?.source, "P");
    assert.equal(realpathSync(resolved?.path ?? ""), realpathSync(gpFile));
    assert.equal(resolveEffectiveOutsideCwdAccess(nested, {}), "deny");

    // Global deny beats weaker ancestor ask
    const globalDir = makeTempDir("pi-inherit-outside-global-");
    const globalFile = join(globalDir, "pi-config-settings.json");
    writeFileSync(globalFile, JSON.stringify({ outside_cwd_access: "deny" }));
    setGlobalSettingsPath(globalFile);

    const parent2 = makeTempDir("pi-inherit-outside-g2-");
    initRepo(parent2);
    writeProjectSettings(parent2, { outside_cwd_access: "ask" });
    const nested2 = join(parent2, "nested");
    initRepo(nested2);
    writeProjectSettings(nested2, { outside_cwd_access: "allow" });

    const resolvedG = resolveSetting(nested2, "outside_cwd_access", { verifyFresh: true });
    assert.equal(resolvedG?.value, "deny");
    assert.equal(resolvedG?.source, "G");
    assert.equal(resolveEffectiveOutsideCwdAccess(nested2, {}), "deny");
  });

  it("ignores global_only keys in ancestor project settings", () => {
    const parent = makeTempDir("pi-inherit-globalonly-");
    initRepo(parent);
    writeProjectSettings(parent, {
      coms_peer_sandbox: "podman",
      auto_afk_minutes: 15,
      dco: true,
    });

    const nested = join(parent, "nested");
    initRepo(nested);

    assert.equal(getSetting(nested, "dco"), true);
    assert.equal(resolveSetting(nested, "coms_peer_sandbox")?.source, "D");
    assert.equal(getSetting(nested, "coms_peer_sandbox"), "off");
    assert.equal(resolveSetting(nested, "auto_afk_minutes")?.source, "D");
    assert.equal(getSetting(nested, "auto_afk_minutes"), 0);
  });

  it("stops strictly before .pi directory components (.pi/tmp and .pi/sandboxes isolation)", () => {
    const enclosing = makeTempDir("pi-inherit-dotpi-");
    initRepo(enclosing);
    writeProjectSettings(enclosing, {
      allow_push_to_protected_branches: true,
      dco: true,
      outside_cwd_access: "deny",
    });

    const tmpNested = join(enclosing, ".pi", "tmp", "run-1", "subrepo");
    initRepo(tmpNested);
    assert.equal(getSetting(tmpNested, "allow_push_to_protected_branches"), false);
    assert.equal(getSetting(tmpNested, "dco"), false);
    assert.equal(resolveEffectiveOutsideCwdAccess(tmpNested, {}), "allow");

    const sandboxNested = join(enclosing, ".pi", "sandboxes", "peer-1", "workspace");
    initRepo(sandboxNested);
    assert.equal(getSetting(sandboxNested, "allow_push_to_protected_branches"), false);
    assert.equal(getSetting(sandboxNested, "dco"), false);
  });

  it("never treats $HOME/.pi/pi-config-settings.json as an ancestor project layer", () => {
    const fakeHome = makeTempDir("pi-inherit-home-");
    writeProjectSettings(fakeHome, { dco: true });

    const repo = join(fakeHome, "my-repo");
    initRepo(repo);

    const prevHome = process.env.HOME;
    const prevDco = process.env.PI_DCO;
    try {
      process.env.HOME = fakeHome;
      process.env.PI_DCO = "false";
      setGlobalSettingsPath(null);
      clearSettingsCache();

      // If $HOME were treated as a project layer, P (true) would beat E (false).
      // Because $HOME is a hard stop boundary, E (false) wins over G (true).
      const withEnv = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(withEnv?.value, false);
      assert.equal(withEnv?.source, "E");

      delete process.env.PI_DCO;
      clearSettingsCache();
      const withoutEnv = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(withoutEnv?.value, true);
      assert.equal(withoutEnv?.source, "G");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevDco === undefined) delete process.env.PI_DCO;
      else process.env.PI_DCO = prevDco;
      clearSettingsCache();
    }
  });

  it("stops strictly before TMPDIR boundary", () => {
    const customTmp = makeTempDir("pi-inherit-tmpdir-");
    writeProjectSettings(customTmp, { dco: true });

    const repo = join(customTmp, "subrepo");
    initRepo(repo);

    const prevTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = customTmp;
      clearSettingsCache();

      assert.equal(getSetting(repo, "dco"), false);
      assert.equal(
        resolveProjectSettingsRoots(repo).some((r) => realpathSync(r) === realpathSync(customTmp)),
        false,
      );
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      clearSettingsCache();
    }
  });

  it("stops strictly before GIT_CEILING_DIRECTORIES boundary", () => {
    const parent = makeTempDir("pi-inherit-ceiling-");
    initRepo(parent);
    writeProjectSettings(parent, { dco: true, allow_push_to_protected_branches: true });

    const nested = join(parent, "nested");
    initRepo(nested);

    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.GIT_CEILING_DIRECTORIES = parent;
      clearSettingsCache();

      assert.equal(getSetting(nested, "dco"), false);
      assert.equal(getSetting(nested, "allow_push_to_protected_branches"), false);
    } finally {
      if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      clearSettingsCache();
    }
  });

  it("rejects symlink escape from parent project to external repo", async () => {
    const base = makeTempDir("pi-inherit-symlink-");
    const parent = join(base, "parent");
    const external = join(base, "external");
    initRepo(parent, "main");
    writeProjectSettings(parent, { allow_push_to_protected_branches: true, dco: true });
    initRepo(external, "main");

    const link = join(parent, "escape-link");
    symlinkSync(external, link, "dir");

    assert.equal(getSetting(link, "allow_push_to_protected_branches"), false);
    assert.equal(getSetting(link, "dco"), false);

    const commitRes = await evaluateBashPolicy({
      command: 'git -C escape-link commit -m "escape attempt"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "block");
    assert.match(commitRes.reason, /Cannot commit to 'main'/);
  });

  it("keeps writes and resolveSettingForScope('project') isolated to immediate nested repo root", () => {
    const parent = makeTempDir("pi-inherit-write-");
    initRepo(parent);
    const parentFile = writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
    });
    const parentBefore = readFileSync(parentFile, "utf8");

    const nested = join(parent, "nested");
    initRepo(nested);

    // Target path for writes stays inside nested repo, never parent.
    assert.equal(realpathSync(dirname(dirname(getSettingsPath(nested)))), realpathSync(nested));
    assert.equal(getSettingsPath(nested), join(realpathSync(nested), ".pi", "pi-config-settings.json"));

    // resolveSettingForScope('project') inspects only immediate project file.
    const scoped = resolveSettingForScope(nested, "dco", "project");
    assert.equal(scoped?.source, "D");
    assert.equal(scoped?.value, false);

    // updateSetting / writeSettingsFile writes only to nested repo file.
    const updateRes = updateSetting(nested, "project", "use_worktrees", true);
    assert.equal(updateRes.ok, true);
    const nestedFile = getSettingsPath(nested);
    assert.equal(JSON.parse(readFileSync(nestedFile, "utf8")).use_worktrees, true);
    assert.equal(readFileSync(parentFile, "utf8"), parentBefore);

    writeSettingsFile(nestedFile, { use_worktrees: false });
    assert.equal(JSON.parse(readFileSync(nestedFile, "utf8")).use_worktrees, false);
    assert.equal(readFileSync(parentFile, "utf8"), parentBefore);
  });

  it("exposes inherited project settings and outside_cwd_access most-restrictive-wins via /api/settings and buildSettingBreakdown", () => {
    const parent = makeTempDir("pi-inherit-api-");
    initRepo(parent);
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      outside_cwd_access: "deny",
    });

    const nested = join(parent, "services", "app");
    initRepo(nested);
    writeProjectSettings(nested, {
      dco: false,
      outside_cwd_access: "allow",
    });

    const apiPayload = collectSettings(nested, null, null);
    const byKey = new Map(apiPayload.settings.map((s) => [s.key, s]));

    assert.equal(byKey.get("allow_push_to_protected_branches")?.effective, true);
    assert.equal(byKey.get("allow_push_to_protected_branches")?.source, "P");
    assert.equal(byKey.get("dco")?.effective, false);
    assert.equal(byKey.get("dco")?.source, "P");
    assert.equal(byKey.get("outside_cwd_access")?.effective, "deny");
    assert.equal(byKey.get("outside_cwd_access")?.source, "P");

    const effectiveLayers = getEffectiveSettingsLayers(nested, { verifyFresh: true });
    assert.equal(effectiveLayers.project.allow_push_to_protected_branches, true);
    assert.equal(effectiveLayers.project.dco, false);
    assert.equal(effectiveLayers.project.outside_cwd_access, "deny");

    const breakdown = buildSettingBreakdown(nested, "outside_cwd_access");
    assert.equal(breakdown?.effective, "deny");
    assert.equal(breakdown?.source, "P");
  });

  it("walks bottom-to-top from cwd for plain non-git folders (Y overrides X, Z inherits X) across git and non-git settings", () => {
    const folderX = makeTempDir("pi-inherit-plain-x-");
    const xFile = writeProjectSettings(folderX, {
      allow_push_to_protected_branches: true,
      dco: true,
      commit_trailer: "X-Trailer",
      advisor_enabled: true,
      log_coms: "debug",
    });

    const folderY = join(folderX, "Y");
    mkdirSync(folderY, { recursive: true });
    const yFile = writeProjectSettings(folderY, {
      dco: false,
      commit_trailer: "Y-Trailer",
      log_coms: "warn",
    });

    const folderZ = join(folderX, "Z");
    mkdirSync(folderZ, { recursive: true });

    // Running in Y: Y wins for keys it defines, falls back to X for unset keys.
    assert.equal(getSetting(folderY, "dco"), false);
    assert.equal(realpathSync(resolveSetting(folderY, "dco")?.path ?? ""), realpathSync(yFile));
    assert.equal(getSetting(folderY, "commit_trailer"), "Y-Trailer");
    assert.equal(getSetting(folderY, "log_coms"), "warn");
    assert.equal(getSetting(folderY, "allow_push_to_protected_branches"), true);
    assert.equal(realpathSync(resolveSetting(folderY, "allow_push_to_protected_branches")?.path ?? ""), realpathSync(xFile));
    assert.equal(getSetting(folderY, "advisor_enabled"), true);
    assert.equal(realpathSync(resolveSetting(folderY, "advisor_enabled")?.path ?? ""), realpathSync(xFile));

    // Subdirectory inside Y still hits Y first, then X.
    const deepInY = join(folderY, "nested-sub", "leaf");
    mkdirSync(deepInY, { recursive: true });
    assert.equal(getSetting(deepInY, "dco"), false);
    assert.equal(getSetting(deepInY, "advisor_enabled"), true);

    // Running in Z (no settings): inherits X's git and non-git settings.
    assert.equal(getSetting(folderZ, "allow_push_to_protected_branches"), true);
    assert.equal(getSetting(folderZ, "dco"), true);
    assert.equal(getSetting(folderZ, "commit_trailer"), "X-Trailer");
    assert.equal(getSetting(folderZ, "advisor_enabled"), true);
    assert.equal(getSetting(folderZ, "log_coms"), "debug");
    assert.equal(realpathSync(resolveSetting(folderZ, "advisor_enabled")?.path ?? ""), realpathSync(xFile));
  });

  it("honors a plain subfolder Y's own settings inside a git repo X and targets writes to Y", () => {
    const repoX = makeTempDir("pi-inherit-repo-plain-y-");
    initRepo(repoX);
    const xFile = writeProjectSettings(repoX, {
      dco: true,
      advisor_enabled: true,
    });
    const xBefore = readFileSync(xFile, "utf8");

    const folderY = join(repoX, "packages", "subpkg");
    mkdirSync(folderY, { recursive: true });
    const yFile = writeProjectSettings(folderY, {
      dco: false,
    });

    // Bottom-to-top from Y does NOT skip Y by jumping straight to repo root X.
    assert.equal(getSetting(folderY, "dco"), false);
    assert.equal(realpathSync(resolveSetting(folderY, "dco")?.path ?? ""), realpathSync(yFile));
    assert.equal(getSetting(folderY, "advisor_enabled"), true);
    assert.equal(realpathSync(resolveSetting(folderY, "advisor_enabled")?.path ?? ""), realpathSync(xFile));

    // Project-scope writes from Y target Y, never silently overwriting X.
    assert.equal(realpathSync(getSettingsPath(folderY)), realpathSync(yFile));
    assert.equal(resolveSettingForScope(folderY, "dco", "project")?.value, false);
    const yUpdateRes = updateSetting(folderY, "project", "log_coms", "debug");
    assert.equal(yUpdateRes.ok, true);
    assert.equal(JSON.parse(readFileSync(yFile, "utf8")).log_coms, "debug");
    assert.equal(readFileSync(xFile, "utf8"), xBefore);

    // Plain subfolder Z inside repo X without its own settings still writes to repo root X.
    const folderZ = join(repoX, "packages", "other");
    mkdirSync(folderZ, { recursive: true });
    assert.equal(realpathSync(getSettingsPath(folderZ)), realpathSync(xFile));
  });

  it("preserves out-of-tree linked git worktree inheritance from main checkout root", () => {
    const base = makeTempDir("pi-inherit-wt-");
    const mainRepo = join(base, "main-repo");
    const worktree = join(base, "linked-wt");
    initRepo(mainRepo, "main");
    const mainFile = writeProjectSettings(mainRepo, {
      dco: true,
      advisor_enabled: true,
    });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wt", worktree], { cwd: mainRepo, env: GIT_ENV });

    const wtSub = join(worktree, "src");
    mkdirSync(wtSub, { recursive: true });

    const dco = resolveSetting(wtSub, "dco");
    assert.equal(dco?.value, true);
    assert.equal(dco?.source, "P");
    assert.equal(realpathSync(dco?.path ?? ""), realpathSync(mainFile));
    assert.equal(getSetting(wtSub, "advisor_enabled"), true);

    // Local override inside the worktree wins over main checkout while unset keys fall back to main.
    writeProjectSettings(worktree, { dco: false });
    assert.equal(getSetting(wtSub, "dco"), false);
    assert.equal(getSetting(wtSub, "advisor_enabled"), true);
  });
});
