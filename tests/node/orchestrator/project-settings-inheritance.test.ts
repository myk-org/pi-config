/**
 * Focused single-behavior regression tests for bottom-to-top canonical directory
 * project-settings inheritance and security boundaries (#1790).
 * Run with: npx tsx --test tests/node/orchestrator/project-settings-inheritance.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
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
  getCachedSettingsLayers,
  getEffectiveSettingsLayers,
  getFilePathForScope,
  getGlobalSettingsPath,
  getSetting,
  getSettingsPath,
  nearestRealPath,
  resolveEffectiveOutsideCwdAccess,
  resolveProjectSettingsRoots,
  resolveSetting,
  resolveSettingForScope,
  setGlobalSettingsPath,
  setRepoRootResolverForTests,
  setSettingsLogger,
  setUserHomeResolverForTests,
  tryResolveMainCheckoutRoot,
  validateProjectSettingsWriteTarget,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  testMutateSetting as updateSetting,
  testMutateSettingsTransaction as updateSettingsTransaction,
  testWriteSettingsFile as writeSettingsFile,
} from "../helpers/settings-auth.js";
import { buildSettingBreakdown } from "../../../extensions/orchestrator/settings-tui-helpers.js";
import { runProjectTmpSweep } from "../../../extensions/orchestrator/tmp-cleanup.js";
import { loadToolPermissionLayers } from "../../../extensions/orchestrator/tool-permissions.js";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.js";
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
  setUserHomeResolverForTests(null);
  setSettingsLogger({});
  clearAllDangerousSessionApprovals();
  clearBranchCache();
  clearTrackedSettingsCache();
  clearSettingsCache();
});

describe("bottom-to-top project-settings inheritance (#1790)", () => {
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

  it("enforces nearest-wins precedence across nested > parent > grandparent", () => {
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
    const nestedFile = writeProjectSettings(nested, { dco: false });

    const dco = resolveSetting(nested, "dco");
    assert.equal(dco?.value, false);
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

  it("applies inherited git settings via bash-policy when targeting nested repo with git -C", async () => {
    const parent = makeTempDir("pi-inherit-bash-gitc-");
    initRepo(parent, "main");
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      use_worktrees: true,
      commit_trailer: "Assisted-by",
    });
    initRepo(join(parent, "services", "app"), "main");

    const commitRes = await evaluateBashPolicy({
      command: 'git -C services/app commit -m "nested update\n\nAssisted-by: PI (test-model)"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "allow");
    assert.match(commitRes.modifiedCommand ?? "", /--signoff/);

    const pushRes = await evaluateBashPolicy({
      command: "git -C services/app push origin main",
      cwd: parent,
      agentName: "git-expert",
    });
    assert.equal(pushRes.action, "allow");

    const switchRes = await evaluateBashPolicy({
      command: "git -C services/app switch -c feat/x",
      cwd: parent,
      agentName: "git-expert",
    });
    assert.equal(switchRes.action, "block");
    assert.match(switchRes.reason, /use_worktrees/);
  });

  it("applies inherited git settings via bash-policy when entering nested repo with cd", async () => {
    const parent = makeTempDir("pi-inherit-bash-cd-");
    initRepo(parent, "main");
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      commit_trailer: "Assisted-by",
    });
    initRepo(join(parent, "services", "app"), "main");

    const cdCommit = await evaluateBashPolicy({
      command: 'cd services/app && git commit -m "nested cd update"',
      cwd: parent,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(cdCommit.action, "allow");
    assert.match(cdCommit.modifiedCommand ?? "", /--signoff/);
    assert.match(cdCommit.modifiedCommand ?? "", /--trailer Assisted-by:/);
  });

  it("applies inherited git settings via bash-policy when session cwd is directly inside nested repo", async () => {
    const parent = makeTempDir("pi-inherit-bash-cwd-");
    initRepo(parent, "main");
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      commit_trailer: "Assisted-by",
    });
    const nested = join(parent, "services", "app");
    initRepo(nested, "main");

    const commitRes = await evaluateBashPolicy({
      command: 'git commit -m "direct nested cwd update"',
      cwd: nested,
      agentName: "git-expert",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "allow");
    assert.match(commitRes.modifiedCommand ?? "", /--signoff/);
    assert.match(commitRes.modifiedCommand ?? "", /--trailer Assisted-by:/);

    const pushRes = await evaluateBashPolicy({
      command: "git push origin main",
      cwd: nested,
      agentName: "git-expert",
    });
    assert.equal(pushRes.action, "allow");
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

  it("enforces most-restrictive-wins for outside_cwd_access across all ancestor project layers", () => {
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
  });

  it("lets global deny beat weaker ancestor outside_cwd_access settings", () => {
    const globalDir = makeTempDir("pi-inherit-outside-global-");
    const globalFile = join(globalDir, "pi-config-settings.json");
    writeFileSync(globalFile, JSON.stringify({ outside_cwd_access: "deny" }));
    setGlobalSettingsPath(globalFile);

    const parent = makeTempDir("pi-inherit-outside-g2-");
    initRepo(parent);
    writeProjectSettings(parent, { outside_cwd_access: "ask" });
    const nested = join(parent, "nested");
    initRepo(nested);
    writeProjectSettings(nested, { outside_cwd_access: "allow" });

    const resolved = resolveSetting(nested, "outside_cwd_access", { verifyFresh: true });
    assert.equal(resolved?.value, "deny");
    assert.equal(resolved?.source, "G");
    assert.equal(resolveEffectiveOutsideCwdAccess(nested, {}), "deny");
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

  it("stops strictly before TMPDIR boundary even when starting directly at TMPDIR", () => {
    const customTmp = makeTempDir("pi-inherit-tmpdir-");
    writeProjectSettings(customTmp, { dco: true });

    const repo = join(customTmp, "subrepo");
    initRepo(repo);

    const prevTmpdir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = customTmp;
      clearSettingsCache();

      assert.equal(getSetting(repo, "dco"), false);
      assert.equal(getSetting(customTmp, "dco"), false);
      assert.deepEqual(resolveProjectSettingsRoots(customTmp), []);
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      clearSettingsCache();
    }
  });

  it("stops strictly before GIT_CEILING_DIRECTORIES boundary even when starting at the ceiling dir", () => {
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
      assert.equal(getSetting(parent, "dco"), false);
      assert.deepEqual(resolveProjectSettingsRoots(parent), []);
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

  it("lets plain nested folder Y override X while falling back to X for unset git and non-git keys", () => {
    const folderX = makeTempDir("pi-inherit-plain-y-");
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

    assert.equal(getSetting(folderY, "dco"), false);
    assert.equal(realpathSync(resolveSetting(folderY, "dco")?.path ?? ""), realpathSync(yFile));
    assert.equal(getSetting(folderY, "commit_trailer"), "Y-Trailer");
    assert.equal(getSetting(folderY, "log_coms"), "warn");
    assert.equal(getSetting(folderY, "allow_push_to_protected_branches"), true);
    assert.equal(realpathSync(resolveSetting(folderY, "allow_push_to_protected_branches")?.path ?? ""), realpathSync(xFile));
    assert.equal(getSetting(folderY, "advisor_enabled"), true);
    assert.equal(realpathSync(resolveSetting(folderY, "advisor_enabled")?.path ?? ""), realpathSync(xFile));

    const deepInY = join(folderY, "nested-sub", "leaf");
    mkdirSync(deepInY, { recursive: true });
    assert.equal(getSetting(deepInY, "dco"), false);
    assert.equal(getSetting(deepInY, "advisor_enabled"), true);
  });

  it("inherits enclosing folder X git and non-git settings when plain folder Z has no settings", () => {
    const folderX = makeTempDir("pi-inherit-plain-z-");
    const xFile = writeProjectSettings(folderX, {
      allow_push_to_protected_branches: true,
      dco: true,
      commit_trailer: "X-Trailer",
      advisor_enabled: true,
      log_coms: "debug",
    });

    const folderZ = join(folderX, "Z");
    mkdirSync(folderZ, { recursive: true });

    assert.equal(getSetting(folderZ, "allow_push_to_protected_branches"), true);
    assert.equal(getSetting(folderZ, "dco"), true);
    assert.equal(getSetting(folderZ, "commit_trailer"), "X-Trailer");
    assert.equal(getSetting(folderZ, "advisor_enabled"), true);
    assert.equal(getSetting(folderZ, "log_coms"), "debug");
    assert.equal(realpathSync(resolveSetting(folderZ, "advisor_enabled")?.path ?? ""), realpathSync(xFile));
  });

  it("keeps repository security protections intact when a subfolder defines an unrelated key", () => {
    const repoX = makeTempDir("pi-inherit-repo-protect-");
    initRepo(repoX);
    writeProjectSettings(repoX, {
      dco: true,
      tool_permissions: { bash: "deny" },
      restricted_folders: ["secrets"],
    });

    const folderY = join(repoX, "packages", "subpkg");
    mkdirSync(folderY, { recursive: true });
    const yFile = writeProjectSettings(folderY, { dco: false });

    // Bottom-to-top reads honor Y's dco override.
    assert.equal(getSetting(folderY, "dco"), false);
    assert.equal(realpathSync(resolveSetting(folderY, "dco")?.path ?? ""), realpathSync(yFile));

    // Repo-anchored security readers AND project-scope writes stay unified on repo root X
    // so saved security rules always apply and subfolders cannot drop repo protections.
    const layers = getCachedSettingsLayers(folderY, { verifyFresh: true });
    assert.deepEqual(layers.project.restricted_folders, ["secrets"]);
    const permLayers = loadToolPermissionLayers(folderY);
    assert.equal(permLayers.some((l) => l.rules.bash === "deny"), true);
    assert.equal(realpathSync(dirname(dirname(getFilePathForScope("project", folderY)))), realpathSync(repoX));
    assert.equal(realpathSync(dirname(dirname(getSettingsPath(folderY)))), realpathSync(repoX));
  });

  it("keeps writes isolated to immediate nested repo while editors display inherited effective values", () => {
    const parent = makeTempDir("pi-inherit-write-");
    initRepo(parent);
    const parentFile = writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
    });
    const parentBefore = readFileSync(parentFile, "utf8");

    const nested = join(parent, "nested");
    initRepo(nested);

    assert.equal(realpathSync(dirname(dirname(getSettingsPath(nested)))), realpathSync(nested));

    // Editor scope resolution shows true inherited effective value while local stored remains unset.
    const scoped = resolveSettingForScope(nested, "dco", "project");
    assert.equal(scoped?.source, "P");
    assert.equal(scoped?.value, true);

    const payload = buildSettingsPayload(nested, "project");
    const dcoRow = payload.keys.find((k) => k.key === "dco");
    assert.equal(dcoRow?.effective, true);
    assert.equal(dcoRow?.source, "P");
    assert.equal(dcoRow?.stored, undefined);

    // Writes target nested repo file only, never parent.
    assert.equal(updateSetting(nested, "project", "use_worktrees", true).ok, true);
    const nestedFile = getFilePathForScope("project", nested);
    assert.equal(JSON.parse(readFileSync(nestedFile, "utf8")).use_worktrees, true);
    assert.equal(readFileSync(parentFile, "utf8"), parentBefore);

    writeSettingsFile(nestedFile, { use_worktrees: false });
    assert.equal(JSON.parse(readFileSync(nestedFile, "utf8")).use_worktrees, false);
    assert.equal(readFileSync(parentFile, "utf8"), parentBefore);
  });

  it("fails closed in updateSettingsTransaction when expectedFilePath or expectedRealPath drifts before commit", () => {
    const repo = makeTempDir("pi-inherit-toctou-");
    initRepo(repo);
    const targetA = join(repo, "pi-a");
    const targetB = join(repo, "pi-b");
    mkdirSync(targetA, { recursive: true });
    mkdirSync(targetB, { recursive: true });
    writeFileSync(join(targetA, "pi-config-settings.json"), JSON.stringify({ dco: false }));
    writeFileSync(join(targetB, "pi-config-settings.json"), JSON.stringify({ dco: false }));

    symlinkSync(targetA, join(repo, ".pi"), "dir");

    const approvedFile = getFilePathForScope("project", repo);
    const approvedReal = nearestRealPath(approvedFile);

    // Redirect .pi symlink from targetA -> targetB while approval prompt is open.
    rmSync(join(repo, ".pi"));
    symlinkSync(targetB, join(repo, ".pi"), "dir");

    const res = updateSettingsTransaction(
      repo,
      "project",
      [{ key: "dco", value: true, expected: { exists: true, value: false } }],
      { expectedFilePath: approvedFile, expectedRealPath: approvedReal },
    );
    assert.equal(res.ok, false);
    assert.equal(res.reason, "conflict");
    assert.equal(JSON.parse(readFileSync(join(targetB, "pi-config-settings.json"), "utf8")).dco, false);
  });

  it("refuses project-scope writes through a .pi symlink pointing to another project", () => {
    const base = makeTempDir("pi-inherit-write-other-proj-");
    const repoA = join(base, "repo-a");
    const repoB = join(base, "repo-b");
    initRepo(repoA);
    initRepo(repoB);
    const repoBFile = writeProjectSettings(repoB, { dco: false });

    symlinkSync(join(repoB, ".pi"), join(repoA, ".pi"), "dir");
    const res = updateSetting(repoA, "project", "dco", true);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "invalid");
    assert.equal(JSON.parse(readFileSync(repoBFile, "utf8")).dco, false);
  });

  it("fails validateProjectSettingsWriteTarget on isolated .pi/tmp/session without migrating legacy .jsonc", () => {
    const repo = makeTempDir("pi-inherit-precheck-nomigrate-");
    initRepo(repo);
    const repoPi = join(repo, ".pi");
    mkdirSync(repoPi, { recursive: true });
    const legacyFile = join(repoPi, "pi-config-settings.jsonc");
    writeFileSync(legacyFile, '{"dco": false}\n');

    const isolatedSession = join(repoPi, "tmp", "session");
    mkdirSync(isolatedSession, { recursive: true });

    const check = validateProjectSettingsWriteTarget(isolatedSession);
    assert.equal(check.ok, false);
    assert.equal(existsSync(legacyFile), true);
    assert.equal(existsSync(join(repoPi, "pi-config-settings.json")), false);
  });

  it("refuses project-scope writes into stop directories or symlinked global settings", () => {
    const stopDir = makeTempDir("pi-inherit-write-stop-");
    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.GIT_CEILING_DIRECTORIES = stopDir;
      clearSettingsCache();
      const stopRes = updateSetting(stopDir, "project", "dco", true);
      assert.equal(stopRes.ok, false);
      assert.equal(stopRes.reason, "invalid");
    } finally {
      if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      clearSettingsCache();
    }

    const fakeGlobalDir = makeTempDir("pi-inherit-write-global-");
    const fakeGlobalFile = join(fakeGlobalDir, "pi-config-settings.json");
    writeFileSync(fakeGlobalFile, JSON.stringify({ dco: false }));
    setGlobalSettingsPath(fakeGlobalFile);

    const repo = makeTempDir("pi-inherit-write-global-link-");
    initRepo(repo);
    symlinkSync(fakeGlobalDir, join(repo, ".pi"), "dir");

    const linkRes = updateSetting(repo, "project", "dco", true);
    assert.equal(linkRes.ok, false);
    assert.equal(linkRes.reason, "invalid");
    assert.match(String(linkRes.error), /Global scope/);
    assert.equal(JSON.parse(readFileSync(fakeGlobalFile, "utf8")).dco, false);
  });

  it("points to the Global scope when a project setting is saved in the home folder", () => {
    const fakeHome = makeTempDir("pi-inherit-write-home-");
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      setGlobalSettingsPath(null);
      clearSettingsCache();
      const res = updateSetting(fakeHome, "project", "dco", true);
      assert.equal(res.ok, false);
      assert.match(String(res.error), /global settings file.*Global scope/);
      assert.equal(existsSync(join(fakeHome, ".pi")), false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      clearSettingsCache();
    }
  });

  it("rejects prototype keys such as constructor in PI_OUTSIDE_CWD_ACCESS for buildSettingBreakdown", () => {
    const repo = makeTempDir("pi-inherit-proto-");
    initRepo(repo);

    const prevAccess = process.env.PI_OUTSIDE_CWD_ACCESS;
    const prevBoundary = process.env.PI_CWD_BOUNDARY_MODE;
    const prevSubagent = process.env.PI_SUBAGENT_CHILD;
    try {
      process.env.PI_OUTSIDE_CWD_ACCESS = "constructor";
      process.env.PI_SUBAGENT_CHILD = "1";
      process.env.PI_CWD_BOUNDARY_MODE = "deny";
      const breakdown = buildSettingBreakdown(repo, "outside_cwd_access");
      assert.equal(breakdown?.effective, "deny");
      assert.equal(breakdown?.source, "E");
    } finally {
      if (prevAccess === undefined) delete process.env.PI_OUTSIDE_CWD_ACCESS;
      else process.env.PI_OUTSIDE_CWD_ACCESS = prevAccess;
      if (prevBoundary === undefined) delete process.env.PI_CWD_BOUNDARY_MODE;
      else process.env.PI_CWD_BOUNDARY_MODE = prevBoundary;
      if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagent;
    }
  });

  it("still migrates a repo's own legacy .jsonc when session starts inside an ordinary subfolder", () => {
    const repo = makeTempDir("pi-inherit-own-migrate-");
    initRepo(repo);
    const repoPi = join(repo, ".pi");
    mkdirSync(repoPi, { recursive: true });
    writeFileSync(join(repoPi, "pi-config-settings.jsonc"), '{"dco": true}\n');

    const sub = join(repo, "src", "nested");
    mkdirSync(sub, { recursive: true });

    assert.equal(getSetting(sub, "dco"), true);
    assert.equal(existsSync(join(repoPi, "pi-config-settings.json")), true);
  });

  it("blocks linked worktrees behind GIT_CEILING_DIRECTORIES even when HOME is inside the ceiling", () => {
    const base = makeTempDir("pi-inherit-wt-home-ceil-");
    const mainRepo = join(base, "outside-main");
    initRepo(mainRepo, "main");
    writeProjectSettings(mainRepo, { dco: true });

    const ceiling = join(base, "ceiling");
    const fakeHome = join(ceiling, "home");
    const wt = join(fakeHome, "wt");
    mkdirSync(fakeHome, { recursive: true });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/hc", wt], { cwd: mainRepo, env: GIT_ENV });

    const prevHome = process.env.HOME;
    const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
    try {
      process.env.HOME = fakeHome;
      process.env.GIT_CEILING_DIRECTORIES = ceiling;
      clearSettingsCache();
      assert.equal(getSetting(wt, "dco"), false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      clearSettingsCache();
    }
  });

  it("ignores symlinked .pi pointing to global settings in tmp-cleanup so PI_PROJECT_TMP_MAX_SIZE=0 wins", async () => {
    const fakeGlobalDir = makeTempDir("pi-inherit-tmp-glink-");
    const fakeGlobalFile = join(fakeGlobalDir, "pi-config-settings.json");
    writeFileSync(fakeGlobalFile, JSON.stringify({ project_tmp_max_size: "1MB" }));
    setGlobalSettingsPath(fakeGlobalFile);

    const repo = makeTempDir("pi-inherit-tmp-glink-repo-");
    initRepo(repo);
    symlinkSync(fakeGlobalDir, join(repo, ".pi"), "dir");

    const prevEnv = process.env.PI_PROJECT_TMP_MAX_SIZE;
    try {
      process.env.PI_PROJECT_TMP_MAX_SIZE = "0";
      const res = await runProjectTmpSweep(repo);
      assert.equal(res.skipped, "disabled");
      assert.equal(res.deleted, 0);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_PROJECT_TMP_MAX_SIZE;
      else process.env.PI_PROJECT_TMP_MAX_SIZE = prevEnv;
    }
  });

  it("shares primary submodule checkout root for a linked worktree of a submodule", () => {
    const base = makeTempDir("pi-inherit-submod-wt-");
    const subSource = join(base, "sub-src");
    initRepo(subSource, "main");
    const superRepo = join(base, "super");
    initRepo(superRepo, "main");
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub"],
      { cwd: superRepo, env: GIT_ENV },
    );

    const subCheckout = join(superRepo, "vendor", "sub");
    writeProjectSettings(subCheckout, { dco: true });
    const subWt = join(base, "sub-wt");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/subwt", subWt], { cwd: subCheckout, env: GIT_ENV });

    assert.equal(realpathSync(tryResolveMainCheckoutRoot(subWt) ?? ""), realpathSync(subCheckout));
    assert.equal(getSetting(subWt, "dco"), true);
  });

  it("refuses project-scope writes from .pi/tmp/session without editing or migrating enclosing repo settings", () => {
    const repo = makeTempDir("pi-inherit-tmp-write-refuse-");
    initRepo(repo);
    const repoPi = join(repo, ".pi");
    mkdirSync(repoPi, { recursive: true });
    const legacyFile = join(repoPi, "pi-config-settings.jsonc");
    writeFileSync(legacyFile, '{"dco": false}\n');

    const isolatedSession = join(repoPi, "tmp", "session");
    mkdirSync(isolatedSession, { recursive: true });

    const res = updateSetting(isolatedSession, "project", "dco", true);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "invalid");
    assert.equal(existsSync(legacyFile), true, "enclosing repo legacy .jsonc must not be migrated");
    assert.equal(existsSync(join(repoPi, "pi-config-settings.json")), false, "enclosing repo .json must not be created");
  });

  it("migrates own repo legacy .jsonc even after an earlier read-only nested repo lookup cached it absent", () => {
    const parent = makeTempDir("pi-inherit-cache-migrate-");
    initRepo(parent);
    const parentPi = join(parent, ".pi");
    mkdirSync(parentPi, { recursive: true });
    writeFileSync(join(parentPi, "pi-config-settings.jsonc"), '{"dco": true}\n');

    const nested = join(parent, "nested");
    initRepo(nested);
    // Step 1: nested repo read-only lookup sees parent as non-migrating ancestor (caches absent).
    assert.equal(getSetting(nested, "dco"), false);
    assert.equal(existsSync(join(parentPi, "pi-config-settings.json")), false);

    // Step 2: ordinary subfolder of parent MUST still migrate parent's legacy .jsonc immediately (no cache clear).
    const parentSub = join(parent, "src");
    mkdirSync(parentSub, { recursive: true });
    assert.equal(getSetting(parentSub, "dco"), true);
    assert.equal(existsSync(join(parentPi, "pi-config-settings.json")), true);
  });

  it("detects a redirected working-directory symlink immediately on verifyFresh outside_cwd_access checks", () => {
    const base = makeTempDir("pi-inherit-symlink-redirect-");
    const repoAllow = join(base, "repo-allow");
    const repoDeny = join(base, "repo-deny");
    initRepo(repoAllow);
    initRepo(repoDeny);
    writeProjectSettings(repoAllow, { outside_cwd_access: "allow" });
    writeProjectSettings(repoDeny, { outside_cwd_access: "deny" });

    const linkCwd = join(base, "active-cwd");
    symlinkSync(repoAllow, linkCwd, "dir");
    assert.equal(resolveEffectiveOutsideCwdAccess(linkCwd, {}), "allow");

    // Redirect symlink from repoAllow -> repoDeny without clearing cache.
    rmSync(linkCwd);
    symlinkSync(repoDeny, linkCwd, "dir");
    assert.equal(resolveEffectiveOutsideCwdAccess(linkCwd, {}), "deny");
  });

  it("resolves submodule primary checkout when core.worktree lives in config.worktree with extensions.worktreeConfig=yes", () => {
    const base = makeTempDir("pi-inherit-submod-wtcfg-");
    const subSource = join(base, "sub-src");
    initRepo(subSource, "main");
    const superRepo = join(base, "super");
    initRepo(superRepo, "main");
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub"],
      { cwd: superRepo, env: GIT_ENV },
    );

    const subCheckout = join(superRepo, "vendor", "sub");
    const subCommon = join(superRepo, ".git", "modules", "vendor", "sub");
    const currentWorktreeCfg = execFileSync(
      "git",
      ["config", "--file", join(subCommon, "config"), "--get", "core.worktree"],
      { encoding: "utf8", env: GIT_ENV },
    ).trim();
    execFileSync("git", ["config", "--file", join(subCommon, "config"), "extensions.worktreeConfig", "yes"], { env: GIT_ENV });
    execFileSync("git", ["config", "--file", join(subCommon, "config"), "--unset", "core.worktree"], { env: GIT_ENV });
    execFileSync("git", ["config", "--file", join(subCommon, "config.worktree"), "core.worktree", currentWorktreeCfg], { env: GIT_ENV });

    const subWt = join(base, "sub-wt-cfg");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wtcfg", subWt], { cwd: subCheckout, env: GIT_ENV });

    assert.equal(realpathSync(tryResolveMainCheckoutRoot(subWt, { verifyFresh: true }) ?? ""), realpathSync(subCheckout));
  });

  it("ignores stale submodule config.worktree when extensions.worktreeConfig is disabled", () => {
    const base = makeTempDir("pi-inherit-submod-wtcfg-off-");
    const subSource = join(base, "sub-src");
    initRepo(subSource, "main");
    const superRepo = join(base, "super");
    initRepo(superRepo, "main");
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub"],
      { cwd: superRepo, env: GIT_ENV },
    );

    const subCheckout = join(superRepo, "vendor", "sub");
    const subCommon = join(superRepo, ".git", "modules", "vendor", "sub");
    const currentWorktreeCfg = execFileSync(
      "git",
      ["config", "--file", join(subCommon, "config"), "--get", "core.worktree"],
      { encoding: "utf8", env: GIT_ENV },
    ).trim();
    execFileSync("git", ["config", "--file", join(subCommon, "config"), "extensions.worktreeConfig", "false"], { env: GIT_ENV });
    execFileSync("git", ["config", "--file", join(subCommon, "config"), "core.worktree", currentWorktreeCfg], { env: GIT_ENV });
    execFileSync("git", ["config", "--file", join(subCommon, "config.worktree"), "core.worktree", "/nonexistent/stale-target"], { env: GIT_ENV });

    const subWt = join(base, "sub-wt-cfg-off");
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wtcfg-off", subWt], { cwd: subCheckout, env: GIT_ENV });

    assert.equal(realpathSync(tryResolveMainCheckoutRoot(subWt, { verifyFresh: true }) ?? ""), realpathSync(subCheckout));
  });

  it("does not migrate legacy global .jsonc when validating a project write target", () => {
    const fakeHome = makeTempDir("pi-inherit-global-nomigrate-");
    const homePi = join(fakeHome, ".pi");
    mkdirSync(homePi, { recursive: true });
    const legacyGlobal = join(homePi, "pi-config-settings.jsonc");
    writeFileSync(legacyGlobal, '{"dco": true}\n');

    const repo = join(fakeHome, "repo");
    initRepo(repo);

    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      setGlobalSettingsPath(null);
      clearSettingsCache();

      const res = validateProjectSettingsWriteTarget(repo);
      assert.equal(res.ok, true);
      assert.equal(existsSync(legacyGlobal), true);
      assert.equal(existsSync(join(homePi, "pi-config-settings.json")), false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      clearSettingsCache();
    }
  });

  it("recomputes outside_cwd_access immediately when a GIT_CEILING_DIRECTORIES symlink is retargeted", () => {
    const base = makeTempDir("pi-inherit-ceil-retarget-");
    const parent = join(base, "parent");
    const unrelated = join(base, "unrelated");
    initRepo(parent);
    mkdirSync(unrelated, { recursive: true });
    writeProjectSettings(parent, { outside_cwd_access: "deny" });

    const nested = join(parent, "nested");
    initRepo(nested);

    const ceilLink = join(base, "ceil-link");
    symlinkSync(parent, ceilLink, "dir");

    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CEILING_DIRECTORIES: ceilLink };
    assert.equal(resolveEffectiveOutsideCwdAccess(nested, env), "allow");

    // Retarget ceiling symlink away from parent without clearing cache: parent's deny must apply immediately.
    rmSync(ceilLink);
    symlinkSync(unrelated, ceilLink, "dir");
    assert.equal(resolveEffectiveOutsideCwdAccess(nested, env), "deny");
  });

  it("excludes a project settings file symlinked to legacy global .jsonc so env overrides still win", () => {
    const fakeHome = makeTempDir("pi-inherit-legacy-galias-");
    const homePi = join(fakeHome, ".pi");
    mkdirSync(homePi, { recursive: true });
    const legacyGlobal = join(homePi, "pi-config-settings.jsonc");
    writeFileSync(legacyGlobal, '{"dco": true}\n');

    const repo = join(fakeHome, "repo");
    initRepo(repo);
    const repoPi = join(repo, ".pi");
    mkdirSync(repoPi, { recursive: true });
    symlinkSync(legacyGlobal, join(repoPi, "pi-config-settings.json"));

    const prevHome = process.env.HOME;
    const prevDco = process.env.PI_DCO;
    try {
      process.env.HOME = fakeHome;
      process.env.PI_DCO = "false";
      setGlobalSettingsPath(null);
      clearSettingsCache();

      const resolved = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(resolved?.value, false);
      assert.equal(resolved?.source, "E");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevDco === undefined) delete process.env.PI_DCO;
      else process.env.PI_DCO = prevDco;
      clearSettingsCache();
    }
  });

  it("excludes a project settings file hard-linked to legacy global .jsonc so env overrides still win", () => {
    const fakeHome = makeTempDir("pi-inherit-hardlink-galias-");
    const homePi = join(fakeHome, ".pi");
    mkdirSync(homePi, { recursive: true });
    const legacyGlobal = join(homePi, "pi-config-settings.jsonc");
    writeFileSync(legacyGlobal, '{"dco": true}\n');

    const repo = join(fakeHome, "repo");
    initRepo(repo);
    const repoPi = join(repo, ".pi");
    mkdirSync(repoPi, { recursive: true });
    linkSync(legacyGlobal, join(repoPi, "pi-config-settings.json"));

    const prevHome = process.env.HOME;
    const prevDco = process.env.PI_DCO;
    try {
      process.env.HOME = fakeHome;
      process.env.PI_DCO = "false";
      setGlobalSettingsPath(null);
      clearSettingsCache();

      // Step 1: hard link to legacy global .jsonc must not bypass env override.
      const beforeMigrate = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(beforeMigrate?.value, false);
      assert.equal(beforeMigrate?.source, "E");

      // Step 2: trigger global migration directly (.jsonc -> .jsonc.migrated), clear cache,
      // and verify the hard-linked project file still matches the migrated global inode.
      getGlobalSettingsPath();
      assert.equal(existsSync(join(homePi, "pi-config-settings.jsonc.migrated")), true);
      clearSettingsCache();
      const afterMigrate = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(afterMigrate?.value, false);
      assert.equal(afterMigrate?.source, "E");
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevDco === undefined) delete process.env.PI_DCO;
      else process.env.PI_DCO = prevDco;
      clearSettingsCache();
    }
  });

  it("exposes inherited project settings and outside_cwd_access most-restrictive-wins via /api/settings", () => {
    const parent = makeTempDir("pi-inherit-api-");
    initRepo(parent);
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      outside_cwd_access: "deny",
    });

    const nested = join(parent, "services", "app");
    initRepo(nested);
    writeProjectSettings(nested, { dco: false, outside_cwd_access: "allow" });

    const apiPayload = collectSettings(nested, null, null);
    const byKey = new Map(apiPayload.settings.map((s) => [s.key, s]));

    assert.equal(byKey.get("allow_push_to_protected_branches")?.effective, true);
    assert.equal(byKey.get("allow_push_to_protected_branches")?.source, "P");
    assert.equal(byKey.get("dco")?.effective, false);
    assert.equal(byKey.get("dco")?.source, "P");
    assert.equal(byKey.get("outside_cwd_access")?.effective, "deny");
    assert.equal(byKey.get("outside_cwd_access")?.source, "P");
  });

  it("merges effective project layers via getEffectiveSettingsLayers", () => {
    const parent = makeTempDir("pi-inherit-layers-");
    initRepo(parent);
    writeProjectSettings(parent, {
      allow_push_to_protected_branches: true,
      dco: true,
      outside_cwd_access: "deny",
    });

    const nested = join(parent, "services", "app");
    initRepo(nested);
    writeProjectSettings(nested, { dco: false, outside_cwd_access: "allow" });

    const effectiveLayers = getEffectiveSettingsLayers(nested, { verifyFresh: true });
    assert.equal(effectiveLayers.project.allow_push_to_protected_branches, true);
    assert.equal(effectiveLayers.project.dco, false);
    assert.equal(effectiveLayers.project.outside_cwd_access, "deny");
  });

  it("gates PI_CWD_BOUNDARY_MODE to child sessions and parses PI_OUTSIDE_CWD_ACCESS case-insensitively in buildSettingBreakdown", () => {
    const repo = makeTempDir("pi-inherit-breakdown-");
    initRepo(repo);

    const prevBoundary = process.env.PI_CWD_BOUNDARY_MODE;
    const prevAccess = process.env.PI_OUTSIDE_CWD_ACCESS;
    const prevSubagent = process.env.PI_SUBAGENT_CHILD;
    const prevPeer = process.env.PI_COMS_SUPERVISED_PEER;
    try {
      delete process.env.PI_OUTSIDE_CWD_ACCESS;
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_COMS_SUPERVISED_PEER;
      process.env.PI_CWD_BOUNDARY_MODE = "deny";

      // Top-level session ignores PI_CWD_BOUNDARY_MODE.
      const topLevel = buildSettingBreakdown(repo, "outside_cwd_access");
      assert.equal(topLevel?.effective, "allow");
      assert.equal(topLevel?.source, "D");

      // Subagent child honors PI_CWD_BOUNDARY_MODE.
      process.env.PI_SUBAGENT_CHILD = "1";
      const child = buildSettingBreakdown(repo, "outside_cwd_access");
      assert.equal(child?.effective, "deny");
      assert.equal(child?.source, "E");

      // Mixed-case operator env override is honored case-insensitively.
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_CWD_BOUNDARY_MODE;
      process.env.PI_OUTSIDE_CWD_ACCESS = "ASK";
      const mixedCase = buildSettingBreakdown(repo, "outside_cwd_access");
      assert.equal(mixedCase?.effective, "ask");
      assert.equal(mixedCase?.source, "E");
      assert.equal(mixedCase?.scopes.env, "ask");
    } finally {
      if (prevBoundary === undefined) delete process.env.PI_CWD_BOUNDARY_MODE;
      else process.env.PI_CWD_BOUNDARY_MODE = prevBoundary;
      if (prevAccess === undefined) delete process.env.PI_OUTSIDE_CWD_ACCESS;
      else process.env.PI_OUTSIDE_CWD_ACCESS = prevAccess;
      if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagent;
      if (prevPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevPeer;
    }
  });

  it("does not migrate an enclosing ancestor's legacy .jsonc file during read-only nested lookups", () => {
    const parent = makeTempDir("pi-inherit-nomigrate-");
    initRepo(parent);
    const parentPi = join(parent, ".pi");
    mkdirSync(parentPi, { recursive: true });
    const legacyFile = join(parentPi, "pi-config-settings.jsonc");
    writeFileSync(legacyFile, '{"dco": true}\n');

    const nested = join(parent, "nested");
    initRepo(nested);

    collectSettings(nested, null, null);
    assert.equal(existsSync(legacyFile), true, "ancestor legacy .jsonc must remain untouched");
    assert.equal(existsSync(join(parentPi, "pi-config-settings.json")), false, "ancestor .json must not be created");
  });

  it("preserves out-of-tree linked git worktree inheritance from main checkout root", () => {
    const base = makeTempDir("pi-inherit-wt-");
    const mainRepo = join(base, "main-repo");
    const worktree = join(base, "linked-wt");
    initRepo(mainRepo, "main");
    const mainFile = writeProjectSettings(mainRepo, { dco: true, advisor_enabled: true });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/wt", worktree], { cwd: mainRepo, env: GIT_ENV });

    const wtSub = join(worktree, "src");
    mkdirSync(wtSub, { recursive: true });

    const dco = resolveSetting(wtSub, "dco");
    assert.equal(dco?.value, true);
    assert.equal(dco?.source, "P");
    assert.equal(realpathSync(dco?.path ?? ""), realpathSync(mainFile));
    assert.equal(getSetting(wtSub, "advisor_enabled"), true);

    writeProjectSettings(worktree, { dco: false });
    assert.equal(getSetting(wtSub, "dco"), false);
    assert.equal(getSetting(wtSub, "advisor_enabled"), true);
  });

  it("blocks linked worktrees inside .pi sandboxes from inheriting main checkout outside .pi", () => {
    const base = makeTempDir("pi-inherit-wt-sandbox-");
    const mainRepo = join(base, "main-repo");
    initRepo(mainRepo, "main");
    writeProjectSettings(mainRepo, { dco: true, allow_push_to_protected_branches: true });

    const sandboxWt = join(base, "host", ".pi", "sandboxes", "peer-1", "wt");
    mkdirSync(dirname(sandboxWt), { recursive: true });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/sb", sandboxWt], { cwd: mainRepo, env: GIT_ENV });

    assert.equal(getSetting(sandboxWt, "dco"), false);
    assert.equal(getSetting(sandboxWt, "allow_push_to_protected_branches"), false);
  });

  it("resolves git submodule checkout root without walking .git/modules metadata", () => {
    const base = makeTempDir("pi-inherit-submod-");
    const subSource = join(base, "sub-src");
    initRepo(subSource, "main");
    const superRepo = join(base, "super");
    initRepo(superRepo, "main");
    execFileSync(
      "git",
      ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSource, "vendor/sub"],
      { cwd: superRepo, env: GIT_ENV },
    );

    const subCheckout = join(superRepo, "vendor", "sub");
    assert.equal(realpathSync(tryResolveMainCheckoutRoot(subCheckout) ?? ""), realpathSync(subCheckout));
    const roots = resolveProjectSettingsRoots(subCheckout);
    assert.equal(roots.some((r) => r.includes("/.git/")), false);
  });

  it("honors parent project_tmp_max_size: 0 in runProjectTmpSweep even when subfolder sets an unrelated key", async () => {
    const parent = makeTempDir("pi-inherit-tmp-sweep-");
    initRepo(parent);
    writeProjectSettings(parent, { project_tmp_max_size: "0" });

    const sub = join(parent, "packages", "sub");
    mkdirSync(sub, { recursive: true });
    writeProjectSettings(sub, { dco: false });

    const globalDir = makeTempDir("pi-inherit-tmp-global-");
    const globalFile = join(globalDir, "pi-config-settings.json");
    writeFileSync(globalFile, JSON.stringify({ project_tmp_max_size: "1MB" }));
    setGlobalSettingsPath(globalFile);

    const res = await runProjectTmpSweep(sub);
    assert.equal(res.skipped, "disabled");
    assert.equal(res.deleted, 0);
  });

  it("stops before the real OS passwd home even when HOME is overridden to a temp dir (#1951)", (t) => {
    let realPasswdHome: string | null = null;
    try {
      const dir = userInfo().homedir;
      realPasswdHome = dir && dir.trim() ? nearestRealPath(dir) : null;
    } catch {
      realPasswdHome = null;
    }
    if (!realPasswdHome || dirname(realPasswdHome) === realPasswdHome) {
      t.skip("non-root OS passwd home unavailable in this environment");
      return;
    }

    const tmpHome = makeTempDir("pi-issue-1951-tmp-home-");
    const syntheticParent = join(realPasswdHome, "pi-issue-1951-nonexistent-parent");
    const syntheticRepo = join(syntheticParent, "repo");
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = tmpHome;
      setUserHomeResolverForTests(null);
      clearSettingsCache();

      const rootsFromProcessEnv = resolveProjectSettingsRoots(syntheticRepo);
      const rootsFromExplicitEnv = resolveProjectSettingsRoots(syntheticRepo, { ...process.env, HOME: tmpHome });
      for (const roots of [rootsFromProcessEnv, rootsFromExplicitEnv]) {
        assert.equal(
          roots.includes(realPasswdHome),
          false,
          `real OS passwd home ${realPasswdHome} must never appear in project roots: ${JSON.stringify(roots)}`,
        );
        assert.deepEqual(roots, [nearestRealPath(syntheticRepo), nearestRealPath(syntheticParent)]);
      }
      assert.deepEqual(resolveProjectSettingsRoots(realPasswdHome), []);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      clearSettingsCache();
    }
  });

  it("never loads OS passwd home .pi/pi-config-settings.json as a project layer when HOME=/tmp/... (#1951)", () => {
    const fakeRealHome = makeTempDir("pi-issue-1951-real-home-");
    const fakeTmpHome = makeTempDir("pi-issue-1951-tmp-home-");
    writeProjectSettings(fakeRealHome, { dco: true, allow_push_to_protected_branches: true });

    const repo = join(fakeRealHome, "git", "my-repo");
    initRepo(repo);

    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeTmpHome;
      setGlobalSettingsPath(null);
      setUserHomeResolverForTests(() => fakeRealHome);
      clearSettingsCache();

      const roots = resolveProjectSettingsRoots(repo);
      assert.equal(roots.includes(realpathSync(fakeRealHome)), false);
      assert.equal(getSetting(repo, "dco"), false);
      assert.equal(getSetting(repo, "allow_push_to_protected_branches"), false);
      const resolved = resolveSetting(repo, "dco", { verifyFresh: true });
      assert.equal(resolved?.value, false);
      assert.equal(resolved?.source, "D");
      assert.equal(validateProjectSettingsWriteTarget(fakeRealHome).ok, false);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      setUserHomeResolverForTests(null);
      clearSettingsCache();
    }
  });

  it("does not throw when OS passwd home lookup fails (rootless container without /etc/passwd) (#1951)", () => {
    const fakeHome = makeTempDir("pi-issue-1951-no-passwd-home-");
    writeProjectSettings(fakeHome, { dco: true });
    const repo = join(fakeHome, "my-repo");
    initRepo(repo);

    const warnEvents: Array<{ msg: string; ctx?: object }> = [];
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = fakeHome;
      setSettingsLogger({ warn: (msg, ctx) => warnEvents.push({ msg, ctx }) });
      setUserHomeResolverForTests(() => {
        throw new Error("ENOENT: no /etc/passwd entry");
      });
      clearSettingsCache();

      const roots = resolveProjectSettingsRoots(repo);
      assert.equal(roots.includes(realpathSync(fakeHome)), false);
      assert.equal(resolveSetting(repo, "dco", { verifyFresh: true })?.source, "G");
      resolveProjectSettingsRoots(repo);

      const passwdWarns = warnEvents.filter((e) => e.msg === "passwd_home_lookup_failed");
      assert.equal(passwdWarns.length, 1);
      assert.match(String((passwdWarns[0]?.ctx as { error?: string } | undefined)?.error ?? ""), /ENOENT/);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      setUserHomeResolverForTests(null);
      clearSettingsCache();
    }
  });

  it("emits setting_inherited_from_ancestor debug log once per key and resets on clearSettingsCache", () => {
    const parent = makeTempDir("pi-inherit-log-");
    initRepo(parent);
    writeProjectSettings(parent, { dco: true });
    const nested = join(parent, "nested");
    initRepo(nested);

    const debugEvents: Array<{ msg: string; ctx?: object }> = [];
    setSettingsLogger({ debug: (msg, ctx) => debugEvents.push({ msg, ctx }) });

    assert.equal(getSetting(nested, "dco"), true);
    assert.equal(getSetting(nested, "dco"), true);
    const firstHits = debugEvents.filter((e) => e.msg === "setting_inherited_from_ancestor");
    assert.equal(firstHits.length, 1);

    clearSettingsCache();
    assert.equal(getSetting(nested, "dco"), true);
    const afterClearHits = debugEvents.filter((e) => e.msg === "setting_inherited_from_ancestor");
    assert.equal(afterClearHits.length, 2);
  });
});
