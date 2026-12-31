/**
 * Focused single-behavior regression tests for bottom-to-top canonical directory
 * project-settings inheritance and security boundaries (#1790).
 * Run with: npx tsx --test tests/node/orchestrator/project-settings-inheritance.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  getFilePathForScope,
  getSetting,
  getSettingsPath,
  nearestRealPath,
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
      agentName: "",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "allow");
    assert.match(commitRes.modifiedCommand ?? "", /--signoff/);

    const pushRes = await evaluateBashPolicy({
      command: "git -C services/app push origin main",
      cwd: parent,
      agentName: "",
    });
    assert.equal(pushRes.action, "allow");

    const switchRes = await evaluateBashPolicy({
      command: "git -C services/app switch -c feat/x",
      cwd: parent,
      agentName: "",
    });
    assert.equal(switchRes.action, "block");
    assert.match(switchRes.reason, /use_worktrees/);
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
      agentName: "",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "block");
    assert.match(commitRes.reason, /Cannot commit to 'main'/);

    const pushRes = await evaluateBashPolicy({
      command: "git push origin main",
      cwd: nested,
      agentName: "",
    });
    assert.equal(pushRes.action, "block");
    assert.match(pushRes.reason, /Cannot push to 'main'/);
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
    });

    const tmpNested = join(enclosing, ".pi", "tmp", "run-1", "subrepo");
    initRepo(tmpNested);
    assert.equal(getSetting(tmpNested, "allow_push_to_protected_branches"), false);
    assert.equal(getSetting(tmpNested, "dco"), false);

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
      agentName: "",
      ctxModelId: "test-model",
    });
    assert.equal(commitRes.action, "block");
    assert.match(commitRes.reason, /Cannot commit to 'main'/);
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
});
