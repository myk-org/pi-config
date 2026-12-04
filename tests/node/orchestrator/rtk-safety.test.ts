/**
 * RTK rewrite/proxy safety and Podman peer orphan-process reaping suite (#1583).
 * Run with: npx tsx --test tests/node/orchestrator/rtk-safety.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  DANGEROUS,
  clearAllDangerousSessionApprovals,
  clearBranchCache,
  clearTrackedSettingsCache,
  commitMessageFiles,
  dangerousPatternLabel,
  evaluateBashPolicy,
  gitIdentityOverride,
  hasGitAddBulk,
  hasGitAddForce,
  isConflictResolutionCommand,
  isNoexecSyntaxCheck,
  isReadOnlyStatement,
  isRealGitCommitOrPush,
  pushTargetsProtectedBranch,
  realGitSub,
  relativeRecursiveRmTarget,
  runsNestedShell,
  skipToCommandWord,
} from "../../../extensions/orchestrator/bash-policy.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeFileTempDir, makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");
const CONTAINERFILE_PATH = join(REPO_ROOT, "Containerfile.peer");
const INSTALL_PY_PATH = join(REPO_ROOT, "scripts", "install.py");
const VALID_CONTAINER = "pi-peer-myproj-worker-a1b2c3d4";

const GIT_ENV = isolatedGitEnv({ RTK_TELEMETRY_DISABLED: "1" });

const bareShellPattern = DANGEROUS.find((p) => dangerousPatternLabel(p) === "bare shell invocation")!;
assert.ok(bareShellPattern, "expected bare shell invocation rule in DANGEROUS");

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx !== -1 && stat.slice(closeIdx + 2, closeIdx + 3) === "Z") return false;
  } catch {
    // non-Linux or exited between signal and stat read
  }
  return true;
}

async function waitForPidDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function waitForFile(filePath: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      const content = readFileSync(filePath, "utf8").trim();
      if (content.length > 0) return content;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 8000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return await new Promise((resolveExit, rejectExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      rejectExit(new Error(`Timed out waiting for child pid ${child.pid} to exit`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

function forceKillPids(pids: number[]): void {
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

function hasRtkInstalled(): boolean {
  const probeHome = makeFileTempDir("rtk-probe-home-");
  const res = spawnSync("rtk", ["gain", "--help"], {
    encoding: "utf8",
    timeout: 2000,
    env: isolatedChildEnv(probeHome, { RTK_TELEMETRY_DISABLED: "1" }),
  });
  return res.status === 0;
}

function extractEntrypointHelper(fnName: string): (raw: unknown) => number {
  const src = readFileSync(ENTRYPOINT_PATH, "utf8");
  const re = new RegExp(`function ${fnName}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`);
  const match = re.exec(src);
  assert.ok(match, `expected helper ${fnName} in scripts/podman-peer-entrypoint.sh`);
  return vm.runInNewContext(`(${match[0]})`) as (raw: unknown) => number;
}

function makeSandboxWorkspace(): { workspace: string; comsDir: string } {
  const dir = makeTempDir("rtk-policy-");
  const workspace = join(dir, "sandboxes", VALID_CONTAINER, "workspace");
  const comsDir = join(dir, "coms");
  mkdirSync(join(workspace, "build"), { recursive: true });
  mkdirSync(comsDir, { recursive: true });
  return { workspace, comsDir };
}

function makeEntrypointTestEnv(dir: string, binDir: string, peerHome: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH || ""}`,
    HOME: peerHome,
    XDG_CONFIG_HOME: join(peerHome, ".config"),
    PI_PEER_HOME: peerHome,
    PI_PEER_GITCONFIG_SEED: join(dir, "nonexistent-gitconfig"),
    PI_PEER_GLOBAL_GITIGNORE: join(dir, "nonexistent-gitignore"),
    PI_PEER_HOST_QODO_DIR: join(dir, "nonexistent-qodo"),
    PI_PEER_CNAME: "reap-test-peer",
    PI_PEER_PROJECT: "testproj",
  };
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_SYSTEM;
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_PARAMETERS;
  return { ...env, ...extra };
}

afterEach(() => {
  clearAllDangerousSessionApprovals();
  clearBranchCache();
  clearTrackedSettingsCache();
  clearSettingsCache();
});

describe("bash-policy transparent unwrapping of rtk proxy / rtk bypass (#1583)", () => {
  it("skipToCommandWord unwraps rtk proxy and rtk bypass with flags", () => {
    assert.equal(skipToCommandWord(["rtk", "proxy", "git", "add", "a.ts"]), 2);
    assert.equal(skipToCommandWord(["rtk", "-v", "proxy", "--skip-env", "--", "git", "push"]), 5);
    assert.equal(skipToCommandWord(["rtk", "bypass", "git", "commit", "-m", "msg"]), 2);
    assert.equal(skipToCommandWord(["rtk", "proxy", "grep", "git", "add", "f"]), 2);
    assert.equal(skipToCommandWord(["rtk", "--", "proxy", "git", "add"]), 2);
    assert.equal(skipToCommandWord(["rtk", "--", "git", "commit", "-m", "x"]), 2);
  });

  it("isReadOnlyStatement allows read-only commands behind rtk proxy or rtk bypass", () => {
    assert.equal(isReadOnlyStatement("rtk proxy ls -la"), true);
    assert.equal(isReadOnlyStatement('rtk proxy grep -rn "foo" src/'), true);
    assert.equal(isReadOnlyStatement("rtk -v proxy --skip-env -- cat package.json"), true);
    assert.equal(isReadOnlyStatement("rtk bypass head -n 20 README.md"), true);
    assert.equal(isReadOnlyStatement("rtk -- ls -la"), true);
  });

  it("isReadOnlyStatement rejects dangerous payloads behind rtk proxy", () => {
    assert.equal(isReadOnlyStatement("rtk proxy rm -rf /tmp/foo"), false);
    assert.equal(isReadOnlyStatement("rtk proxy grep $(rm -rf /) file"), false);
    assert.equal(isReadOnlyStatement("rtk proxy sudo ls"), false);
    assert.equal(isReadOnlyStatement("sudo rtk proxy ls"), false);
    assert.equal(isReadOnlyStatement("rtk proxy"), false);
  });

  it("DANGEROUS bare shell invocation catches shells behind rtk proxy, rtk bypass, or standalone --", () => {
    assert.equal(bareShellPattern.test("rtk proxy bash"), true);
    assert.equal(bareShellPattern.test("rtk -v proxy --skip-env -- sh -c 'echo hi'"), true);
    assert.equal(bareShellPattern.test("rtk bypass zsh"), true);
    assert.equal(bareShellPattern.test("sudo rtk proxy bash"), true);
    assert.equal(bareShellPattern.test("rtk -- bash"), true);
    assert.equal(bareShellPattern.test("rtk -v -- sh -c 'echo hi'"), true);
    assert.equal(bareShellPattern.test("rtk proxy grep -i dash"), false);
  });

  it("isNoexecSyntaxCheck unwraps rtk proxy, rtk bypass, and standalone --", () => {
    assert.equal(isNoexecSyntaxCheck("rtk proxy bash -n scripts/podman-peer-entrypoint.sh"), true);
    assert.equal(isNoexecSyntaxCheck("rtk bypass sh -n script.sh"), true);
    assert.equal(isNoexecSyntaxCheck("rtk -- bash -n script.sh"), true);
    assert.equal(isNoexecSyntaxCheck("rtk proxy bash -c 'echo hi'"), false);
  });

  it("relativeRecursiveRmTarget catches relative recursive rm behind rtk proxy, rtk bypass, or standalone --", () => {
    assert.equal(relativeRecursiveRmTarget("rtk proxy rm -rf rel"), "rel");
    assert.equal(relativeRecursiveRmTarget("rtk -v proxy -- rm -rf build"), "build");
    assert.equal(relativeRecursiveRmTarget("rtk bypass rm -rf dist/"), "dist/");
    assert.equal(relativeRecursiveRmTarget("rtk -- rm -rf rel"), "rel");
    assert.equal(relativeRecursiveRmTarget("rtk proxy rm -rf /abs/path"), null);
  });

  it("git commit/push guards detect invocations behind rtk proxy, rtk bypass, or standalone --", () => {
    assert.equal(isRealGitCommitOrPush("rtk proxy git commit -m x"), true);
    assert.equal(isRealGitCommitOrPush("rtk -v proxy --skip-env -- git push origin main"), true);
    assert.equal(isRealGitCommitOrPush("rtk bypass git push"), true);
    assert.equal(isRealGitCommitOrPush("rtk -- git commit -m x"), true);
    assert.equal(isRealGitCommitOrPush("rtk -v -- git push origin main"), true);
    assert.equal(isRealGitCommitOrPush("rtk proxy git status --porcelain"), false);
  });

  it("git add, branch, identity, conflict, and nested-shell guards unwrap rtk proxy", () => {
    assert.equal(hasGitAddBulk("rtk proxy git add ."), true);
    assert.equal(hasGitAddForce("rtk proxy git add -f x.txt"), true);
    assert.equal(pushTargetsProtectedBranch("rtk proxy git push origin main", ["main"]), "main");
    assert.equal(realGitSub("rtk proxy git checkout main", "checkout"), true);
    assert.equal(gitIdentityOverride("rtk proxy GIT_AUTHOR_EMAIL=x git commit -m m"), "GIT_AUTHOR_EMAIL");
    assert.equal(gitIdentityOverride("rtk -v proxy --skip-env -- GIT_AUTHOR_NAME=x git commit -m m"), "GIT_AUTHOR_NAME");
    assert.equal(isConflictResolutionCommand("rtk proxy git add conflicted.txt"), true);
    assert.equal(isConflictResolutionCommand("rtk proxy grep git add README.md"), false);
    assert.equal(runsNestedShell(["rtk", "proxy", "bash", "-c", "git commit"]), true);
    assert.equal(runsNestedShell(["rtk", "bypass", "sh", "-c", "git commit"]), true);
    assert.equal(runsNestedShell(["proxy", "bash", "-c", "git commit"]), false);
  });

  it("commitMessageFiles resolves relative -F paths against git -C behind rtk proxy or rtk bypass", () => {
    assert.deepEqual(
      commitMessageFiles('rtk proxy git -C "/tmp/other-repo" commit -F msg.txt', "/tmp/session"),
      ["/tmp/other-repo/msg.txt"],
    );
    assert.deepEqual(
      commitMessageFiles('rtk -v bypass --skip-env -- git -C "/tmp/other-repo" commit -F sub/msg.txt', "/tmp/session"),
      ["/tmp/other-repo/sub/msg.txt"],
    );
  });
});

describe("evaluateBashPolicy with rtk proxy (#1583)", () => {
  it("allows read-only commands behind rtk proxy on host", async () => {
    const { workspace } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({ command: "rtk proxy ls -la", cwd: workspace });
    assert.equal(decision.action, "allow");
  });

  it("blocks relative recursive rm behind rtk proxy on host", async () => {
    const { workspace } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({ command: "rtk proxy rm -rf build", cwd: workspace });
    assert.notEqual(decision.action, "allow");
  });

  it("allows container-local rm behind rtk proxy inside verified Podman sandbox", async () => {
    const { workspace, comsDir } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({
      command: "rtk proxy rm -rf build",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.equal(decision.action, "allow");
  });

  it("blocks protected /home/peer rm behind rtk proxy inside verified Podman sandbox", async () => {
    const { workspace, comsDir } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({
      command: "rtk proxy rm -rf /home/peer",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.notEqual(decision.action, "allow");
  });

  it("blocks sudo behind rtk proxy inside verified Podman sandbox", async () => {
    const { workspace, comsDir } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({
      command: "rtk proxy sudo rm -rf build",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.notEqual(decision.action, "allow");
  });
});

describe("Podman peer Containerfile & installer RTK hardening (#1583)", () => {
  it("Containerfile.peer enforces RTK_TELEMETRY_DISABLED=1 in runtime ENV", () => {
    const cf = readFileSync(CONTAINERFILE_PATH, "utf8");
    assert.match(cf, /RTK_TELEMETRY_DISABLED=1/);
  });

  it("Containerfile.peer installs workflow CLIs via install.py --all", () => {
    const cf = readFileSync(CONTAINERFILE_PATH, "utf8");
    assert.match(cf, /uv run \/tmp\/install\.py --all/);
  });

  it("scripts/install.py verifies SHA-256 checksums for arch-aware rtk binaries", () => {
    const src = readFileSync(INSTALL_PY_PATH, "utf8");
    assert.match(src, /checksums\.txt/);
    assert.match(src, /sha256/i);
    assert.match(src, /x86_64-unknown-linux-musl/);
    assert.match(src, /aarch64-unknown-linux/);
    assert.match(src, /export RTK_TELEMETRY_DISABLED=1/);
  });

  it("podman-peer-entrypoint.sh passes bash -n syntax validation", () => {
    const syntax = spawnSync("bash", ["-n", ENTRYPOINT_PATH], { encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, syntax.stderr);
  });

  it("parseReapGraceMs clamps PI_PEER_REAP_GRACE_MS to 50..15000 and falls back to 3000", () => {
    const parseReapGraceMs = extractEntrypointHelper("parseReapGraceMs");
    assert.equal(parseReapGraceMs(undefined), 3000);
    assert.equal(parseReapGraceMs(""), 3000);
    assert.equal(parseReapGraceMs("abc"), 3000);
    assert.equal(parseReapGraceMs("50ms"), 3000);
    assert.equal(parseReapGraceMs("-10"), 3000);
    assert.equal(parseReapGraceMs("49"), 3000);
    assert.equal(parseReapGraceMs("50"), 50);
    assert.equal(parseReapGraceMs("200"), 200);
    assert.equal(parseReapGraceMs("15000"), 15000);
    assert.equal(parseReapGraceMs("15001"), 3000);
  });

  it("parseScanIntervalMs clamps PI_PEER_DESCENDANT_SCAN_MS to 25..5000 and falls back to 500", () => {
    const parseScanIntervalMs = extractEntrypointHelper("parseScanIntervalMs");
    assert.equal(parseScanIntervalMs(undefined), 500);
    assert.equal(parseScanIntervalMs("24"), 500);
    assert.equal(parseScanIntervalMs("25"), 25);
    assert.equal(parseScanIntervalMs("5000"), 5000);
    assert.equal(parseScanIntervalMs("5001"), 500);
  });
});

describe("podman-peer-entrypoint.sh behavioral telemetry & reaping (#1583)", () => {
  it("isolates git global config from inherited host XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL=/dev/null (#1623)", () => {
    const dir = makeTempDir("podman-gitconfig-isolation-");
    const hostHome = join(dir, "host-home");
    const hostXdg = join(dir, "host-xdg");
    const hostGitConfigDir = join(hostXdg, "git");
    const hostGitConfig = join(hostGitConfigDir, "config");
    const peerHome = join(dir, "peer-home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    mkdirSync(hostHome, { recursive: true });
    mkdirSync(hostGitConfigDir, { recursive: true });
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const sentinelHostConfig = "[user]\n\tname = Host User\n\temail = host@example.com\n";
    writeFileSync(hostGitConfig, sentinelHostConfig, "utf8");

    const res = spawnSync("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 8000,
      env: makeEntrypointTestEnv(dir, binDir, peerHome, {
        HOME: hostHome,
        XDG_CONFIG_HOME: hostXdg,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_PARAMETERS: "'core.excludesfile=/nonexistent/host/ignore'",
        PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
      }),
    });
    try {
      assert.equal(res.status, 0, `entrypoint failed: ${res.stderr}`);
      assert.equal(
        readFileSync(hostGitConfig, "utf8"),
        sentinelHostConfig,
        "host $XDG_CONFIG_HOME/git/config must never be mutated",
      );
      assert.equal(
        existsSync(join(hostHome, ".gitconfig")),
        false,
        "host $HOME/.gitconfig must never be created or mutated",
      );
      const peerGitConfig = readFileSync(join(peerHome, ".gitconfig"), "utf8");
      assert.match(peerGitConfig, /directory = \*/);
      assert.ok(
        peerGitConfig.includes(join(peerHome, ".config", "git", "ignore")),
        "peer ~/.gitconfig should point core.excludesfile inside peerHome",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("overrides inherited RTK_TELEMETRY_DISABLED=0 to 1 for spawned pi", async () => {
    const dir = makeTempDir("podman-rtk-env-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const outFile = join(dir, "telemetry.txt");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubPi = join(binDir, "pi");
    writeFileSync(
      stubPi,
      `#!/usr/bin/env bash
printf '%s' "\${RTK_TELEMETRY_DISABLED:-}" > "${outFile}"
exit 0
`,
    );
    chmodSync(stubPi, 0o755);

    const res = spawnSync("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 8000,
      env: makeEntrypointTestEnv(dir, binDir, peerHome, { RTK_TELEMETRY_DISABLED: "0" }),
    });
    try {
      assert.equal(res.status, 0);
      assert.equal(readFileSync(outFile, "utf8"), "1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes oversized (>70 UTF-8 bytes) TMPDIR/TEMP/TMP to /tmp for spawned pi (#1670)", () => {
    const dir = makeTempDir("podman-tmpdir-norm-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const outFile = join(dir, "tmp-env.txt");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubPi = join(binDir, "pi");
    writeFileSync(
      stubPi,
      `#!/usr/bin/env bash
printf 'TMPDIR=%s|TEMP=%s|TMP=%s' "\${TMPDIR-UNSET}" "\${TEMP-UNSET}" "\${TMP-UNSET}" > "${outFile}"
exit 0
`,
    );
    chmodSync(stubPi, 0o755);

    const longTmp = "/tmp/" + "x".repeat(85);
    const utf8Over70 = "/tmp/" + "é".repeat(36); // 77 UTF-8 bytes, 41 chars

    try {
      // Case 1: oversized ASCII TMPDIR/TEMP/TMP -> TMPDIR=/tmp, TEMP/TMP unset.
      const res1 = spawnSync("bash", [ENTRYPOINT_PATH], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 8000,
        env: makeEntrypointTestEnv(dir, binDir, peerHome, { TMPDIR: longTmp, TEMP: longTmp, TMP: longTmp }),
      });
      assert.equal(res1.status, 0, res1.stderr);
      assert.equal(readFileSync(outFile, "utf8"), "TMPDIR=/tmp|TEMP=UNSET|TMP=UNSET");

      // Case 2: unset TMPDIR + oversized TEMP -> TEMP unset and TMPDIR=/tmp.
      const env2 = makeEntrypointTestEnv(dir, binDir, peerHome, { TEMP: longTmp });
      delete env2.TMPDIR;
      delete env2.TMP;
      const res2 = spawnSync("bash", [ENTRYPOINT_PATH], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 8000,
        env: env2,
      });
      assert.equal(res2.status, 0, res2.stderr);
      assert.equal(readFileSync(outFile, "utf8"), "TMPDIR=/tmp|TEMP=UNSET|TMP=UNSET");

      // Case 3: multi-byte UTF-8 path >70 bytes (even when <70 chars) -> TMPDIR=/tmp.
      const env3 = makeEntrypointTestEnv(dir, binDir, peerHome, { TMPDIR: utf8Over70 });
      delete env3.TEMP;
      delete env3.TMP;
      const res3 = spawnSync("bash", [ENTRYPOINT_PATH], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 8000,
        env: env3,
      });
      assert.equal(res3.status, 0, res3.stderr);
      assert.equal(readFileSync(outFile, "utf8"), "TMPDIR=/tmp|TEMP=UNSET|TMP=UNSET");

      // Case 4: short safe TMPDIR (<=70 bytes) is preserved.
      const env4 = makeEntrypointTestEnv(dir, binDir, peerHome, { TMPDIR: "/tmp/short-ok" });
      delete env4.TEMP;
      delete env4.TMP;
      const res4 = spawnSync("bash", [ENTRYPOINT_PATH], {
        cwd: workDir,
        encoding: "utf8",
        timeout: 8000,
        env: env4,
      });
      assert.equal(res4.status, 0, res4.stderr);
      assert.equal(readFileSync(outFile, "utf8"), "TMPDIR=/tmp/short-ok|TEMP=UNSET|TMP=UNSET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("traps SIGTERM during bash setup phase, kills active setup job, and exits 143", async () => {
    const dir = makeTempDir("podman-setup-term-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const pidFile = join(dir, "git-setup.pid");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Stub git handles config commands normally, then blocks on `git status` during setup.
    const stubGit = join(binDir, "git");
    writeFileSync(
      stubGit,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "status" ]; then
  printf '%s\n' "$$" > "${pidFile}.tmp"
  mv "${pidFile}.tmp" "${pidFile}"
  exec sleep 60
fi
exit 0
`,
    );
    chmodSync(stubGit, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: makeEntrypointTestEnv(dir, binDir, peerHome, { PI_PEER_ENTRYPOINT_SETUP_ONLY: "1" }),
    });

    try {
      const setupJobPid = Number.parseInt(await waitForFile(pidFile, 8000), 10);
      assert.ok(Number.isInteger(setupJobPid) && setupJobPid > 1);
      trackedPids.push(setupJobPid);
      assert.equal(isPidAlive(setupJobPid), true);

      entry.kill("SIGTERM");
      const result = await waitForExit(entry, 8000);
      assert.equal(result.code, 143);
      assert.equal(await waitForPidDead(setupJobPid, 2000), true, "setup job must be killed on SIGTERM");
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try { entry.kill("SIGKILL"); } catch { /* already gone */ }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("traps SIGINT during bash setup phase, kills active setup job, and exits 130", async () => {
    const dir = makeTempDir("podman-setup-int-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const pidFile = join(dir, "git-setup.pid");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubGit = join(binDir, "git");
    writeFileSync(
      stubGit,
      `#!/usr/bin/env bash
if [ "\${1:-}" = "status" ]; then
  printf '%s\n' "$$" > "${pidFile}.tmp"
  mv "${pidFile}.tmp" "${pidFile}"
  exec sleep 60
fi
exit 0
`,
    );
    chmodSync(stubGit, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: makeEntrypointTestEnv(dir, binDir, peerHome, { PI_PEER_ENTRYPOINT_SETUP_ONLY: "1" }),
    });

    try {
      const setupJobPid = Number.parseInt(await waitForFile(pidFile, 8000), 10);
      assert.ok(Number.isInteger(setupJobPid) && setupJobPid > 1);
      trackedPids.push(setupJobPid);
      assert.equal(isPidAlive(setupJobPid), true);

      entry.kill("SIGINT");
      const result = await waitForExit(entry, 8000);
      assert.equal(result.code, 130);
      assert.equal(await waitForPidDead(setupJobPid, 2000), true, "setup job must be killed on SIGINT");
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try { entry.kill("SIGKILL"); } catch { /* already gone */ }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps normal, SIGTERM-ignoring, and setsid grandchildren on SIGTERM", async () => {
    const dir = makeTempDir("podman-reap-term-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const readyFile = join(dir, "ready.json");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubPi = join(binDir, "pi");
    writeFileSync(
      stubPi,
      `#!/usr/bin/env bash
set -euo pipefail
sleep 60 &
NORMAL_PID=$!

bash -c 'trap "" TERM; exec sleep 60' &
STUBBORN_PID=$!

SETSID_PID=0
if command -v setsid >/dev/null 2>&1; then
  setsid bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 &
  SETSID_PID=$!
fi

sleep 0.1
printf '{"piPid":%s,"normalPid":%s,"stubbornPid":%s,"setsidPid":%s}\n' \
  "$$" "$NORMAL_PID" "$STUBBORN_PID" "$SETSID_PID" > "${readyFile}.tmp"
mv "${readyFile}.tmp" "${readyFile}"

trap '' TERM
while true; do sleep 1; done
`,
    );
    chmodSync(stubPi, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: makeEntrypointTestEnv(dir, binDir, peerHome, {
        PI_PEER_REAP_GRACE_MS: "200",
        PI_PEER_DESCENDANT_SCAN_MS: "50",
      }),
    });

    try {
      const info = JSON.parse(await waitForFile(readyFile, 8000)) as {
        piPid: number;
        normalPid: number;
        stubbornPid: number;
        setsidPid: number;
      };
      trackedPids.push(info.piPid, info.normalPid, info.stubbornPid);
      if (info.setsidPid > 1) trackedPids.push(info.setsidPid);

      assert.equal(isPidAlive(info.normalPid), true, "normal child should be alive before SIGTERM");
      assert.equal(isPidAlive(info.stubbornPid), true, "stubborn grandchild should be alive before SIGTERM");
      if (info.setsidPid > 1) {
        assert.equal(isPidAlive(info.setsidPid), true, "setsid grandchild should be alive before SIGTERM");
      }

      entry.kill("SIGTERM");
      const result = await waitForExit(entry, 8000);
      assert.ok(result.code !== null || result.signal !== null, "entrypoint must exit after SIGTERM");

      assert.equal(await waitForPidDead(info.piPid, 2000), true, "stub pi must be reaped");
      assert.equal(await waitForPidDead(info.normalPid, 2000), true, "normal background child must be reaped");
      assert.equal(await waitForPidDead(info.stubbornPid, 2000), true, "SIGTERM-ignoring grandchild must be reaped via SIGKILL");
      if (info.setsidPid > 1) {
        assert.equal(await waitForPidDead(info.setsidPid, 2000), true, "setsid-detached grandchild must be reaped");
      }
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try { entry.kill("SIGKILL"); } catch { /* already gone */ }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps orphaned process-group grandchildren when pi exits cleanly with code 0", async () => {
    const dir = makeTempDir("podman-reap-exit-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const pidFile = join(dir, "orphan.pid");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubPi = join(binDir, "pi");
    writeFileSync(
      stubPi,
      `#!/usr/bin/env bash
set -euo pipefail
bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 &
ORPHAN_PID=$!
sleep 0.1
printf '%s\n' "$ORPHAN_PID" > "${pidFile}.tmp"
mv "${pidFile}.tmp" "${pidFile}"
exit 0
`,
    );
    chmodSync(stubPi, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: makeEntrypointTestEnv(dir, binDir, peerHome, { PI_PEER_REAP_GRACE_MS: "200" }),
    });

    try {
      const orphanPid = Number.parseInt(await waitForFile(pidFile, 8000), 10);
      assert.ok(Number.isInteger(orphanPid) && orphanPid > 1);
      trackedPids.push(orphanPid);

      const result = await waitForExit(entry, 8000);
      assert.equal(result.code, 0, "entrypoint must preserve pi clean exit code 0");
      assert.equal(await waitForPidDead(orphanPid, 2000), true, "orphaned process-group grandchild must be reaped after pi exits");
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try { entry.kill("SIGKILL"); } catch { /* already gone */ }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaps previously scanned setsid-detached grandchildren when pi exits cleanly with code 0", async () => {
    const hasSetsid = spawnSync("which", ["setsid"], { encoding: "utf8" }).status === 0;
    if (!hasSetsid || !existsSync("/proc")) return;

    const dir = makeTempDir("podman-reap-setsid-exit-");
    const peerHome = join(dir, "home");
    const binDir = join(dir, "bin");
    const workDir = join(dir, "workspace");
    const pidFile = join(dir, "setsid-orphan.pid");
    mkdirSync(peerHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const stubPi = join(binDir, "pi");
    writeFileSync(
      stubPi,
      `#!/usr/bin/env bash
set -euo pipefail
setsid bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 &
SETSID_PID=$!
printf '%s\n' "$SETSID_PID" > "${pidFile}.tmp"
mv "${pidFile}.tmp" "${pidFile}"
# Stay alive past at least two periodic /proc descendant scans before exiting cleanly
sleep 0.25
exit 0
`,
    );
    chmodSync(stubPi, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: makeEntrypointTestEnv(dir, binDir, peerHome, {
        PI_PEER_REAP_GRACE_MS: "200",
        PI_PEER_DESCENDANT_SCAN_MS: "50",
      }),
    });

    try {
      const setsidPid = Number.parseInt(await waitForFile(pidFile, 8000), 10);
      assert.ok(Number.isInteger(setsidPid) && setsidPid > 1);
      trackedPids.push(setsidPid);

      const result = await waitForExit(entry, 8000);
      assert.equal(result.code, 0, "entrypoint must preserve pi clean exit code 0");
      assert.equal(await waitForPidDead(setsidPid, 2000), true, "setsid-detached grandchild must be reaped on clean pi exit");
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try { entry.kill("SIGKILL"); } catch { /* already gone */ }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("live rtk rewrite & proxy safety (conditional on rtk on PATH) (#1583)", () => {
  const rtkPresent = hasRtkInstalled();

  it("rtk rewrite preserves --porcelain semantics within 2s", { skip: !rtkPresent }, () => {
    const rtkHome = makeTempDir("rtk-rewrite-home-");
    const rtkEnv = isolatedChildEnv(rtkHome, { RTK_TELEMETRY_DISABLED: "1" });
    const porcelain = spawnSync("rtk", ["rewrite", "git status --porcelain"], {
      encoding: "utf8",
      timeout: 2000,
      env: rtkEnv,
    });
    assert.equal(porcelain.error, undefined, "rtk rewrite must complete within 2s timeout");
    assert.ok(porcelain.status === 0 || porcelain.status === 1 || porcelain.status === 3, `unexpected status ${porcelain.status}`);
    if (porcelain.status === 0 || porcelain.status === 3) {
      assert.match(porcelain.stdout.trim(), /--porcelain/, "rewritten git status must preserve --porcelain flag");
    }
  });

  it("rtk rewrite never corrupts shell redirects within 2s", { skip: !rtkPresent }, () => {
    const rtkHome = makeTempDir("rtk-redirect-home-");
    const rtkEnv = isolatedChildEnv(rtkHome, { RTK_TELEMETRY_DISABLED: "1" });
    const redirect = spawnSync("rtk", ["rewrite", "cat a > b"], {
      encoding: "utf8",
      timeout: 2000,
      env: rtkEnv,
    });
    assert.equal(redirect.error, undefined, "rtk rewrite on redirect must complete within 2s timeout");
    if (redirect.status === 1) {
      assert.equal(redirect.stdout.trim(), "");
    } else {
      assert.match(redirect.stdout, />\s*b/, "redirect target must never be dropped");
    }
  });

  it("rtk proxy git status --porcelain matches raw git status --porcelain byte-for-byte", { skip: !rtkPresent }, () => {
    const repo = makeTempDir("rtk-porcelain-");
    const rtkHome = makeTempDir("rtk-proxy-home-");
    const env = isolatedGitEnv({
      HOME: rtkHome,
      USERPROFILE: rtkHome,
      XDG_DATA_HOME: join(rtkHome, ".local", "share"),
      XDG_CACHE_HOME: join(rtkHome, ".cache"),
      RTK_TELEMETRY_DISABLED: "1",
    });
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, env, stdio: "ignore" });
    writeFileSync(join(repo, "untracked.txt"), "hello\n");

    const raw = execFileSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 2000,
    });
    const proxied = execFileSync("rtk", ["proxy", "git", "status", "--porcelain"], {
      cwd: repo,
      env,
      encoding: "utf8",
      timeout: 2000,
    });
    assert.equal(raw, "?? untracked.txt\n");
    assert.equal(proxied, raw);
  });
});
