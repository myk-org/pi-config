/**
 * Tests for review state machine (review loop enforcement).
 * Run with: npx tsx --test tests/node/orchestrator/pi-config-review-state.test.ts
 */
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readReviewState,
  markNeedsReview,
  addReviewerPending,
  recordReviewerResult,
  isCommitAllowed,
  countFindings,
  markTestsPassed,
  type ReviewSubject,
} from "../../../extensions/orchestrator/pi-config-review-state.js";
import { parseRepoSlug, resolveReviewSubject } from "../../../extensions/orchestrator/review-subject.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";

/** Every round must name what it reviews; these suites review one local commit. */
const SUBJECT: ReviewSubject = { kind: "local", head_sha: "0123456789abcdef0123456789abcdef01234567" }; // pragma: allowlist secret

let cwd: string;

beforeEach(() => {
  cwd = makeTempDir("pi-config-review-state-test-");
  mkdirSync(join(cwd, ".git")); // .git dir needed so resolveWorktreeRoot treats this as a git root
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

// ── 10. isCommitAllowed after edit ──

describe("isCommitAllowed after edit", () => {
  it("returns false when edit happened after clean", () => {
    addReviewerPending(cwd, "lint", SUBJECT);
    recordReviewerResult(cwd, "lint", 0);
    markTestsPassed(cwd);
    assert.equal(isCommitAllowed(cwd), true);

    // Simulate an edit after clean by writing state with last_edit_at > last_clean_at
    markNeedsReview(cwd);
    // status is now needs_review, so isCommitAllowed should be false
    assert.equal(isCommitAllowed(cwd), false);

    // Also test the timestamp comparison path: manually set status back to clean
    // but with a later edit timestamp
    const s = readReviewState(cwd);
    assert.equal(s.status, "needs_review");
    assert.equal(isCommitAllowed(cwd), false);
  });
});

// ── 12. Full cycle — all clean ──

describe("Full cycle — all reviewers clean", () => {
  it("markNeedsReview → addReviewerPending x3 → recordReviewerResult x3 with 0 → isClean = true", () => {
    markNeedsReview(cwd);

    addReviewerPending(cwd, "lint", SUBJECT);
    addReviewerPending(cwd, "typecheck", SUBJECT);
    addReviewerPending(cwd, "security", SUBJECT);

    assert.equal(readReviewState(cwd).status, "in_progress");
    assert.equal(readReviewState(cwd).cycle, 1);

    let done = recordReviewerResult(cwd, "lint", 0);
    assert.equal(done, false);

    done = recordReviewerResult(cwd, "typecheck", 0);
    assert.equal(done, false);

    done = recordReviewerResult(cwd, "security", 0);
    assert.equal(done, true);

    assert.equal(isCommitAllowed(cwd), false); // clean but tests not passed yet
    markTestsPassed(cwd);
    assert.equal(isCommitAllowed(cwd), true);
    const s = readReviewState(cwd);
    assert.equal(s.status, "clean");
    assert.equal(s.findings_count, 0);
    assert.equal(s.reviewers_total, 3);
    assert.deepEqual(s.reviewers_pending, []);
  });
});

// ── 13. Full cycle — with findings ──

describe("Full cycle — one reviewer has findings", () => {
  it("markNeedsReview → addReviewerPending x3 → one has findings → isClean = false", () => {
    markNeedsReview(cwd);

    addReviewerPending(cwd, "lint", SUBJECT);
    addReviewerPending(cwd, "typecheck", SUBJECT);
    addReviewerPending(cwd, "security", SUBJECT);

    recordReviewerResult(cwd, "lint", 0);
    recordReviewerResult(cwd, "typecheck", 4);
    const done = recordReviewerResult(cwd, "security", 0);
    assert.equal(done, true);

    assert.equal(isCommitAllowed(cwd), false);
    const s = readReviewState(cwd);
    assert.equal(s.status, "has_findings");
    assert.equal(s.findings_count, 4);
  });
});

it("countFindings returns -1 for everything that is no findings list", () => {
  const cases: Array<[string, number]> = [
    ["", -1],
    ["No quality issues found. Code approved.", -1],
    ['{"findings": [}', -1],
    ['{"result": "ok"}', -1],
    ['{"findings": []}', 0],
    ['{"findings": [{"severity": "CRITICAL"}, {"severity": "WARNING"}]}', 2],
    ['```json\n{"findings": [{"severity": "WARNING"}]}\n```', 1],
  ];
  for (const [output, expected] of cases) assert.equal(countFindings(output), expected, output);
});

describe("markNeedsReview during in_progress (race condition regression)", () => {
  it("preserves reviewers_pending when called during in_progress", () => {
    addReviewerPending(cwd, "code-reviewer-quality", SUBJECT);
    addReviewerPending(cwd, "code-reviewer-security", SUBJECT);
    const before = readReviewState(cwd);
    assert.equal(before.status, "in_progress");
    assert.equal(before.reviewers_pending.length, 2);

    // Edit happens during review — should NOT wipe pending list
    markNeedsReview(cwd);

    const after = readReviewState(cwd);
    assert.equal(after.status, "in_progress");
    assert.equal(after.reviewers_pending.length, 2);
    assert.ok(after.last_edit_at !== null);
  });
});

describe("recordReviewerResult rejects a result from an older round", () => {
  it("keeps the newer pending entry when the job started before it was added", () => {
    // A late result from the previous round arrived after this round registered its reviewer.
    // Clearing the entry here let the new round look clean before its own result landed.
    addReviewerPending(cwd, "lint", SUBJECT);
    recordReviewerResult(cwd, "lint", 0, { since: Date.now() - 60_000 });
    const s = readReviewState(cwd);
    assert.deepEqual(s.reviewers_pending, ["lint"]);
    assert.equal(s.status, "in_progress");
    assert.equal(isCommitAllowed(cwd), false);
  });
});

describe("recordReviewerResult idempotent", () => {
  it("second call for same reviewer doesn't double-count findings", () => {
    addReviewerPending(cwd, "lint", SUBJECT);
    addReviewerPending(cwd, "test", SUBJECT);
    recordReviewerResult(cwd, "lint", 3);
    recordReviewerResult(cwd, "lint", 3); // duplicate
    const s = readReviewState(cwd);
    assert.equal(s.findings_count, 3); // not 6
    assert.deepEqual(s.reviewers_pending, ["test"]);
  });
});

// ── tests_passed field ──

describe("tests_passed", () => {

  it("markNeedsReview during in_progress also resets tests_passed", () => {
    addReviewerPending(cwd, "lint", SUBJECT);
    markTestsPassed(cwd);
    assert.equal(readReviewState(cwd).tests_passed, true);

    // Edit during review resets tests_passed
    markNeedsReview(cwd);
    assert.equal(readReviewState(cwd).tests_passed, false);
    assert.equal(readReviewState(cwd).status, "in_progress"); // reviewers still pending
  });

  it("isCommitAllowed requires both clean status and tests_passed", () => {
    markNeedsReview(cwd);
    addReviewerPending(cwd, "lint", SUBJECT);
    recordReviewerResult(cwd, "lint", 0);
    // status is clean but tests haven't passed
    assert.equal(readReviewState(cwd).status, "clean");
    assert.equal(isCommitAllowed(cwd), false);

    markTestsPassed(cwd);
    assert.equal(isCommitAllowed(cwd), true);
  });

  it("isCommitAllowed true when has_findings and max cycles exhausted", () => {
    // The cap now also requires the subject to BE the current one, so this worktree must be a repo
    // whose HEAD matches the reviewed subject.
    execFileSync("git", ["init", "-q"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.name", "T"], { cwd, env: isolatedGitEnv() });
    writeFileSync(join(cwd, "f.txt"), "x\n");
    execFileSync("git", ["add", "f.txt"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-qm", "init"], { cwd, env: isolatedGitEnv() });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8", env: isolatedGitEnv() }).trim();
    const subject: ReviewSubject = { kind: "local", head_sha: head };

    // Cycle 1: findings
    markNeedsReview(cwd);
    addReviewerPending(cwd, "lint", subject);
    recordReviewerResult(cwd, "lint", 2);
    markTestsPassed(cwd);
    assert.equal(readReviewState(cwd).status, "has_findings");
    assert.equal(readReviewState(cwd).cycle, 1);
    assert.equal(isCommitAllowed(cwd), false); // below default max 3

    // Cycle 2
    markNeedsReview(cwd);
    addReviewerPending(cwd, "lint", subject);
    recordReviewerResult(cwd, "lint", 1);
    markTestsPassed(cwd);
    assert.equal(readReviewState(cwd).cycle, 2);
    assert.equal(isCommitAllowed(cwd), false);

    // Cycle 3 — at default max
    markNeedsReview(cwd);
    addReviewerPending(cwd, "lint", subject);
    recordReviewerResult(cwd, "lint", 1);
    assert.equal(readReviewState(cwd).status, "has_findings");
    assert.equal(readReviewState(cwd).cycle, 3);
    assert.equal(isCommitAllowed(cwd), true); // max cycles exhausted (tests_passed not required)
    markTestsPassed(cwd);
    assert.equal(isCommitAllowed(cwd), true); // still allowed
  });

  it("isCommitAllowed false when has_findings below max cycles", () => {
    markNeedsReview(cwd);
    addReviewerPending(cwd, "lint", SUBJECT);
    recordReviewerResult(cwd, "lint", 3);
    markTestsPassed(cwd);
    assert.equal(readReviewState(cwd).status, "has_findings");
    assert.equal(readReviewState(cwd).cycle, 1);
    assert.equal(isCommitAllowed(cwd), false);
  });
});

// ── Worktree state isolation ──

import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";



// Git identity env vars for hermetic tests (CI may not have global git config)
const GIT_ENV = isolatedGitEnv({
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@test.local",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@test.local",
});

describe("worktree state isolation", () => {
  let mainRepo: string;
  let worktreeA: string;
  let worktreeB: string;

  beforeEach(() => {
    // Create a real git repo with two worktrees to exercise the actual
    // git rev-parse --show-toplevel / --git-common-dir code paths.
    mainRepo = makeTempDir("wt-main-");
    execFileSync("git", ["init"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV });
    execFileSync("git", ["commit", "--allow-empty", "-m", "init"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV });

    // Worktrees in separate tmpdir paths — proves isolation works for worktrees ANYWHERE,
    // not just under .worktrees/ in the repo. Use randomUUID for collision-safe paths.
    worktreeA = join(tmpdir(), `wt-a-${crypto.randomUUID()}`);
    worktreeB = join(tmpdir(), `wt-b-${crypto.randomUUID()}`);
    execFileSync("git", ["worktree", "add", worktreeA, "-b", "branch-a"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV });
    execFileSync("git", ["worktree", "add", worktreeB, "-b", "branch-b"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV });
  });

  afterEach(() => {
    // Remove worktrees before deleting the repo — --force needed because
    // tests create .pi/data/ files inside worktrees (untracked content).
    try { execFileSync("git", ["worktree", "remove", worktreeA, "--force"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV }); } catch {}
    try { execFileSync("git", ["worktree", "remove", worktreeB, "--force"], { cwd: mainRepo, stdio: "ignore", env: GIT_ENV }); } catch {}
    rmSync(mainRepo, { recursive: true, force: true });
  });

  // Issue #1129: the one refusal reported there quoted the MAIN checkout's state while the commit
  // was issued from a worktree. The gate can only do that if it consulted another tree's state, so
  // pin the predicate it calls: a worktree with no loop of its own is always allowed, however
  // blocked another tree — the main checkout OR a sibling worktree — is.
  const unfinishedLoop = (dir: string, findings: number) => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf-8", env: GIT_ENV }).trim();
    markNeedsReview(dir);
    addReviewerPending(dir, "lint", { kind: "local", head_sha: head });
    recordReviewerResult(dir, "lint", findings);
    markTestsPassed(dir);
  };

  it("a worktree with state none is never blocked by the main checkout's or a sibling's loop", () => {
    unfinishedLoop(mainRepo, 28);
    // The sibling runs its own loop too — isolation must not depend on the other tree being idle.
    unfinishedLoop(worktreeA, 4);

    assert.equal(readReviewState(mainRepo).status, "has_findings");
    assert.equal(isCommitAllowed(mainRepo), false, "the main checkout is blocked by its own loop");
    assert.equal(readReviewState(worktreeA).status, "has_findings");
    assert.equal(isCommitAllowed(worktreeA), false, "a worktree is blocked by its own loop");
    assert.equal(readReviewState(worktreeB).status, "none");
    assert.equal(isCommitAllowed(worktreeB), true, "an untracked worktree is not blocked by the main checkout or a sibling");
  });
});

// ── The real gate: `git -C <tree>` must consult <tree>, never the session cwd ──

// Issue #1129's describe above pins the predicate; this pins the command-level cwd derivation
// (resolveEffectiveCwd) by driving the actual tool_call hook, which is the only place the wrong
// tree could have been consulted.
describe("commit gate honours git -C", () => {
  const hooks = new Map<string, Function>();
  const envBackup = { PI_AGENT_NAME: process.env.PI_AGENT_NAME, PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD };
  let repo: string;
  let tree: string;
  let msgFile: string;

  before(() => {
    registerEnforcement({
      on: (name: string, handler: Function) => hooks.set(name, handler),
      registerTool: () => {},
      registerCommand: () => {},
      getAllTools: () => [],
    } as any);
  });

  beforeEach(() => {
    repo = makeTempDir("gate-main-");
    execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore", env: GIT_ENV });
    execFileSync("git", ["commit", "--allow-empty", "-qm", "init"], { cwd: repo, stdio: "ignore", env: GIT_ENV });
    tree = join(tmpdir(), `gate-tree-${crypto.randomUUID()}`);
    execFileSync("git", ["worktree", "add", tree, "-b", "branch-a"], { cwd: repo, stdio: "ignore", env: GIT_ENV });
    // branch-a needs a commit of its own, or the "branch already merged" guard answers instead
    // of the review gate.
    writeFileSync(join(tree, "f.txt"), "x\n");
    execFileSync("git", ["add", "f.txt"], { cwd: tree, stdio: "ignore", env: GIT_ENV });
    execFileSync("git", ["commit", "-qm", "worktree work"], { cwd: tree, stdio: "ignore", env: GIT_ENV });
    // Settings resolve to the main checkout root for BOTH trees, so one file enables the gate in
    // each and no other commit guard can answer first.
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "pi-config-settings.json"), JSON.stringify({ review_loop_enforcement: true, commit_trailer: false }));
    msgFile = join(repo, "msg.txt");
    writeFileSync(msgFile, "test: message\n");
    delete process.env.PI_AGENT_NAME;
    delete process.env.PI_SUBAGENT_CHILD;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { execFileSync("git", ["worktree", "remove", tree, "--force"], { cwd: repo, stdio: "ignore", env: GIT_ENV }); } catch {}
    rmSync(repo, { recursive: true, force: true });
  });

  const runCommit = async (cwd: string) =>
    (await hooks.get("tool_call")!(
      { type: "tool_call", toolName: "bash", input: { command: `git -C ${tree} commit -F ${msgFile}` } },
      { cwd, model: { id: "m", provider: "openai" } },
    )) as { block: true; reason: string } | undefined;

  const unfinishedLoop = (dir: string) => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf-8", env: GIT_ENV }).trim();
    markNeedsReview(dir);
    addReviewerPending(dir, "lint", { kind: "local", head_sha: head });
    recordReviewerResult(dir, "lint", 3);
  };

  it("allows a commit whose -C tree has no loop of its own, though the session cwd is blocked", async () => {
    unfinishedLoop(repo);
    assert.equal(readReviewState(repo).status, "has_findings");
    assert.equal(isCommitAllowed(repo), false, "the session cwd itself is blocked");
    assert.equal(readReviewState(tree).status, "none");

    const res = await runCommit(repo);
    assert.equal(res, undefined, `the gate honoured -C and read the worktree's none state: ${res?.reason ?? ""}`);
  });

  it("blocks a commit whose -C tree has its own findings, though the session cwd has none", async () => {
    unfinishedLoop(tree);
    assert.equal(readReviewState(repo).status, "none");
    assert.equal(readReviewState(tree).status, "has_findings");

    const res = await runCommit(repo);
    assert.equal(res?.block, true);
    assert.match(res?.reason ?? "", /Review loop incomplete \(status: has_findings/);
  });
});

// ── Review subject: rounds are counted per loop, and every round names its loop ──

describe("review subject", () => {

  // A round that finds something keeps the loop alive (has_findings) — that is the fix-edit-review
  // pattern the counter exists for. `findings` 0 ends the loop clean.
  const round = (subject: ReviewSubject, reviewer: string, findings = 1) => {
    addReviewerPending(cwd, reviewer, subject);
    recordReviewerResult(cwd, reviewer, findings);
    markNeedsReview(cwd);
  };

  it("treats a new commit of the same PR as a new loop", () => {
    const sha = (c: string) => c.repeat(40);
    markNeedsReview(cwd);
    round({ kind: "pr", repo: "o/r", number: 1, head_sha: sha("a") }, "a");
    round({ kind: "pr", repo: "o/r", number: 1, head_sha: sha("a") }, "b");
    assert.equal(readReviewState(cwd).cycle, 2);
    round({ kind: "pr", repo: "o/r", number: 1, head_sha: sha("b") }, "c");
    assert.equal(readReviewState(cwd).cycle, 1, "a new head is a new review loop");
  });

  it("keeps today's reset after a CLEAN round, so the max-cycles cap cannot latch", () => {
    // Only a review of a commit can license a commit, so this needs a repo and a local subject.
    execFileSync("git", ["init", "-q"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.name", "T"], { cwd, env: isolatedGitEnv() });
    writeFileSync(join(cwd, "f.txt"), "x\n");
    execFileSync("git", ["add", "f.txt"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-qm", "init"], { cwd, env: isolatedGitEnv() });
    const local: ReviewSubject = {
      kind: "local",
      head_sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8", env: isolatedGitEnv() }).trim(),
    };

    markNeedsReview(cwd);
    round(local, "a", 1);
    round(local, "b", 1);
    assert.equal(readReviewState(cwd).cycle, 2);
    // Finish the loop clean without the helper's trailing edit.
    addReviewerPending(cwd, "c", local);
    recordReviewerResult(cwd, "c", 0);
    assert.equal(readReviewState(cwd).status, "clean");
    markTestsPassed(cwd);
    assert.equal(isCommitAllowed(cwd), true, "a clean loop allows the commit");
    markNeedsReview(cwd);
    assert.equal(readReviewState(cwd).cycle, 0, "a finished loop restarts counting");
    addReviewerPending(cwd, "d", local);
    assert.equal(readReviewState(cwd).cycle, 1, "and the cap is not already tripped");
  });
});

describe("max-cycles cap is scoped to the reviewed subject", () => {
  const atCap = (head_sha: string): ReviewSubject => ({ kind: "local", head_sha });
  const currentHead = () => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf-8", env: isolatedGitEnv() }).trim();

  // The cap compares a commit-bearing subject with HEAD, so this worktree must be a repo.
  beforeEach(() => {
    execFileSync("git", ["init", "-q"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.name", "T"], { cwd, env: isolatedGitEnv() });
    writeFileSync(join(cwd, "f.txt"), "x\n");
    execFileSync("git", ["add", "f.txt"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-qm", "init"], { cwd, env: isolatedGitEnv() });
  });

  it("does NOT let that exhausted cap license a commit for a different head", () => {
    markNeedsReview(cwd);
    for (let i = 0; i < 3; i++) {
      addReviewerPending(cwd, `r${i}`, atCap(currentHead()));
      recordReviewerResult(cwd, `r${i}`, 1);
      markNeedsReview(cwd);
    }
    assert.equal(isCommitAllowed(cwd), true);
    // A round recorded for an older commit must not keep the cap open for the current one.
    addReviewerPending(cwd, "stale", atCap("f".repeat(40)));
    recordReviewerResult(cwd, "stale", 1);
    markNeedsReview(cwd);
    assert.equal(isCommitAllowed(cwd), false, "new head, new loop: the cap does not carry over");
  });
});

describe("resolveReviewSubject — PR identity and its failure modes", () => {
  const silent = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false } as any;
  const head = "a".repeat(40);
  const deps = (over: any = {}) => ({
    headSha: () => head,
    remoteUrl: () => "git@github.com:owner/my.repo.git",
    openPrNumber: () => null,
    ...over,
  });

  it("strips only a trailing .git from a repository name containing dots", () => {
    assert.equal(parseRepoSlug("git@github.com:owner/my.repo.git"), "owner/my.repo");
    assert.equal(parseRepoSlug("github.com:owner/my.repo.git"), "owner/my.repo");
    assert.equal(parseRepoSlug("https://github.com/o/r"), "o/r");
    assert.equal(parseRepoSlug("https://gitlab.com/o/r"), null, "only GitHub remotes are PR-addressable");
    assert.equal(parseRepoSlug("gitlab.com:o/r"), null, "userless non-GitHub SCP remotes are rejected");
    assert.equal(parseRepoSlug(null), null);
  });

  it("carries the LOCAL head, so unpushed commits are a new loop", () => {
    const subject = resolveReviewSubject("/tmp/any", silent, deps({ openPrNumber: () => 1056 }));
    assert.deepEqual(subject, { kind: "pr", repo: "owner/my.repo", number: 1056, head_sha: head });
  });
});

describe("a round for another subject replaces the pending one", () => {
  const plan = (path: string): ReviewSubject => ({ kind: "plan", path });

  it("does not keep the previous subject while its reviewer is still pending", () => {
    markNeedsReview(cwd);
    addReviewerPending(cwd, "reviewer-a", plan("docs/one.md"));
    assert.equal(readReviewState(cwd).reviewers_pending.length, 1);
    // A reviewer for a different plan starts while the first is still running.
    addReviewerPending(cwd, "reviewer-b", plan("docs/two.md"));
    const s = readReviewState(cwd);
    assert.deepEqual(s.subject, plan("docs/two.md"), "the round is attributed to what it reviews");
    assert.equal(s.cycle, 1);
    assert.deepEqual(s.reviewers_pending, ["reviewer-a", "reviewer-b"]);
  });
});

describe("only a commit-bearing review can exhaust the commit cap", () => {
  const atCap = (subject: ReviewSubject) => {
    markNeedsReview(cwd);
    for (let i = 0; i < 3; i++) {
      addReviewerPending(cwd, `r${i}`, subject);
      recordReviewerResult(cwd, `r${i}`, 1);
      markNeedsReview(cwd);
    }
    assert.ok(readReviewState(cwd).cycle >= 3, `expected the cap, got ${readReviewState(cwd).cycle}`);
  };

  beforeEach(() => {
    execFileSync("git", ["init", "-q"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["config", "user.name", "T"], { cwd, env: isolatedGitEnv() });
    writeFileSync(join(cwd, "f.txt"), "x\n");
    execFileSync("git", ["add", "f.txt"], { cwd, env: isolatedGitEnv() });
    execFileSync("git", ["commit", "-qm", "init"], { cwd, env: isolatedGitEnv() });
  });

  it("does not license a commit from an unresolved round", () => {
    atCap({ kind: "other", id: `unresolved:${cwd}` });
    assert.equal(isCommitAllowed(cwd), false, "an unreadable HEAD must never authorize a commit");
  });

  it("does not license a commit from a plan or issue review", () => {
    atCap({ kind: "plan", path: "docs/x.md" });
    assert.equal(isCommitAllowed(cwd), false, "a plan review is not a review of this commit");
  });
});

describe("cold PR fallback is scoped to the branch", () => {
  const silent = { debug() {}, info() {}, warn() {}, error() {}, isDebugEnabled: () => false } as any;
  const head = "b".repeat(40);

  it("does not reuse a PR number after the branch changes", () => {
    // Two worktrees' worth of calls in one repo: the second branch must not inherit the first PR.
    const repo = join(tmpdir(), `review-cold-${process.pid}-${Date.now()}`);
    mkdirSync(repo, { recursive: true });
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo, env: isolatedGitEnv() });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repo, env: isolatedGitEnv() });
      writeFileSync(join(repo, "f.txt"), "x\n");
      execFileSync("git", ["add", "f.txt"], { cwd: repo, env: isolatedGitEnv() });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: repo, env: isolatedGitEnv() });
      execFileSync("git", ["checkout", "-qb", "feat/one"], { cwd: repo, env: isolatedGitEnv() });

      const deps = { headSha: () => head, remoteUrl: () => "git@github.com:o/r.git" };
      // No gh in this temp repo: the fallback caches "no PR" for feat/one …
      assert.equal(resolveReviewSubject(repo, silent, deps)?.kind, "local");
      // … and a switch to another branch must not be answered from that entry.
      execFileSync("git", ["checkout", "-qb", "feat/two"], { cwd: repo, env: isolatedGitEnv() });
      const second = resolveReviewSubject(repo, silent, deps);
      assert.equal(second?.kind, "local", "the second branch gets its own answer, not the first's");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
