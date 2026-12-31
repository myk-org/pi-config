/**
 * RTK rewrite/proxy safety and Podman peer orphan-process reaping suite (#1583).
 * Run with: npx tsx --test tests/node/orchestrator/rtk-safety.test.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DANGEROUS,
  clearAllDangerousSessionApprovals,
  clearBranchCache,
  clearTrackedSettingsCache,
  dangerousPatternLabel,
  evaluateBashPolicy,
  gitIdentityOverride,
  hasGitAddBulk,
  hasGitAddForce,
  isConflictResolutionCommand,
  isReadOnlyStatement,
  isRealGitCommitOrPush,
  pushTargetsProtectedBranch,
  realGitSub,
  relativeRecursiveRmTarget,
  runsNestedShell,
} from "../../../extensions/orchestrator/bash-policy.js";
import { clearSettingsCache } from "../../../extensions/orchestrator/project-settings.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");
const VALID_CONTAINER = "pi-peer-myproj-worker-a1b2c3d4";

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
});

describe("evaluateBashPolicy with rtk proxy (#1583)", () => {

  it("blocks relative recursive rm behind rtk proxy on host", async () => {
    const { workspace } = makeSandboxWorkspace();
    const decision = await evaluateBashPolicy({ command: "rtk proxy rm -rf build", cwd: workspace });
    assert.notEqual(decision.action, "allow");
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

  function runEntrypointTmpCapture(envMutation: (env: NodeJS.ProcessEnv) => void): string {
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

    const env = makeEntrypointTestEnv(dir, binDir, peerHome);
    delete env.TMPDIR;
    delete env.TEMP;
    delete env.TMP;
    envMutation(env);

    const res = spawnSync("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      encoding: "utf8",
      timeout: 8000,
      env,
    });
    try {
      assert.equal(res.status, 0, res.stderr);
      return readFileSync(outFile, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("normalizes oversized ASCII TMPDIR/TEMP/TMP to /tmp for spawned pi (#1670)", () => {
    const longTmp = "/tmp/" + "x".repeat(85);
    const out = runEntrypointTmpCapture((env) => {
      env.TMPDIR = longTmp;
      env.TEMP = longTmp;
      env.TMP = longTmp;
    });
    assert.equal(out, "TMPDIR=/tmp|TEMP=UNSET|TMP=UNSET");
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
});
