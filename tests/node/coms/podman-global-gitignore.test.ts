/**
 * Focused single-behavior unit tests for Podman sandbox global gitignore mounting,
 * seeded gitconfig, host workspace inspection, and entrypoint wiring (#1566).
 * Run with: npx tsx --test tests/node/coms/podman-global-gitignore.test.ts
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTAINER_GLOBAL_GITIGNORE_PATH,
  buildPodmanRunArgs,
  formatGitconfigSeed,
  prepareSandboxWorkspace,
  resetHostGlobalGitignoreCache,
  setHostGlobalGitignoreOverride,
  writeGitconfigSeed,
} from "../../../scripts/podman-peer-image.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const BASE_RUN_OPTS = {
  imageTag: "localhost/pi-peer:abcdef012345",
  uid: 1000,
  gid: 1000,
  selinuxEnforcing: false,
  cpus: 4,
  memory: "4g",
  piConfigDir: "/opt/host/pi-orchestrator-config",
  agentDir: "/tmp/peer-agent-dir",
  entrypointPath: "/opt/host/scripts/podman-peer-entrypoint.sh",
  gitconfigSeedPath: "/tmp/peer-sandbox/gitconfig.seed",
  workspacePath: "/tmp/peer-sandbox/workspace",
  comsDir: "/tmp/host-coms",
  cname: "worker-1",
  project: "my-project",
  env: {},
};

function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "base\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
}

describe("Podman buildPodmanRunArgs global gitignore mount (#1566)", () => {
  afterEach(() => {
    resetHostGlobalGitignoreCache();
  });

  it("mounts hostGlobalGitignorePath read-only at /opt/gitignore.global when present", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalGitignorePath: "/home/tester/.config/git/ignore",
    });
    assert.ok(argv.includes(`/home/tester/.config/git/ignore:${CONTAINER_GLOBAL_GITIGNORE_PATH}:ro`));
  });

  it("omits /opt/gitignore.global mount when hostGlobalGitignorePath is absent", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalGitignorePath: null,
    });
    assert.equal(argv.some((a) => a.includes(CONTAINER_GLOBAL_GITIGNORE_PATH)), false);
  });

  it("omits /opt/gitignore.global mount when hostGlobalGitignorePath contains a colon", () => {
    const argv = buildPodmanRunArgs({
      ...BASE_RUN_OPTS,
      hostGlobalGitignorePath: "/home/tester/bad:path/ignore",
    });
    assert.equal(argv.some((a) => a.includes(CONTAINER_GLOBAL_GITIGNORE_PATH)), false);
  });
});

describe("Podman gitconfig.seed global gitignore wiring (#1566)", () => {
  afterEach(() => {
    resetHostGlobalGitignoreCache();
  });

  it("configures core.excludesFile to /opt/gitignore.global when host global gitignore is present", () => {
    const content = formatGitconfigSeed(
      { name: "Alice", email: "alice@example.com" },
      { hostGlobalGitignorePath: "/home/tester/.gitignore_global" },
    );
    assert.ok(content.includes(`[core]\n\texcludesFile = ${CONTAINER_GLOBAL_GITIGNORE_PATH}\n`));
    assert.ok(content.includes("[user]\n\tname = Alice\n\temail = alice@example.com\n"));
    assert.ok(content.includes("[safe]\n\tdirectory = *\n"));
  });

  it("omits core.excludesFile from gitconfig.seed when host global gitignore is absent", () => {
    const content = formatGitconfigSeed(
      { name: "Alice", email: "alice@example.com" },
      { hostGlobalGitignorePath: null },
    );
    assert.equal(content.includes("excludesFile"), false);
    assert.ok(content.includes("[safe]\n\tdirectory = *\n"));
  });

  it("omits core.excludesFile from gitconfig.seed when host path is not mountable", () => {
    const content = formatGitconfigSeed(
      { name: "Alice", email: "alice@example.com" },
      { hostGlobalGitignorePath: "/home/tester/bad:dir/ignore" },
    );
    assert.equal(content.includes("excludesFile"), false);
  });

  it("writes gitconfig.seed to disk with core.excludesFile via writeGitconfigSeed", () => {
    const tmp = makeTempDir("podman-gitconfig-seed-");
    try {
      const seedPath = writeGitconfigSeed(tmp, tmp, {
        identity: { name: "Bob", email: "bob@example.com" },
        hostGlobalGitignorePath: "/home/bob/.config/git/ignore",
      });
      const written = readFileSync(seedPath, "utf8");
      assert.ok(written.includes(`[core]\n\texcludesFile = ${CONTAINER_GLOBAL_GITIGNORE_PATH}\n`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("prepareSandboxWorkspace global gitignore inspection (#1566)", () => {
  afterEach(() => {
    resetHostGlobalGitignoreCache();
  });

  it("passes -c core.excludesFile with GIT_CONFIG_GLOBAL=/dev/null during workspace dirty check", () => {
    const tmp = makeTempDir("podman-ws-gi-");
    try {
      const srcRepo = join(tmp, "src");
      const sandboxDir = join(tmp, "sandbox");
      const ignoreFile = join(tmp, "global.ignore");
      initTempGitRepo(srcRepo);
      writeFileSync(ignoreFile, ".pi/\n.dev/\n");
      setHostGlobalGitignoreOverride(ignoreFile);

      // Initial clone
      prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: srcRepo,
        project: "proj",
        cname: "w1",
        hostGlobalGitignorePath: ignoreFile,
      });

      // Advance source HEAD so next prepareSandboxWorkspace runs the host-side dirty inspection
      writeFileSync(join(srcRepo, "README.md"), "updated\n");
      execFileSync("git", ["add", "README.md"], { cwd: srcRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "second"], { cwd: srcRepo, stdio: "ignore" });

      const captured: {
        args: string[] | null;
        env: Record<string, string | undefined> | null;
      } = { args: null, env: null };
      const spyExec = (cmd: string, args: string[], opts: any) => {
        if (cmd === "git" && args.includes("status") && args.includes("--ignored=matching")) {
          captured.args = args;
          captured.env = opts?.env ?? null;
        }
        return execFileSync(cmd, args, opts);
      };

      prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: srcRepo,
        project: "proj",
        cname: "w1",
        hostGlobalGitignorePath: ignoreFile,
        execFileSync: spyExec,
      });

      assert.ok(captured.args !== null, "expected host-side git status inspection call");
      const idx = captured.args.indexOf(`core.excludesFile=${ignoreFile}`);
      assert.ok(idx > 0);
      assert.equal(captured.args[idx - 1], "-c");
      assert.equal(captured.env?.GIT_CONFIG_GLOBAL, "/dev/null");
      assert.equal(captured.env?.GIT_CONFIG_NOSYSTEM, "1");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("omits -c core.excludesFile during workspace dirty check when no global gitignore exists", () => {
    const tmp = makeTempDir("podman-ws-nogi-");
    try {
      const srcRepo = join(tmp, "src");
      const sandboxDir = join(tmp, "sandbox");
      initTempGitRepo(srcRepo);
      setHostGlobalGitignoreOverride(null);

      prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: srcRepo,
        project: "proj",
        cname: "w1",
        hostGlobalGitignorePath: null,
      });

      writeFileSync(join(srcRepo, "README.md"), "updated\n");
      execFileSync("git", ["add", "README.md"], { cwd: srcRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "second"], { cwd: srcRepo, stdio: "ignore" });

      const captured: { args: string[] | null } = { args: null };
      const spyExec = (cmd: string, args: string[], opts: any) => {
        if (cmd === "git" && args.includes("status") && args.includes("--ignored=matching")) {
          captured.args = args;
        }
        return execFileSync(cmd, args, opts);
      };

      prepareSandboxWorkspace({
        sandboxDir,
        sourceCwd: srcRepo,
        project: "proj",
        cname: "w1",
        hostGlobalGitignorePath: null,
        execFileSync: spyExec,
      });

      assert.ok(captured.args !== null);
      assert.equal(captured.args.some((a) => a.startsWith("core.excludesFile=")), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("podman-peer-entrypoint.sh global gitignore handling (#1566)", () => {
  it("preserves /opt/gitignore.global when mounted instead of overwriting core.excludesfile", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh"), "utf8");
    assert.ok(src.includes("if [ -r /opt/gitignore.global ]; then"));
    assert.ok(src.includes("git config --global core.excludesfile /opt/gitignore.global"));
  });

  it("retains fallback container gitignore seeding when /opt/gitignore.global is absent", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh"), "utf8");
    assert.ok(src.includes('GITIGNORE_PATH="/home/peer/.config/git/ignore"'));
    assert.ok(src.includes('for entry in ".pi/" ".worktrees/"; do'));
  });
});
