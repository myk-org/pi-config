/**
 * Tests for Podman sandbox global gitignore mounting, seeded gitconfig,
 * host workspace inspection, and entrypoint wiring (#1566).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  buildPodmanRunArgs,
  formatGitconfigSeed,
  prepareSandboxWorkspace,
  resetHostGlobalGitignoreCache,
  setHostGlobalGitignoreOverride,
  stageHostGlobalGitignoreForPodman,
  writeGitconfigSeed,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");

const BASE_RUN_OPTS = {
  imageTag: "localhost/pi-peer:abcdef012345",
  uid: 1000, gid: 1000, selinuxEnforcing: false, cpus: 4, memory: "4g",
  piConfigDir: "/opt/host/pi-orchestrator-config", agentDir: "/tmp/peer-agent-dir",
  entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
  gitconfigSeedPath: "/tmp/peer-sandbox/gitconfig.seed", workspacePath: "/tmp/peer-sandbox/workspace",
  comsDir: "/tmp/host-coms", cname: "worker-1", project: "my-project", env: {},
};

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, env, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "ignore" });
}

describe("Podman global gitignore mount, gitconfig.seed, and dirty inspection (#1566)", () => {
  afterEach(() => resetHostGlobalGitignoreCache());

  it("wires buildPodmanRunArgs, gitconfig.seed, colon-path staging, and rejects unmountable paths", () => {
    const okArgv = buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostGlobalGitignorePath: "/home/tester/.config/git/ignore" });
    assert.ok(okArgv.includes(`/home/tester/.config/git/ignore:${CONTAINER_GLOBAL_GITIGNORE_PATH}:ro`));
    for (const bad of [null, "/home/tester/bad:path/ignore"]) {
      assert.equal(buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostGlobalGitignorePath: bad }).some((a) => a.includes(CONTAINER_GLOBAL_GITIGNORE_PATH)), false);
      assert.equal(formatGitconfigSeed({ name: "Alice", email: "a@e" }, { hostGlobalGitignorePath: bad }).includes("excludesFile"), false);
    }

    const withExcl = formatGitconfigSeed({ name: "Alice", email: "alice@example.com" }, { hostGlobalGitignorePath: "/home/tester/.gitignore_global" });
    assert.ok(withExcl.includes(`[core]\n\texcludesFile = ${CONTAINER_GLOBAL_GITIGNORE_PATH}\n`));

    if (process.platform !== "win32") {
      const tmp = makeTempDir("podman-gi-colon-");
      try {
        const hostIgnore = join(tmp, "git:ignore.global");
        const sandboxDir = join(tmp, "sandbox");
        writeFileSync(hostIgnore, ".pi/\n.dev/\n");
        const staged = stageHostGlobalGitignoreForPodman(sandboxDir, hostIgnore);
        assert.equal(staged, join(sandboxDir, "gitignore.global.seed"));
        assert.equal(readFileSync(staged!, "utf8"), ".pi/\n.dev/\n");
        assert.ok(buildPodmanRunArgs({ ...BASE_RUN_OPTS, hostGlobalGitignorePath: staged }).includes(`${staged}:${CONTAINER_GLOBAL_GITIGNORE_PATH}:ro`));
        const seedPath = writeGitconfigSeed(sandboxDir, tmp, { identity: { name: "Alice", email: "a@e" }, hostGlobalGitignorePath: staged });
        assert.ok(readFileSync(seedPath, "utf8").includes(`[core]\n\texcludesFile = ${CONTAINER_GLOBAL_GITIGNORE_PATH}\n`));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("passes -c core.excludesFile with GIT_CONFIG_GLOBAL=/dev/null during dirty check only when present", () => {
    for (const withIgnore of [true, false]) {
      const tmp = makeTempDir(`podman-ws-gi-${withIgnore}-`);
      try {
        const srcRepo = join(tmp, "src");
        const sandboxDir = join(tmp, "sandbox");
        const ignoreFile = withIgnore ? join(tmp, "global.ignore") : null;
        initTempGitRepo(srcRepo);
        if (ignoreFile) writeFileSync(ignoreFile, ".pi/\n.dev/\n");
        setHostGlobalGitignoreOverride(ignoreFile);

        prepareSandboxWorkspace({ sandboxDir, sourceCwd: srcRepo, project: "proj", cname: "w1", hostGlobalGitignorePath: ignoreFile });
        writeFileSync(join(srcRepo, "README.md"), "updated\n");
        execFileSync("git", ["add", "README.md"], { cwd: srcRepo, env: isolatedGitEnv(), stdio: "ignore" });
        execFileSync("git", ["commit", "-m", "second"], { cwd: srcRepo, env: isolatedGitEnv(), stdio: "ignore" });

        const captured: { args: string[] | null; env: Record<string, string | undefined> | null } = { args: null, env: null };
        prepareSandboxWorkspace({
          sandboxDir, sourceCwd: srcRepo, project: "proj", cname: "w1", hostGlobalGitignorePath: ignoreFile,
          execFileSync: (cmd: string, args: string[], opts: any) => {
            if (cmd === "git" && args.includes("status") && args.includes("--ignored=matching")) {
              captured.args = args;
              captured.env = opts?.env ?? null;
            }
            return execFileSync(cmd, args, opts);
          },
        });

        assert.ok(captured.args !== null);
        if (ignoreFile) {
          const idx = captured.args.indexOf(`core.excludesFile=${ignoreFile}`);
          assert.ok(idx > 0 && captured.args[idx - 1] === "-c");
          assert.equal(captured.env?.GIT_CONFIG_GLOBAL, "/dev/null");
          assert.equal(captured.env?.GIT_CONFIG_NOSYSTEM, "1");
        } else {
          assert.equal(captured.args.some((a) => a.startsWith("core.excludesFile=")), false);
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("entrypoint preserves mounted host excludesfile (with .pi/.worktrees via info/exclude) and creates fallback when absent", () => {
    const runSetup = (repoDir: string, peerHome: string, seedPath: string, hostGitignorePath: string) => {
      execFileSync("bash", [ENTRYPOINT_PATH], {
        cwd: repoDir, encoding: "utf8",
        env: isolatedChildEnv(peerHome, {
          PATH: process.env.PATH, PI_PEER_HOME: peerHome,
          PI_PEER_GITCONFIG_SEED: seedPath, PI_PEER_GLOBAL_GITIGNORE: hostGitignorePath, PI_PEER_ENTRYPOINT_SETUP_ONLY: "1",
        }),
      });
    };

    // 1. Mounted host file (omitting .pi/ & .worktrees/) -> keeps core.excludesfile & ignores .dev/, .pi/, .worktrees/
    const tmp1 = makeTempDir("podman-ep-mounted-");
    try {
      const repoDir = join(tmp1, "repo");
      const peerHome = join(tmp1, "peer-home");
      const hostIgnore = join(tmp1, "gitignore.global");
      const seedPath = join(tmp1, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(hostIgnore, ".dev/\n");
      writeFileSync(seedPath, `[core]\n\texcludesFile = ${hostIgnore}\n[safe]\n\tdirectory = *\n`);
      runSetup(repoDir, peerHome, seedPath, hostIgnore);

      const env = isolatedChildEnv(peerHome, { PATH: process.env.PATH });
      assert.equal(execFileSync("git", ["config", "--global", "--get", "core.excludesfile"], { cwd: repoDir, encoding: "utf8", env }).trim(), hostIgnore);
      assert.equal(existsSync(join(peerHome, ".config", "git", "ignore")), false);
      for (const [d, f] of [[".dev", "n.md"], [".pi", "s.json"], [".worktrees/wt1", "f.txt"]]) {
        mkdirSync(join(repoDir, d), { recursive: true });
        writeFileSync(join(repoDir, d, f), "x\n");
      }
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8", env }).trim(), "");
    } finally {
      rmSync(tmp1, { recursive: true, force: true });
    }

    // 2. Absent host file -> creates fallback ~/.config/git/ignore with .pi/ & .worktrees/
    const tmp2 = makeTempDir("podman-ep-fallback-");
    try {
      const repoDir = join(tmp2, "repo");
      const peerHome = join(tmp2, "peer-home");
      const seedPath = join(tmp2, "gitconfig.seed");
      initTempGitRepo(repoDir);
      mkdirSync(peerHome, { recursive: true });
      writeFileSync(seedPath, "[safe]\n\tdirectory = *\n");
      runSetup(repoDir, peerHome, seedPath, join(tmp2, "nonexistent-gitignore"));

      const fallbackFile = join(peerHome, ".config", "git", "ignore");
      const env = isolatedChildEnv(peerHome, { PATH: process.env.PATH });
      assert.equal(execFileSync("git", ["config", "--global", "--get", "core.excludesfile"], { cwd: repoDir, encoding: "utf8", env }).trim(), fallbackFile);
      const lines = readFileSync(fallbackFile, "utf8").split("\n").filter(Boolean);
      assert.ok(lines.includes(".pi/") && lines.includes(".worktrees/"));
    } finally {
      rmSync(tmp2, { recursive: true, force: true });
    }
  });
});
