/**
 * #1504 — Unit tests for unregistered `.pi/` / `graft` ghost directory cleanup
 * under `.worktrees/` on `executeGuardedWorktreeRemove`, `runWorktreePrune`,
 * `worktree_status(action="prune")`, and PiDash `pruneWorktreesOp`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitAsyncRunner } from "../../../extensions/orchestrator/git-helpers.js";
import {
  executeGuardedWorktreeRemove,
  pruneOrphanedWorktreeShells,
  runWorktreePrune,
} from "../../../extensions/orchestrator/worktree.js";
import { classifyGhostWorktreeDir, type WorktreePeerInfo } from "../../../extensions/orchestrator/worktree-helpers.js";
import type { Logger } from "../../../extensions/shared/logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

interface CapturedLog {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  data?: unknown;
}

function makeCapturingLogger(): { logger: Logger; entries: CapturedLog[] } {
  const entries: CapturedLog[] = [];
  const logger: Logger = {
    debug(msg, data) { entries.push({ level: "debug", msg, data }); },
    info(msg, data) { entries.push({ level: "info", msg, data }); },
    warn(msg, data) { entries.push({ level: "warn", msg, data }); },
    error(msg, data) { entries.push({ level: "error", msg, data }); },
    isDebugEnabled: () => true,
  };
  return { logger, entries };
}

function initTempGitRepo(rootDir: string): string {
  const repoDir = join(rootDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repoDir], { stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  writeFileSync(join(repoDir, ".gitignore"), ".pi/\ngraft\n");
  writeFileSync(join(repoDir, "README.md"), "# repo\n");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
  return repoDir;
}

const noPeers = { readLivePeers: () => [] as WorktreePeerInfo[] };

describe("classifyGhostWorktreeDir (#1504)", () => {

  it("rejects a directory containing user files alongside .pi", () => {
    const dir = makeTempDir("wt-ghost-cls-");
    try {
      const mixed = join(dir, "mixed");
      mkdirSync(join(mixed, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(mixed, "notes.txt"), "keep me\n");
      const res = classifyGhostWorktreeDir(mixed);
      assert.equal(res.safe, false);
      if (!res.safe) {
        assert.equal(res.reason, "unexpected_entries");
        assert.deepEqual(res.unexpectedEntries, ["notes.txt"]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a symlink", () => {
    const dir = makeTempDir("wt-ghost-cls-");
    try {
      const target = join(dir, "outside");
      mkdirSync(join(target, ".pi"), { recursive: true });
      const link = join(dir, "link");
      symlinkSync(target, link, "dir");
      const res = classifyGhostWorktreeDir(link);
      assert.equal(res.safe, false);
      if (!res.safe) assert.equal(res.reason, "symlink");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("pruneOrphanedWorktreeShells / runWorktreePrune (#1504)", () => {
  it("removes an unregistered .pi-only ghost directory under .worktrees during prune", async () => {
    const dir = makeTempDir("wt-ghost-prune-");
    try {
      const repoDir = initTempGitRepo(dir);
      const ghostDir = join(repoDir, ".worktrees", "ghost-pi");
      mkdirSync(join(ghostDir, ".pi", "tmp"), { recursive: true });
      mkdirSync(join(ghostDir, ".pi", "data"), { recursive: true });
      writeFileSync(join(ghostDir, ".pi", "tmp", "scratch.txt"), "tmp\n");
      const { logger, entries } = makeCapturingLogger();

      const res = await runWorktreePrune(repoDir, { ...noPeers, logger });
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, ["ghost-pi"]);
      assert.deepEqual(res.skippedGhosts, []);
      assert.equal(existsSync(ghostDir), false);
      assert.match(res.message, /ghost-pi/);
      assert.equal(entries.some((e) => e.level === "info" && e.msg === "worktree_ghost_removed"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never removes a real registered worktree under .worktrees during prune", async () => {
    const dir = makeTempDir("wt-ghost-reg-");
    try {
      const repoDir = initTempGitRepo(dir);
      const registeredWt = join(repoDir, ".worktrees", "active-wt");
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/active", registeredWt], {
        cwd: repoDir,
        stdio: "ignore", env: isolatedGitEnv()
      });
      mkdirSync(join(registeredWt, ".pi", "tmp"), { recursive: true });

      const res = await runWorktreePrune(repoDir, noPeers);
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, []);
      assert.deepEqual(res.skippedGhosts, []);
      assert.equal(existsSync(registeredWt), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips an unregistered directory containing user files under .worktrees", async () => {
    const dir = makeTempDir("wt-ghost-userfile-");
    try {
      const repoDir = initTempGitRepo(dir);
      const userDir = join(repoDir, ".worktrees", "keep-notes");
      mkdirSync(join(userDir, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(userDir, "notes.txt"), "important user data\n");
      const { logger, entries } = makeCapturingLogger();

      const res = await runWorktreePrune(repoDir, { ...noPeers, logger });
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, []);
      assert.deepEqual(res.skippedGhosts, ["keep-notes"]);
      assert.equal(existsSync(join(userDir, "notes.txt")), true);
      assert.match(res.message, /Skipped 1 unregistered dir/);
      assert.match(res.message, /keep-notes/);
      assert.equal(entries.some((e) => e.level === "info" && e.msg === "worktree_ghost_skip_unsafe"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never follows or deletes a symlink under .worktrees pointing outside the repo", async () => {
    const dir = makeTempDir("wt-ghost-symlink-");
    try {
      const repoDir = initTempGitRepo(dir);
      const outsideDir = join(dir, "outside-target");
      mkdirSync(join(outsideDir, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(outsideDir, ".pi", "tmp", "precious.txt"), "do not touch\n");

      const worktreesDir = join(repoDir, ".worktrees");
      mkdirSync(worktreesDir, { recursive: true });
      const linkPath = join(worktreesDir, "escape-link");
      symlinkSync(outsideDir, linkPath, "dir");
      const { logger, entries } = makeCapturingLogger();

      const res = await runWorktreePrune(repoDir, { ...noPeers, logger });
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, []);
      assert.deepEqual(res.skippedGhosts, ["escape-link"]);
      assert.equal(existsSync(linkPath), true);
      assert.equal(readFileSync(join(outsideDir, ".pi", "tmp", "precious.txt"), "utf-8"), "do not touch\n");
      assert.equal(entries.some((e) => e.level === "warn" && e.msg === "worktree_ghost_skip_symlink"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a ghost directory occupied by a live COMS peer during prune", async () => {
    const dir = makeTempDir("wt-ghost-livepeer-");
    try {
      const repoDir = initTempGitRepo(dir);
      const ghostDir = join(repoDir, ".worktrees", "peer-ghost");
      mkdirSync(join(ghostDir, ".pi", "tmp"), { recursive: true });
      const { logger, entries } = makeCapturingLogger();
      const livePeer: WorktreePeerInfo = {
        name: "peer-active",
        project: "repo",
        cwd: ghostDir,
        busy: true,
        pid: process.pid,
        purpose: "running",
      };

      const res = await runWorktreePrune(repoDir, {
        inspectLivePeers: () => ({ peers: [livePeer], verified: true }),
        logger,
      });
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, []);
      assert.deepEqual(res.skippedGhosts, ["peer-ghost"]);
      assert.equal(existsSync(ghostDir), true);
      assert.equal(entries.some((e) => e.level === "warn" && e.msg === "worktree_ghost_skip_live_peer"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed without removing ghosts when COMS peer verification fails", async () => {
    const dir = makeTempDir("wt-ghost-unverified-peers-");
    try {
      const repoDir = initTempGitRepo(dir);
      const ghostDir = join(repoDir, ".worktrees", "peer-unverified-ghost");
      mkdirSync(join(ghostDir, ".pi", "tmp"), { recursive: true });
      const { logger, entries } = makeCapturingLogger();

      const res = await runWorktreePrune(repoDir, {
        inspectLivePeers: () => ({ peers: [], verified: false, error: "EACCES reading COMS registry" }),
        logger,
      });
      assert.equal(res.ok, false);
      assert.deepEqual(res.removedGhosts, []);
      assert.equal(existsSync(ghostDir), true);
      assert.equal(entries.some((e) => e.level === "warn" && e.msg === "worktree_ghost_prune_peers_unverified"), true);
      assert.equal(entries.some((e) => e.level === "error" && e.msg === "worktree_prune"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed without deleting ghost directories when git worktree list fails", async () => {
    const dir = makeTempDir("wt-ghost-failclosed-");
    try {
      const repoDir = initTempGitRepo(dir);
      const ghostDir = join(repoDir, ".worktrees", "ghost-untouched");
      mkdirSync(join(ghostDir, ".pi", "tmp"), { recursive: true });
      const { logger, entries } = makeCapturingLogger();

      const failingListRunner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "prune") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "list") {
          return { stdout: "", stderr: "fatal: lock file exists", code: 128 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const direct = await pruneOrphanedWorktreeShells(repoDir, {
        runGitAsync: failingListRunner,
        ...noPeers,
        logger,
      });
      assert.equal(direct.ok, false);
      assert.deepEqual(direct.removed, []);
      assert.equal(existsSync(ghostDir), true);
      assert.equal(entries.some((e) => e.level === "warn" && e.msg === "worktree_ghost_prune_list_failed"), true);

      const pruned = await runWorktreePrune(repoDir, {
        runGitAsync: failingListRunner,
        ...noPeers,
        logger,
      });
      assert.equal(pruned.ok, false);
      assert.deepEqual(pruned.removedGhosts, []);
      assert.equal(existsSync(ghostDir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sweeps ghost directories under the main repo .worktrees when invoked from a linked worktree", async () => {
    const dir = makeTempDir("wt-ghost-from-linked-");
    try {
      const repoDir = initTempGitRepo(dir);
      const linkedWt = join(repoDir, ".worktrees", "live-linked");
      execFileSync("git", ["worktree", "add", "-q", "-b", "feat/live", linkedWt], { cwd: repoDir, stdio: "ignore", env: isolatedGitEnv() });
      const ghostDir = join(repoDir, ".worktrees", "dead-ghost");
      mkdirSync(join(ghostDir, ".pi", "memory"), { recursive: true });

      const res = await runWorktreePrune(linkedWt, noPeers);
      assert.equal(res.ok, true);
      assert.deepEqual(res.removedGhosts, ["dead-ghost"]);
      assert.equal(existsSync(ghostDir), false);
      assert.equal(existsSync(linkedWt), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("executeGuardedWorktreeRemove ghost cleanup (#1504)", () => {
  it("cleans up leftover .pi ghost directory after git worktree remove unregisters the worktree", async () => {
    const dir = makeTempDir("wt-remove-ghost-");
    try {
      const repoDir = initTempGitRepo(dir);
      const targetWt = join(repoDir, ".worktrees", "feat-ghost");
      mkdirSync(join(targetWt, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(targetWt, ".pi", "tmp", "leftover.log"), "leftover\n");

      let registered = true;
      let changed = 0;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const blocks = [
            `worktree ${repoDir}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n`,
          ];
          if (registered) {
            blocks.push(
              `worktree ${targetWt}\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/ghost\n`,
            );
          }
          return { stdout: blocks.join("\n"), stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          registered = false;
          return {
            stdout: "",
            stderr: `error: failed to delete '${targetWt}': Directory not empty`,
            code: 255,
          };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await executeGuardedWorktreeRemove(repoDir, targetWt, {
        runGitAsync: runner,
        readLivePeers: () => [],
        onWorktreesChanged: () => { changed++; },
      });
      assert.equal(res.ok, true);
      assert.equal(res.cleanedGhost, true);
      assert.equal(existsSync(targetWt), false);
      assert.equal(changed, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses ghost cleanup when targetPath is replaced by a symlink during git worktree remove", async () => {
    const dir = makeTempDir("wt-remove-swap-");
    try {
      const repoDir = initTempGitRepo(dir);
      const targetWt = join(repoDir, ".worktrees", "swap-target");
      const unrelatedDir = join(dir, "unrelated-pi-only");
      mkdirSync(join(targetWt, ".pi", "tmp"), { recursive: true });
      mkdirSync(join(unrelatedDir, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(unrelatedDir, ".pi", "tmp", "keep.txt"), "safe\n");
      const { logger, entries } = makeCapturingLogger();

      let registered = true;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const blocks = [
            `worktree ${repoDir}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n`,
          ];
          if (registered) {
            blocks.push(
              `worktree ${targetWt}\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/swap\n`,
            );
          }
          return { stdout: blocks.join("\n"), stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          registered = false;
          // Simulate concurrent replacement with a symlink pointing to an unrelated .pi-only directory
          rmSync(targetWt, { recursive: true, force: true });
          symlinkSync(unrelatedDir, targetWt, "dir");
          return { stdout: "", stderr: "error: failed to delete: Directory not empty", code: 255 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await executeGuardedWorktreeRemove(repoDir, targetWt, {
        runGitAsync: runner,
        readLivePeers: () => [],
        logger,
      });
      assert.equal(res.ok, false);
      assert.equal(readFileSync(join(unrelatedDir, ".pi", "tmp", "keep.txt"), "utf-8"), "safe\n");
      assert.equal(entries.some((e) => e.level === "warn" && e.msg === "worktree_ghost_path_changed"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses ghost cleanup when git worktree remove fails before unregistering", async () => {
    const dir = makeTempDir("wt-remove-stillreg-");
    try {
      const repoDir = initTempGitRepo(dir);
      const targetWt = join(repoDir, ".worktrees", "still-reg");
      mkdirSync(join(targetWt, ".pi", "tmp"), { recursive: true });

      const porcelain = [
        `worktree ${repoDir}`,
        "HEAD 1111111111111111111111111111111111111111",
        "branch refs/heads/main",
        "",
        `worktree ${targetWt}`,
        "HEAD 2222222222222222222222222222222222222222",
        "branch refs/heads/feat/still-reg",
        "",
      ].join("\n");
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") return { stdout: porcelain, stderr: "", code: 0 };
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          return { stdout: "", stderr: "fatal: working trees containing submodules cannot be moved or removed", code: 128 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await executeGuardedWorktreeRemove(repoDir, targetWt, {
        runGitAsync: runner,
        readLivePeers: () => [],
      });
      assert.equal(res.ok, false);
      assert.equal(existsSync(targetWt), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses ghost cleanup when leftover directory contains non-allowlisted user files", async () => {
    const dir = makeTempDir("wt-remove-nonallow-");
    try {
      const repoDir = initTempGitRepo(dir);
      const targetWt = join(repoDir, ".worktrees", "has-notes");
      mkdirSync(join(targetWt, ".pi", "tmp"), { recursive: true });
      writeFileSync(join(targetWt, "notes.txt"), "do not delete\n");
      const { logger, entries } = makeCapturingLogger();

      let registered = true;
      const runner: GitAsyncRunner = async (args) => {
        if (args[0] === "worktree" && args[1] === "list") {
          const blocks = [
            `worktree ${repoDir}\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n`,
          ];
          if (registered) {
            blocks.push(
              `worktree ${targetWt}\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/notes\n`,
            );
          }
          return { stdout: blocks.join("\n"), stderr: "", code: 0 };
        }
        if (args[0] === "status") return { stdout: "", stderr: "", code: 0 };
        if (args[0] === "worktree" && args[1] === "remove") {
          registered = false;
          return { stdout: "", stderr: "error: failed to delete: Directory not empty", code: 255 };
        }
        return { stdout: "", stderr: "", code: 0 };
      };

      const res = await executeGuardedWorktreeRemove(repoDir, targetWt, {
        runGitAsync: runner,
        readLivePeers: () => [],
        logger,
      });
      assert.equal(res.ok, false);
      assert.equal(existsSync(join(targetWt, "notes.txt")), true);
      assert.equal(entries.some((e) => e.level === "info" && e.msg === "worktree_remove_ghost_skip_unsafe"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
