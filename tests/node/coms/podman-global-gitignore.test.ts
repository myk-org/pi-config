/**
 * Tests for Podman sandbox global gitignore mounting, seeded gitconfig,
 * host workspace inspection, and entrypoint wiring (#1566).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  resetHostGlobalGitignoreCache,
} from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRYPOINT_PATH = join(REPO_ROOT, "scripts", "podman-peer-entrypoint.sh");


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

  it("entrypoint preserves mounted host excludesfile (with .pi/.worktrees via info/exclude)", () => {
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
  });
});
