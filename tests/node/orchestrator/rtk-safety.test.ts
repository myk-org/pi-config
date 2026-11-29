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
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");
const CONTAINERFILE_PATH = join(REPO_ROOT, "Containerfile.peer");
const INSTALL_PY_PATH = join(REPO_ROOT, "scripts", "install.py");
const VALID_CONTAINER = "pi-peer-myproj-worker-a1b2c3d4";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test User",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test User",
  GIT_COMMITTER_EMAIL: "test@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  RTK_TELEMETRY_DISABLED: "1",
};

const bareShellPattern = DANGEROUS.find((p) => dangerousPatternLabel(p) === "bare shell invocation")!;
assert.ok(bareShellPattern, "expected bare shell invocation rule in DANGEROUS");

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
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
  const res = spawnSync("rtk", ["gain", "--help"], {
    encoding: "utf8",
    timeout: 2000,
    env: { ...process.env, RTK_TELEMETRY_DISABLED: "1" },
  });
  return res.status === 0;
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
    // `--` before `proxy` ends rtk's own option block so `proxy` is the command word
    assert.equal(skipToCommandWord(["rtk", "--", "proxy", "git", "add"]), 2);
  });

  it("isReadOnlyStatement allows read-only commands behind rtk proxy / bypass and blocks dangerous payloads", () => {
    assert.equal(isReadOnlyStatement("rtk proxy ls -la"), true);
    assert.equal(isReadOnlyStatement('rtk proxy grep -rn "foo" src/'), true);
    assert.equal(isReadOnlyStatement("rtk -v proxy --skip-env -- cat package.json"), true);
    assert.equal(isReadOnlyStatement("rtk bypass head -n 20 README.md"), true);

    assert.equal(isReadOnlyStatement("rtk proxy rm -rf /tmp/foo"), false);
    assert.equal(isReadOnlyStatement("rtk proxy grep $(rm -rf /) file"), false);
    assert.equal(isReadOnlyStatement("rtk proxy sudo ls"), false);
    assert.equal(isReadOnlyStatement("sudo rtk proxy ls"), false);
    assert.equal(isReadOnlyStatement("rtk proxy"), false);
  });

  it("DANGEROUS bare shell invocation and isNoexecSyntaxCheck unwrap rtk proxy / bypass", () => {
    assert.equal(bareShellPattern.test("rtk proxy bash"), true);
    assert.equal(bareShellPattern.test("rtk -v proxy --skip-env -- sh -c 'echo hi'"), true);
    assert.equal(bareShellPattern.test("rtk bypass zsh"), true);
    assert.equal(bareShellPattern.test("sudo rtk proxy bash"), true);
    assert.equal(bareShellPattern.test("rtk proxy grep -i dash"), false);

    assert.equal(isNoexecSyntaxCheck("rtk proxy bash -n scripts/podman-peer-entrypoint.sh"), true);
    assert.equal(isNoexecSyntaxCheck("rtk bypass sh -n script.sh"), true);
    assert.equal(isNoexecSyntaxCheck("rtk proxy bash -c 'echo hi'"), false);
  });

  it("relativeRecursiveRmTarget catches relative recursive rm behind rtk proxy / bypass", () => {
    assert.equal(relativeRecursiveRmTarget("rtk proxy rm -rf rel"), "rel");
    assert.equal(relativeRecursiveRmTarget("rtk -v proxy -- rm -rf build"), "build");
    assert.equal(relativeRecursiveRmTarget("rtk bypass rm -rf dist/"), "dist/");
    assert.equal(relativeRecursiveRmTarget("rtk proxy rm -rf /abs/path"), null);
  });

  it("git guards detect commits, pushes, bulk/force adds, overrides, and conflict commands behind rtk proxy / bypass", () => {
    assert.equal(isRealGitCommitOrPush("rtk proxy git commit -m x"), true);
    assert.equal(isRealGitCommitOrPush("rtk -v proxy --skip-env -- git push origin main"), true);
    assert.equal(isRealGitCommitOrPush("rtk bypass git push"), true);
    assert.equal(isRealGitCommitOrPush("rtk proxy git status --porcelain"), false);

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

  it("evaluateBashPolicy blocks dangerous commands behind rtk proxy and permits read-only / container-local commands", async () => {
    const dir = makeTempDir("rtk-policy-");
    const workspace = join(dir, "sandboxes", VALID_CONTAINER, "workspace");
    const comsDir = join(dir, "coms");
    mkdirSync(join(workspace, "build"), { recursive: true });
    mkdirSync(comsDir, { recursive: true });

    // Read-only through rtk proxy is allowed on host
    const roDecision = await evaluateBashPolicy({
      command: "rtk proxy ls -la",
      cwd: workspace,
    });
    assert.equal(roDecision.action, "allow");

    // Dangerous rm through rtk proxy is NOT silently allowed on host
    const hostDanger = await evaluateBashPolicy({
      command: "rtk proxy rm -rf build",
      cwd: workspace,
    });
    assert.notEqual(hostDanger.action, "allow");

    // Inside verified Podman peer sandbox: container-local rm through rtk proxy is allowed,
    // while protected targets (/home/peer, $PI_COMS_DIR) and sudo remain blocked.
    const sandboxLocal = await evaluateBashPolicy({
      command: "rtk proxy rm -rf build",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.equal(sandboxLocal.action, "allow");

    const sandboxProtected = await evaluateBashPolicy({
      command: "rtk proxy rm -rf /home/peer",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.notEqual(sandboxProtected.action, "allow");

    const sandboxSudo = await evaluateBashPolicy({
      command: "rtk proxy sudo rm -rf build",
      cwd: workspace,
      inContainer: true,
      comsContainerName: VALID_CONTAINER,
      comsDir,
    });
    assert.notEqual(sandboxSudo.action, "allow");
  });
});

describe("Podman peer Containerfile & installer RTK hardening (#1583)", () => {
  it("Containerfile.peer enforces RTK_TELEMETRY_DISABLED=1 and invokes install.py --all", () => {
    const cf = readFileSync(CONTAINERFILE_PATH, "utf8");
    assert.match(cf, /RTK_TELEMETRY_DISABLED=1/);
    assert.match(cf, /uv run \/tmp\/install\.py --all/);
  });

  it("scripts/install.py verifies SHA-256 checksums for arch-aware rtk binaries and enforces RTK_TELEMETRY_DISABLED=1", () => {
    const src = readFileSync(INSTALL_PY_PATH, "utf8");
    assert.match(src, /checksums\.txt/);
    assert.match(src, /sha256/i);
    assert.match(src, /x86_64-unknown-linux-musl/);
    assert.match(src, /aarch64-unknown-linux/);
    assert.match(src, /export RTK_TELEMETRY_DISABLED=1/);
  });

  it("podman-peer-entrypoint.sh passes bash -n and exports RTK_TELEMETRY_DISABLED=1", () => {
    const syntax = spawnSync("bash", ["-n", ENTRYPOINT_PATH], { encoding: "utf8", timeout: 5000 });
    assert.equal(syntax.status, 0, syntax.stderr);

    const src = readFileSync(ENTRYPOINT_PATH, "utf8");
    assert.match(src, /^export RTK_TELEMETRY_DISABLED=1$/m);
    assert.match(src, /trap '.*' TERM/);
    assert.match(src, /trap '.*' INT/);
  });
});

describe("podman-peer-entrypoint.sh behavioral orphan-process reaping (#1583)", () => {
  it("enforces RTK_TELEMETRY_DISABLED=1 and reaps normal, SIGTERM-ignoring, and setsid grandchildren on SIGTERM", async () => {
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
# 1. Normal background child in pi's process group
sleep 60 &
NORMAL_PID=$!

# 2. SIGTERM-ignoring grandchild in pi's process group (requires SIGKILL escalation)
bash -c 'trap "" TERM; exec sleep 60' &
STUBBORN_PID=$!

# 3. Detached setsid grandchild in a separate process group/session (when setsid exists)
SETSID_PID=0
if command -v setsid >/dev/null 2>&1; then
  setsid bash -c 'trap "" TERM; exec sleep 60' >/dev/null 2>&1 &
  SETSID_PID=$!
fi

# Give subshells a moment to install traps
sleep 0.1
printf '{"piPid":%s,"normalPid":%s,"stubbornPid":%s,"setsidPid":%s,"rtkTelemetry":"%s"}\n' \
  "$$" "$NORMAL_PID" "$STUBBORN_PID" "$SETSID_PID" "\${RTK_TELEMETRY_DISABLED:-}" > "${readyFile}.tmp"
mv "${readyFile}.tmp" "${readyFile}"

# Stub pi itself ignores SIGTERM briefly to exercise full escalation + reaping path
trap '' TERM
while true; do sleep 1; done
`,
    );
    chmodSync(stubPi, 0o755);

    const trackedPids: number[] = [];
    const entry = spawn("bash", [ENTRYPOINT_PATH], {
      cwd: workDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ""}`,
        HOME: peerHome,
        PI_PEER_HOME: peerHome,
        PI_PEER_GITCONFIG_SEED: join(dir, "nonexistent-gitconfig"),
        PI_PEER_GLOBAL_GITIGNORE: join(dir, "nonexistent-gitignore"),
        PI_PEER_HOST_QODO_DIR: join(dir, "nonexistent-qodo"),
        PI_PEER_CNAME: "reap-term-peer",
        PI_PEER_PROJECT: "testproj",
        PI_PEER_REAP_GRACE_MS: "200",
        // Deliberately pass 0 to confirm entrypoint overrides it to 1
        RTK_TELEMETRY_DISABLED: "0",
      },
    });

    try {
      const raw = await waitForFile(readyFile, 8000);
      const info = JSON.parse(raw) as {
        piPid: number;
        normalPid: number;
        stubbornPid: number;
        setsidPid: number;
        rtkTelemetry: string;
      };
      trackedPids.push(info.piPid, info.normalPid, info.stubbornPid);
      if (info.setsidPid > 1) trackedPids.push(info.setsidPid);

      assert.equal(info.rtkTelemetry, "1", "entrypoint must enforce RTK_TELEMETRY_DISABLED=1");
      assert.equal(isPidAlive(info.normalPid), true, "normal child should be alive before SIGTERM");
      assert.equal(isPidAlive(info.stubbornPid), true, "stubborn grandchild should be alive before SIGTERM");
      if (info.setsidPid > 1) {
        assert.equal(isPidAlive(info.setsidPid), true, "setsid grandchild should be alive before SIGTERM");
      }

      entry.kill("SIGTERM");
      const result = await waitForExit(entry, 8000);
      assert.ok(result.code !== null || result.signal !== null, "entrypoint must exit after SIGTERM");

      // Small settle window for kernel process-table cleanup after SIGKILL
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(isPidAlive(info.piPid), false, "stub pi must be reaped");
      assert.equal(isPidAlive(info.normalPid), false, "normal background child must be reaped");
      assert.equal(isPidAlive(info.stubbornPid), false, "SIGTERM-ignoring grandchild must be reaped via SIGKILL");
      if (info.setsidPid > 1) {
        assert.equal(isPidAlive(info.setsidPid), false, "setsid-detached grandchild must be reaped");
      }
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try {
          entry.kill("SIGKILL");
        } catch {
          // already gone
        }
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
# Leave a SIGTERM-ignoring background child behind when pi itself exits 0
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
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH || ""}`,
        HOME: peerHome,
        PI_PEER_HOME: peerHome,
        PI_PEER_GITCONFIG_SEED: join(dir, "nonexistent-gitconfig"),
        PI_PEER_GLOBAL_GITIGNORE: join(dir, "nonexistent-gitignore"),
        PI_PEER_HOST_QODO_DIR: join(dir, "nonexistent-qodo"),
        PI_PEER_CNAME: "reap-exit-peer",
        PI_PEER_PROJECT: "testproj",
        PI_PEER_REAP_GRACE_MS: "200",
      },
    });

    try {
      const rawPid = await waitForFile(pidFile, 8000);
      const orphanPid = Number.parseInt(rawPid, 10);
      assert.ok(Number.isInteger(orphanPid) && orphanPid > 1);
      trackedPids.push(orphanPid);

      const result = await waitForExit(entry, 8000);
      assert.equal(result.code, 0, "entrypoint must preserve pi clean exit code 0");

      await new Promise((r) => setTimeout(r, 80));
      assert.equal(isPidAlive(orphanPid), false, "orphaned process-group grandchild must be reaped after pi exits");
    } finally {
      if (entry.exitCode === null && entry.signalCode === null) {
        try {
          entry.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
      forceKillPids(trackedPids);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("live rtk rewrite & proxy safety (conditional on rtk on PATH) (#1583)", () => {
  const rtkPresent = hasRtkInstalled();

  it("rtk rewrite preserves --porcelain semantics and never corrupts shell redirects within 2s", { skip: !rtkPresent }, () => {
    const rtkEnv = { ...process.env, RTK_TELEMETRY_DISABLED: "1" };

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

    const redirect = spawnSync("rtk", ["rewrite", "cat a > b"], {
      encoding: "utf8",
      timeout: 2000,
      env: rtkEnv,
    });
    assert.equal(redirect.error, undefined, "rtk rewrite on redirect must complete within 2s timeout");
    // Exit 1 with empty stdout means rtk left the shell redirect untouched.
    if (redirect.status === 1) {
      assert.equal(redirect.stdout.trim(), "");
    } else {
      assert.match(redirect.stdout, />\s*b/, "redirect target must never be dropped");
    }
  });

  it("rtk proxy git status --porcelain matches raw git status --porcelain byte-for-byte", { skip: !rtkPresent }, () => {
    const repo = makeTempDir("rtk-porcelain-");
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: GIT_ENV, stdio: "ignore" });
    writeFileSync(join(repo, "untracked.txt"), "hello\n");

    const raw = execFileSync("git", ["status", "--porcelain"], {
      cwd: repo,
      env: GIT_ENV,
      encoding: "utf8",
      timeout: 2000,
    });
    const proxied = execFileSync("rtk", ["proxy", "git", "status", "--porcelain"], {
      cwd: repo,
      env: GIT_ENV,
      encoding: "utf8",
      timeout: 2000,
    });
    assert.equal(raw, "?? untracked.txt\n");
    assert.equal(proxied, raw);
  });
});
