/**
 * In-process unit tests and React hook integration tests for DiffSessionController (#1359).
 * Run with: npx tsx --test tests/node/pidiff/diff-session-controller.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  buildRequestDiffsMessage,
  createDiffSessionController,
  getRefreshButtonState,
  parseDeepLinkParams,
  useDiffSessionController,
  type DiffSessionController,
  type StorageLike,
} from "../../../extensions/pidiff/pidiff-ui/src/lib/diff-session-controller.ts";
import type { PiSession, Worktree } from "../../../extensions/pidiff/pidiff-ui/src/types.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";

(globalThis as { __PIDIFF_DEBUG?: boolean }).__PIDIFF_DEBUG = true;

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

function makeSession(overrides: Partial<PiSession> = {}): PiSession {
  return {
    sessionId: "sess-1",
    cwd: "/repo/main",
    branch: "main",
    repo: "pi-config",
    worktrees: [
      { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
      { path: "/repo/wt-a", branch: "feat/a", head: "bbb2222", isMain: false },
    ],
    ...overrides,
  };
}

const WORKTREE_A: Worktree = { path: "/repo/wt-a", branch: "feat/a", head: "bbb2222", isMain: false };
const WORKTREE_B: Worktree = { path: "/repo/wt-b", branch: "feat/b", head: "ccc3333", isMain: false };

describe("buildRequestDiffsMessage", () => {
  it("omits commit refs in branch mode", () => {
    assert.deepEqual(buildRequestDiffsMessage("branch", "abc", "def"), {
      type: "request-diffs",
      mode: "branch",
    });
  });

  it("includes commit refs in commits mode when both are set", () => {
    assert.deepEqual(buildRequestDiffsMessage("commits", "aaa111", "bbb222"), {
      type: "request-diffs",
      mode: "commits",
      fromRef: "aaa111",
      toRef: "bbb222",
    });
  });

  it("omits refs in commits mode when either side is empty", () => {
    assert.deepEqual(buildRequestDiffsMessage("commits", "aaa111", ""), {
      type: "request-diffs",
      mode: "commits",
    });
  });
});

describe("getRefreshButtonState", () => {
  it("enables control when idle while connected", () => {
    assert.deepEqual(getRefreshButtonState(false, true), {
      disabled: false,
      spinning: false,
      unmountBody: false,
    });
  });

  it("disables control while refreshing", () => {
    assert.equal(getRefreshButtonState(true, true).disabled, true);
  });

  it("spins control while refreshing", () => {
    assert.equal(getRefreshButtonState(true, true).spinning, true);
  });

  it("keeps diff body mounted while refreshing", () => {
    assert.equal(getRefreshButtonState(true, true).unmountBody, false);
  });

  it("disables control while disconnected", () => {
    assert.equal(getRefreshButtonState(false, false).disabled, true);
  });

  it("does not spin while disconnected", () => {
    assert.equal(getRefreshButtonState(true, false).spinning, false);
  });
});

describe("createDiffSessionController — WebSocket message dispatch", () => {
  it("auto-selects matching saved session from sessions-list", () => {
    const s1 = makeSession({ sessionId: "s1", branch: "main" });
    const s2 = makeSession({ sessionId: "s2", branch: "dev" });
    const sent: object[] = [];
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(s2) });
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; }, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "s2");
    assert.equal(ctrl.getState().loading, true);
    assert.deepEqual(sent, [{ type: "watch", sessionId: "s2" }]);
    ctrl.dispose();
  });

  it("falls back to first session when saved session is absent from sessions-list", () => {
    const staleSaved = makeSession({ sessionId: "dead-session" });
    const live = makeSession({ sessionId: "live-1" });
    const sent: object[] = [];
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(staleSaved) });
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; }, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [live] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "live-1");
    assert.deepEqual(sent, [{ type: "watch", sessionId: "live-1" }]);
    ctrl.dispose();
  });

  it("clears stale unbound saved session when sessions-list is empty", () => {
    const staleSaved = makeSession({ sessionId: "dead-session" });
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(staleSaved) });
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [] });

    assert.equal(ctrl.getState().activeSession, null);
    assert.equal(storage.getItem("pidiff-session"), null);
    ctrl.dispose();
  });

  it("auto-selects first session received via session_added", () => {
    const s1 = makeSession({ sessionId: "added-1" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.handleMessage({ type: "session_added", session: s1 });

    assert.equal(ctrl.getState().sessions.length, 1);
    assert.equal(ctrl.getState().activeSession?.sessionId, "added-1");
    assert.deepEqual(sent, [{ type: "watch", sessionId: "added-1" }]);
    ctrl.dispose();
  });

  it("ignores duplicate session_added entries", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "session_added", session: s1 });
    ctrl.handleMessage({ type: "session_added", session: s1 });

    assert.equal(ctrl.getState().sessions.length, 1);
    ctrl.dispose();
  });

  it("resets active session state on session_removed", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.switchWorktree(WORKTREE_A);
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });
    ctrl.refresh();
    ctrl.handleMessage({ type: "session_removed", sessionId: "s1" });

    const st = ctrl.getState();
    assert.equal(st.activeSession, null);
    assert.equal(st.activeWorktree, null);
    assert.equal(st.stale, false);
    assert.equal(st.refreshing, false);
    assert.equal(st.loading, false);
    assert.equal(st.staleWorktrees.size, 0);
    assert.equal(storage.getItem("pidiff-session"), null);
    ctrl.dispose();
  });

  it("merges session_updated fields into active session", () => {
    const s1 = makeSession({ sessionId: "s1", branch: "old-branch" });
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.handleMessage({ type: "session_updated", session: { sessionId: "s1", branch: "new-branch" } });

    assert.equal(ctrl.getState().activeSession?.branch, "new-branch");
    assert.equal(JSON.parse(storage.getItem("pidiff-session") || "{}").branch, "new-branch");
    ctrl.dispose();
  });

  it("deduplicates diff_update files with unstaged over staged over committed priority", () => {
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "feat",
      committed: [
        { name: "shared.ts", status: "modified", oldContents: "c0", newContents: "c1" },
        { name: "only-committed.ts", status: "added", oldContents: "", newContents: "x" },
      ],
      staged: [
        { name: "shared.ts", status: "modified", oldContents: "s0", newContents: "s1" },
        { name: "staged-only.ts", status: "modified", oldContents: "a", newContents: "b" },
      ],
      unstaged: [
        { name: "shared.ts", status: "modified", oldContents: "u0", newContents: "u1" },
      ],
    });

    const files = ctrl.getState().diffData.files;
    assert.deepEqual(
      files.map((f) => [f.name, f.area]),
      [
        ["shared.ts", "unstaged"],
        ["staged-only.ts", "staged"],
        ["only-committed.ts", "committed"],
      ],
    );
    ctrl.dispose();
  });

  it("clears loading flag on matching diff_update", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.switchSession(makeSession());
    assert.equal(ctrl.getState().loading, true);

    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "main", committed: [], staged: [], unstaged: [] });

    assert.equal(ctrl.getState().loading, false);
    ctrl.dispose();
  });

  it("clears refreshing flag on matching diff_update", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.setConnected(true);
    ctrl.refresh();
    assert.equal(ctrl.getState().refreshing, true);

    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "main", committed: [], staged: [], unstaged: [] });

    assert.equal(ctrl.getState().refreshing, false);
    ctrl.dispose();
  });

  it("preserves stale flag on diff_update", () => {
    const ctrl = createDiffSessionController({ send: () => true, initialStale: true });

    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "main", committed: [], staged: [], unstaged: [] });

    assert.equal(ctrl.getState().stale, true);
    ctrl.dispose();
  });

  it("ignores diff_update targeting an inactive mode", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.switchMode("commits");

    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      committed: [{ name: "a.ts", status: "modified", oldContents: "1", newContents: "2" }],
    });

    assert.equal(ctrl.getState().diffData.files.length, 0);
    ctrl.dispose();
  });

  it("stores commits list on commits-list message", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    const commits = [{ hash: "aaa1111", short: "aaa1111", subject: "init", date: "today" }];

    ctrl.handleMessage({ type: "commits-list", commits });

    assert.deepEqual(ctrl.getState().commits, commits);
    ctrl.dispose();
  });

  it("marks active tab stale when status_changed includes active worktree path", () => {
    const s1 = makeSession();
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.switchWorktree(WORKTREE_A);

    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });

    assert.equal(ctrl.getState().stale, true);
    assert.equal(ctrl.getState().staleWorktrees.has(WORKTREE_A.path), true);
    ctrl.dispose();
  });

  it("tracks background worktree staleness without setting active stale banner", () => {
    const s1 = makeSession();
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });

    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });

    assert.equal(ctrl.getState().stale, false);
    assert.equal(ctrl.getState().staleWorktrees.has(WORKTREE_A.path), true);
    ctrl.dispose();
  });

  it("marks active tab stale on unscoped status_changed", () => {
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "status_changed" });

    assert.equal(ctrl.getState().stale, true);
    ctrl.dispose();
  });
});

describe("createDiffSessionController — reconnect watch restoration", () => {
  it("sends nothing while disconnected", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.setConnected(false);

    assert.deepEqual(sent, []);
    ctrl.dispose();
  });

  it("restores session watch before worktree watch on disconnected-to-connected edge", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess" })] });
    ctrl.switchWorktree(WORKTREE_A);
    sent.length = 0;

    ctrl.setConnected(false);
    ctrl.setConnected(true);

    assert.deepEqual(sent, [
      { type: "watch", sessionId: "sess" },
      { type: "watch-worktree", worktreePath: WORKTREE_A.path },
    ]);
    ctrl.dispose();
  });

  it("restores session watch alone when no worktree is active", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess" })] });
    sent.length = 0;

    ctrl.setConnected(false);
    ctrl.setConnected(true);

    assert.deepEqual(sent, [{ type: "watch", sessionId: "sess" }]);
    ctrl.dispose();
  });

  it("does not resend watches on repeated connected notifications", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess" })] });
    sent.length = 0;

    ctrl.setConnected(true);

    assert.deepEqual(sent, []);
    ctrl.dispose();
  });

  it("does not resend reconnect watches on worktree selection while connected", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess" })] });
    sent.length = 0;

    ctrl.switchWorktree(WORKTREE_B);

    assert.deepEqual(sent, [{ type: "watch-worktree", worktreePath: WORKTREE_B.path }]);
    ctrl.dispose();
  });

  it("clears in-flight refreshing state on disconnect", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.setConnected(true);
    ctrl.refresh();
    assert.equal(ctrl.getState().refreshing, true);

    ctrl.setConnected(false);

    assert.equal(ctrl.getState().refreshing, false);
    assert.equal(ctrl.getState().refreshButton.spinning, false);
    assert.equal(ctrl.getState().refreshButton.disabled, true);
    ctrl.dispose();
  });
});

describe("createDiffSessionController — canonical request-diffs and switching", () => {
  it("routes branch mode switch through canonical request-diffs payload", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setConnected(true);
    ctrl.switchMode("commits");
    sent.length = 0;

    ctrl.switchMode("branch");

    assert.deepEqual(sent, [{ type: "request-diffs", mode: "branch" }]);
    assert.equal(ctrl.getState().loading, true);
    ctrl.dispose();
  });

  it("requests commits once when switching to commits mode", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.switchMode("commits");
    ctrl.switchMode("branch");
    sent.length = 0;
    ctrl.switchMode("commits");

    assert.deepEqual(sent, []);
    assert.equal(ctrl.getState().diffData.files.length, 0);
    ctrl.dispose();
  });

  it("compares selected commits via canonical request-diffs payload", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setCommitFrom("aaa111");
    ctrl.setCommitTo("bbb222");

    const ok = ctrl.compareCommits();

    assert.equal(ok, true);
    assert.equal(ctrl.getState().loading, true);
    assert.deepEqual(sent, [
      { type: "request-diffs", mode: "commits", fromRef: "aaa111", toRef: "bbb222" },
    ]);
    ctrl.dispose();
  });

  it("skips compareCommits when either commit ref is missing", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setCommitFrom("aaa111");

    const ok = ctrl.compareCommits();

    assert.equal(ok, false);
    assert.deepEqual(sent, []);
    ctrl.dispose();
  });

  it("resets refresh state on session switch", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    const s1 = makeSession({ sessionId: "s1", branch: "main" });
    const s2 = makeSession({ sessionId: "s2", branch: "release" });

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [s1.cwd] });
    ctrl.refresh();
    assert.equal(ctrl.getState().refreshing, true);
    sent.length = 0;

    ctrl.switchSession(s2);

    const st = ctrl.getState();
    assert.equal(st.activeSession?.sessionId, "s2");
    assert.equal(st.activeWorktree, null);
    assert.equal(st.refreshing, false);
    assert.equal(st.stale, false);
    assert.equal(st.mode, "branch");
    assert.equal(st.loading, true);
    assert.deepEqual(sent, [{ type: "watch", sessionId: "s2" }]);
    ctrl.dispose();
  });

  it("resets refreshing state on switchWorktree", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    const s1 = makeSession();

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.refresh();
    assert.equal(ctrl.getState().refreshing, true);
    sent.length = 0;

    ctrl.switchWorktree(WORKTREE_A);

    const st = ctrl.getState();
    assert.equal(st.activeWorktree?.path, WORKTREE_A.path);
    assert.equal(st.refreshing, false);
    assert.equal(st.loading, true);
    assert.deepEqual(sent, [{ type: "watch-worktree", worktreePath: WORKTREE_A.path }]);
    ctrl.dispose();
  });

  it("adopts target worktree staleness on switchWorktree", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    const s1 = makeSession();

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });

    ctrl.switchWorktree(WORKTREE_A);

    assert.equal(ctrl.getState().stale, true);
    ctrl.dispose();
  });
});

describe("createDiffSessionController — refresh UI transitions and safety timers", () => {
  it("skips refresh when disconnected", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    assert.equal(ctrl.refresh(), false);
    assert.deepEqual(sent, []);
    ctrl.dispose();
  });

  it("skips refresh when a refresh is already in flight", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setConnected(true);

    assert.equal(ctrl.refresh(), true);
    assert.equal(ctrl.refresh(), false);
    assert.equal(sent.length, 1);
    ctrl.dispose();
  });

  it("sends branch request-diffs on refresh", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setConnected(true);

    const ok = ctrl.refresh();

    assert.equal(ok, true);
    assert.deepEqual(sent, [{ type: "request-diffs", mode: "branch" }]);
    assert.equal(ctrl.getState().refreshing, true);
    ctrl.dispose();
  });

  it("clears active worktree staleness while keeping background worktrees stale on refresh", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    const s1 = makeSession();
    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [s1.cwd, WORKTREE_A.path] });

    ctrl.refresh();

    assert.equal(ctrl.getState().stale, false);
    assert.equal(ctrl.getState().staleWorktrees.has(s1.cwd), false);
    assert.equal(ctrl.getState().staleWorktrees.has(WORKTREE_A.path), true);
    ctrl.dispose();
  });

  it("preserves displayed commit refs over leftover picker refs on commits refresh", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setConnected(true);
    ctrl.switchMode("commits");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "commits",
      branch: "main",
      fromRef: "disp-a",
      toRef: "disp-b",
      committed: [],
    });
    ctrl.setCommitFrom("picker-a");
    ctrl.setCommitTo("picker-b");
    sent.length = 0;

    ctrl.refresh();

    assert.deepEqual(sent, [
      { type: "request-diffs", mode: "commits", fromRef: "disp-a", toRef: "disp-b" },
    ]);
    ctrl.dispose();
  });

  it("keeps stale state when socket drops refresh payload", () => {
    const ctrl = createDiffSessionController({ send: () => false, initialStale: true });
    ctrl.setConnected(true);

    const ok = ctrl.refresh();

    assert.equal(ok, false);
    assert.equal(ctrl.getState().stale, true);
    assert.equal(ctrl.getState().refreshing, false);
    ctrl.dispose();
  });

  it("clears loading state when safety timeout expires", async () => {
    const ctrl = createDiffSessionController({ send: () => true, timeoutMs: 20 });
    ctrl.switchSession(makeSession());
    assert.equal(ctrl.getState().loading, true);

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(ctrl.getState().loading, false);
    ctrl.dispose();
  });

  it("clears refreshing state when safety timeout expires", async () => {
    const ctrl = createDiffSessionController({ send: () => true, timeoutMs: 20 });
    ctrl.setConnected(true);
    ctrl.refresh();
    assert.equal(ctrl.getState().refreshing, true);

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(ctrl.getState().refreshing, false);
    ctrl.dispose();
  });

  it("cancels pending timers on dispose", async () => {
    const ctrl = createDiffSessionController({ send: () => true, timeoutMs: 20 });
    let calls = 0;
    ctrl.subscribe(() => { calls += 1; });
    ctrl.setConnected(true);
    ctrl.refresh();
    calls = 0;

    ctrl.dispose();
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(calls, 0);
  });
});

describe("createDiffSessionController — review comments and persistence", () => {
  it("hydrates persisted comments from storage", () => {
    const saved = [{ file: "a.ts", line: 4, side: "new" as const, body: "check" }];
    const storage = createMemoryStorage({ "pidiff-comments": JSON.stringify(saved) });
    const ctrl = createDiffSessionController({ send: () => true, storage });

    assert.deepEqual(ctrl.getState().comments, saved);
    ctrl.dispose();
  });

  it("submits trimmed comment with active worktree metadata", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.switchWorktree(WORKTREE_A);
    ctrl.addCommentForm("src/a.ts", "deletions", 12);

    ctrl.submitComment("src/a.ts", "deletions", 12, "  fix null check  ");

    const st = ctrl.getState();
    assert.equal(st.openForms.length, 0);
    assert.deepEqual(st.comments, [{
      file: "src/a.ts",
      line: 12,
      side: "old",
      body: "fix null check",
      branch: WORKTREE_A.branch,
      worktreePath: WORKTREE_A.path,
    }]);
    ctrl.dispose();
  });

  it("persists submitted comments to storage", () => {
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.submitComment("src/a.ts", "additions", 5, "save me");

    const persisted = JSON.parse(storage.getItem("pidiff-comments") || "[]");
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].body, "save me");
    ctrl.dispose();
  });

  it("reopens comment location as an open form on editComment", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.submitComment("src/a.ts", "additions", 7, "typo");

    ctrl.editComment(0);

    assert.equal(ctrl.getState().comments.length, 0);
    assert.deepEqual(ctrl.getState().openForms, [{ file: "src/a.ts", side: "additions", lineNumber: 7 }]);
    ctrl.dispose();
  });

  it("marks comment resolved without removing it", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.submitComment("src/a.ts", "additions", 7, "typo");

    ctrl.resolveComment(0);

    assert.equal(ctrl.getState().comments[0].resolved, true);
    ctrl.dispose();
  });

  it("appends reply to existing comment", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.submitComment("src/a.ts", "additions", 7, "typo");

    ctrl.replyToComment(0, "fixed");

    assert.equal(ctrl.getState().comments[0].replies?.[0].body, "fixed");
    ctrl.dispose();
  });

  it("sends publish-review payload when socket is open", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.submitComment("src/a.ts", "additions", 3, "note");

    const ok = ctrl.publishReview();

    assert.equal(ok, true);
    assert.equal((sent[0] as { type: string }).type, "publish-review");
    ctrl.dispose();
  });

  it("clears comments from state and storage after publishReview succeeds", () => {
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });
    ctrl.submitComment("src/a.ts", "additions", 3, "note");

    ctrl.publishReview();

    assert.equal(ctrl.getState().comments.length, 0);
    assert.equal(storage.getItem("pidiff-comments"), null);
    ctrl.dispose();
  });

  it("retains comments when publish-review send is dropped", () => {
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => false, storage });
    ctrl.submitComment("src/a.ts", "additions", 3, "keep me");

    const ok = ctrl.publishReview();

    assert.equal(ok, false);
    assert.equal(ctrl.getState().comments.length, 1);
    assert.ok(storage.getItem("pidiff-comments"));
    ctrl.dispose();
  });
});

describe("useDiffSessionController — React reconnect integration", () => {
  it("restores session watch before worktree watch across a WebSocket reconnect", async () => {
    const prevWindow = globalThis.window;
    const prevWs = globalThis.WebSocket;
    const prevStorage = globalThis.localStorage;

    type FakeSocket = {
      readyState: number;
      sent: object[];
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: string }) => void;
      send: (payload: string) => void;
      close: () => void;
    };
    const sockets: FakeSocket[] = [];

    globalThis.window = { location: { protocol: "http:", host: "localhost" } } as Window & typeof globalThis;
    globalThis.localStorage = createMemoryStorage() as unknown as Storage;
    globalThis.WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      sent: object[] = [];
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: string }) => void;
      constructor() {
        sockets.push(this);
      }
      send(payload: string) {
        this.sent.push(JSON.parse(payload));
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    } as unknown as typeof WebSocket;

    const container = installReactDomShim();
    let exposed: DiffSessionController | null = null;

    function Probe() {
      const { controller } = useDiffSessionController({ reconnectMs: 5 });
      exposed = controller;
      return null;
    }

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      assert.equal(sockets.length, 1);

      // Initial open + session/worktree binding
      await act(async () => {
        sockets[0].readyState = 1;
        sockets[0].onopen?.();
        sockets[0].onmessage?.({
          data: JSON.stringify({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess-live" })] }),
        });
      });
      await act(async () => {
        exposed!.switchWorktree(WORKTREE_A);
      });

      // Unexpected disconnect -> auto reconnect -> second socket opens
      await act(async () => {
        sockets[0].readyState = 3;
        sockets[0].onclose?.();
        await new Promise((r) => setTimeout(r, 25));
      });
      assert.equal(sockets.length, 2);

      await act(async () => {
        sockets[1].readyState = 1;
        sockets[1].onopen?.();
      });

      assert.deepEqual(sockets[1].sent, [
        { type: "watch", sessionId: "sess-live" },
        { type: "watch-worktree", worktreePath: WORKTREE_A.path },
      ]);
    } finally {
      await act(async () => { root.unmount(); });
      globalThis.window = prevWindow;
      globalThis.WebSocket = prevWs;
      globalThis.localStorage = prevStorage;
    }
  });

  it("renders without crashing when reading global localStorage throws SecurityError", async () => {
    const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });

    const container = installReactDomShim();
    const ref: { current: DiffSessionController | null } = { current: null };

    function Probe() {
      const { controller } = useDiffSessionController({ testWs: null });
      ref.current = controller;
      return null;
    }

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(Probe));
      });
      assert.ok(ref.current, "controller should initialize when localStorage getter throws");
      assert.equal(ref.current.getState().activeSession, null);
      assert.deepEqual(ref.current.getState().comments, []);
    } finally {
      await act(async () => { root.unmount(); });
      if (prevStorageDesc) Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});

describe("createDiffSessionController — URL deep-link selection (#1501)", () => {
  it("returns null from parseDeepLinkParams when query is empty", () => {
    assert.equal(parseDeepLinkParams(""), null);
    assert.equal(parseDeepLinkParams("?"), null);
    assert.equal(parseDeepLinkParams("?other=1"), null);
  });

  it("parses session, worktree, branch query parameters", () => {
    assert.deepEqual(
      parseDeepLinkParams("?session=42%3A%2Frepo%2Fwt-a&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa"),
      { session: "42:/repo/wt-a", worktree: "/repo/wt-a", branch: "feat/a" },
    );
  });

  it("selects exact sessionId from URL before localStorage", () => {
    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const sent: object[] = [];
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(sMain) });
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      storage,
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain, sPeer] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "peer-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");
    assert.equal(ctrl.getState().mode, "branch");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "peer-1" },
      { type: "watch-worktree", worktreePath: "/repo/wt-a" },
    ]);
    ctrl.dispose();
  });

  it("selects session owning matching linked worktree when sessionId is absent", () => {
    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: "?session=missing-peer&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");
    assert.equal(ctrl.getState().activeWorktree?.branch, "feat/a");
    assert.equal(ctrl.getState().mode, "branch");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "main-1" },
      { type: "watch-worktree", worktreePath: "/repo/wt-a" },
    ]);
    ctrl.dispose();
  });

  it("selects session matching branch parameter when sessionId is absent", () => {
    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: "?branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");
    assert.equal(ctrl.getState().activeWorktree?.branch, "feat/a");
    assert.equal(ctrl.getState().mode, "branch");
    ctrl.dispose();
  });

  it("ignores stale diff_update from inactive path after deep-link bind", () => {
    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain, sPeer] });
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [{ name: "wrong.ts", oldContents: "", newContents: "x", status: "added" }],
      staged: [],
      unstaged: [],
    });

    assert.equal(ctrl.getState().loading, true);
    assert.deepEqual(ctrl.getState().diffData.files, []);

    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "feat/a",
      cwd: "/repo/wt-a",
      committed: [{ name: "peer.ts", oldContents: "", newContents: "y", status: "added" }],
      staged: [],
      unstaged: [],
    });

    assert.equal(ctrl.getState().loading, false);
    assert.equal(ctrl.getState().diffData.branch, "feat/a");
    assert.equal(ctrl.getState().diffData.files.length, 1);
    assert.equal(ctrl.getState().diffData.files[0].name, "peer.ts");
    ctrl.dispose();
  });

  it("falls back to localStorage when URL has no deep-link params", () => {
    const s1 = makeSession({ sessionId: "s1", cwd: "/repo/main", branch: "main" });
    const s2 = makeSession({ sessionId: "s2", cwd: "/repo/wt-a", branch: "feat/a" });
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(s2) });
    const ctrl = createDiffSessionController({
      send: () => true,
      storage,
      locationSearch: "",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "s2");
    assert.equal(ctrl.getState().activeWorktree, null);
    ctrl.dispose();
  });

  it("falls back to localStorage when deep-link matches no session", () => {
    const s1 = makeSession({ sessionId: "s1", cwd: "/repo/main", branch: "main" });
    const s2 = makeSession({ sessionId: "s2", cwd: "/repo/wt-a", branch: "feat/a" });
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(s2) });
    const ctrl = createDiffSessionController({
      send: () => true,
      storage,
      locationSearch: "?session=nonexistent&worktree=%2Fother%2Frepo&branch=other",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "s2");
    ctrl.dispose();
  });

  it("applies pending deep-link when matching session arrives via session_added", () => {
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [] });
    ctrl.handleMessage({ type: "session_added", session: sPeer });

    assert.equal(ctrl.getState().activeSession?.sessionId, "peer-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "peer-1" },
      { type: "watch-worktree", worktreePath: "/repo/wt-a" },
    ]);
    ctrl.dispose();
  });

  it("switches from fallback to late peer matching pending deep-link on session_added", () => {
    const sOther = makeSession({
      sessionId: "other-1",
      cwd: "/repo/other",
      branch: "other",
      worktrees: [{ path: "/repo/other", branch: "other", head: "111", isMain: true }],
    });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sOther] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "other-1");

    sent.length = 0;
    ctrl.handleMessage({ type: "session_added", session: sPeer });

    assert.equal(ctrl.getState().activeSession?.sessionId, "peer-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");
    assert.equal(ctrl.getState().mode, "branch");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "peer-1" },
      { type: "watch-worktree", worktreePath: "/repo/wt-a" },
    ]);
    ctrl.dispose();
  });

  it("preserves manual switchSession over pending deep-link when late peer arrives", () => {
    const sOther = makeSession({
      sessionId: "other-1",
      cwd: "/repo/other",
      branch: "other",
      worktrees: [{ path: "/repo/other", branch: "other", head: "111", isMain: true }],
    });
    const sManual = makeSession({
      sessionId: "manual-1",
      cwd: "/repo/manual",
      branch: "manual",
      worktrees: [{ path: "/repo/manual", branch: "manual", head: "222", isMain: true }],
    });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sOther, sManual] });
    ctrl.switchSession(sManual);
    ctrl.handleMessage({ type: "session_added", session: sPeer });

    assert.equal(ctrl.getState().activeSession?.sessionId, "manual-1");
    ctrl.dispose();
  });

  it("preserves manual switchWorktree over pending deep-link when late peer arrives", () => {
    const sOther = makeSession({
      sessionId: "other-1",
      cwd: "/repo/other",
      branch: "other",
      worktrees: [
        { path: "/repo/other", branch: "other", head: "111", isMain: true },
        WORKTREE_B,
      ],
    });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sOther] });
    ctrl.switchWorktree(WORKTREE_B);
    ctrl.handleMessage({ type: "session_added", session: sPeer });

    assert.equal(ctrl.getState().activeSession?.sessionId, "other-1");
    assert.equal(ctrl.getState().activeWorktree?.path, WORKTREE_B.path);
    ctrl.dispose();
  });

  it("deep-links directly to a Podman sandbox session workspace", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-1542-deadbeef/workspace";
    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sPodman = makeSession({
      sessionId: `7:${sandboxPath}`,
      cwd: sandboxPath,
      branch: "feat/issue-1542",
      repo: "pi-config",
      sandbox: "podman",
      containerName: "pi-peer-proj-1542-deadbeef",
      peerName: "peer-1542",
      worktrees: [
        {
          path: sandboxPath,
          branch: "feat/issue-1542",
          head: "ddd4444",
          isMain: true,
          sandbox: "podman",
          containerName: "pi-peer-proj-1542-deadbeef",
          peerName: "peer-1542",
        },
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: false },
      ],
    });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: `?session=${encodeURIComponent(sPodman.sessionId)}&worktree=${encodeURIComponent(sandboxPath)}&branch=feat%2Fissue-1542`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain, sPodman] });

    assert.equal(ctrl.getState().activeSession?.sessionId, sPodman.sessionId);
    assert.equal(ctrl.getState().activeSession?.sandbox, "podman");
    assert.equal(ctrl.getState().mode, "branch");
    assert.deepEqual(sent, [{ type: "watch", sessionId: sPodman.sessionId }]);
    ctrl.dispose();
  });

  it("waits for late Podman sandbox session instead of matching host worktree with identical branch", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-1542-deadbeef/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        { path: "/repo/.worktrees/issue-1542", branch: "feat/issue-1542", head: "aaa1111", isMain: false },
      ],
    });
    const sPodman = makeSession({
      sessionId: `7:${sandboxPath}`,
      cwd: sandboxPath,
      branch: "feat/issue-1542",
      repo: "pi-config",
      sandbox: "podman",
      containerName: "pi-peer-proj-1542-deadbeef",
      peerName: "peer-1542",
      worktrees: [
        {
          path: sandboxPath,
          branch: "feat/issue-1542",
          head: "ddd4444",
          isMain: true,
          sandbox: "podman",
          containerName: "pi-peer-proj-1542-deadbeef",
          peerName: "peer-1542",
        },
      ],
    });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: `?session=${encodeURIComponent(sPodman.sessionId)}&worktree=${encodeURIComponent(sandboxPath)}&branch=feat%2Fissue-1542`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(ctrl.getState().activeWorktree, null);

    ctrl.handleMessage({ type: "session_added", session: sPodman });
    assert.equal(ctrl.getState().activeSession?.sessionId, sPodman.sessionId);
    ctrl.dispose();
  });

  it("deep-links to a Podman sandbox worktree merged into host session when sessionId is omitted", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-1542-deadbeef/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        {
          path: sandboxPath,
          branch: "feat/issue-1542",
          head: "ddd4444",
          isMain: false,
          sandbox: "podman",
          containerName: "pi-peer-proj-1542-deadbeef",
          peerName: "peer-1542",
        },
      ],
    });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: `?worktree=${encodeURIComponent(sandboxPath)}&branch=feat%2Fissue-1542`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(ctrl.getState().activeWorktree?.path, sandboxPath);
    assert.equal(ctrl.getState().activeWorktree?.sandbox, "podman");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "main-1" },
      { type: "watch-worktree", worktreePath: sandboxPath },
    ]);
    ctrl.dispose();
  });

  it("keeps deep-link pending until exact session lists the requested sandbox worktree", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-1542-deadbeef/workspace";
    const sMainBefore = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [{ path: "/repo/main", branch: "main", head: "aaa1111", isMain: true }],
    });
    const sMainAfter = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        {
          path: sandboxPath,
          branch: "feat/issue-1542",
          head: "ddd4444",
          isMain: false,
          sandbox: "podman",
          containerName: "pi-peer-proj-1542-deadbeef",
          peerName: "peer-1542",
        },
      ],
    });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: `?session=main-1&worktree=${encodeURIComponent(sandboxPath)}&branch=feat%2Fissue-1542`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMainBefore] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(ctrl.getState().activeWorktree, null);

    sent.length = 0;
    ctrl.handleMessage({ type: "session_updated", session: sMainAfter });

    assert.equal(ctrl.getState().activeWorktree?.path, sandboxPath);
    assert.equal(ctrl.getState().activeWorktree?.sandbox, "podman");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "main-1" },
      { type: "watch-worktree", worktreePath: sandboxPath },
    ]);
    ctrl.dispose();
  });

  it("resets active worktree to session root when session_updated removes the selected Podman tab", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-1542-deadbeef/workspace";
    const sandboxWt: Worktree = {
      path: sandboxPath,
      branch: "feat/issue-1542",
      head: "ddd4444",
      isMain: false,
      sandbox: "podman",
      containerName: "pi-peer-proj-1542-deadbeef",
      peerName: "peer-1542",
    };
    const sMainWithPeer = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        sandboxWt,
      ],
    });
    const sMainWithoutPeer = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [{ path: "/repo/main", branch: "main", head: "aaa1111", isMain: true }],
    });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMainWithPeer] });
    ctrl.switchWorktree(sandboxWt);
    assert.equal(ctrl.getState().activeWorktree?.path, sandboxPath);

    sent.length = 0;
    ctrl.handleMessage({ type: "session_updated", session: sMainWithoutPeer });

    assert.equal(ctrl.getState().activeWorktree, null);
    assert.equal(ctrl.getState().diffData.branch, "main");
    assert.deepEqual(sent, [{ type: "watch", sessionId: "main-1" }]);
    ctrl.dispose();
  });

  it("preserves pending comment when editComment is called after file becomes contentUnavailable", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{ name: "large.ts", oldContents: "a\n", newContents: "b\n", status: "modified" }],
    });
    ctrl.submitComment("large.ts", "additions", 1, "keep me");
    assert.equal(ctrl.getState().comments.length, 1);

    // File later exceeds safe read limit and transitions to contentUnavailable.
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);

    assert.equal(ctrl.getState().comments.length, 1);
    assert.equal(ctrl.getState().comments[0].body, "keep me");
    assert.equal(ctrl.getState().editingCommentIndex, 0);
    assert.equal(ctrl.getState().openForms.length, 0);
    ctrl.dispose();
  });

  it("updates stored comment body via saveEditedComment for unavailable files", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    ctrl.saveEditedComment(0, "updated body");

    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().comments[0].body, "updated body");
    ctrl.dispose();
  });

  it("retains original comment when cancelEditComment closes the unavailable-file editor", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    ctrl.cancelEditComment();

    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().comments[0].body, "original");
    ctrl.dispose();
  });

  it("decrements editingCommentIndex while keeping editingCommentDraft when deleting an earlier comment", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("other.ts", "additions", 1, "first");
    ctrl.submitComment("large.ts", "additions", 2, "second");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(1);
    ctrl.setEditingCommentDraft("unsaved draft text");
    ctrl.deleteComment(0);

    assert.equal(ctrl.getState().editingCommentIndex, 0);
    assert.equal(ctrl.getState().editingCommentDraft, "unsaved draft text");
    assert.equal(ctrl.getState().comments[0].body, "second");
    ctrl.dispose();
  });

  it("clears editingCommentIndex when deleting the comment currently being edited", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 2, "target");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    ctrl.deleteComment(0);

    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().editingCommentDraft, "");
    ctrl.dispose();
  });

  it("ignores saveEditedComment when body is whitespace-only", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const storage = createMemoryStorage();
    const ctrl = createDiffSessionController({ send: () => true, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    ctrl.saveEditedComment(0, "   \n  ");

    assert.equal(ctrl.getState().editingCommentIndex, 0);
    assert.equal(ctrl.getState().comments[0].body, "original");
    ctrl.dispose();
  });

  it("ignores saveEditedComment when index is out of range", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.saveEditedComment(99, "bad");

    assert.equal(ctrl.getState().comments[0].body, "original");
    ctrl.dispose();
  });

  it("clears editingCommentIndex when resolveComment resolves the edited comment", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    ctrl.resolveComment(0);

    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().comments[0].resolved, true);
    ctrl.dispose();
  });

  it("clears editingCommentIndex when switching sessions or worktrees", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const s2 = makeSession({ sessionId: "s2", cwd: "/repo/other", branch: "other" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });
    ctrl.submitComment("large.ts", "additions", 1, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{
        name: "large.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });
    ctrl.editComment(0);
    assert.equal(ctrl.getState().editingCommentIndex, 0);

    ctrl.switchWorktree(WORKTREE_A);
    assert.equal(ctrl.getState().editingCommentIndex, null);

    ctrl.editComment(0, { inPlace: true });
    assert.equal(ctrl.getState().editingCommentIndex, 0);
    ctrl.switchSession(s2);
    assert.equal(ctrl.getState().editingCommentIndex, null);
    ctrl.dispose();
  });

  it("opens line form instead of in-place editor when editComment targets an available entry", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.submitComment("dual.ts", "additions", 5, "staged comment");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [{ name: "dual.ts", oldContents: "a\n", newContents: "b\n", status: "modified" }],
      unstaged: [{
        name: "dual.ts",
        oldContents: "",
        newContents: "",
        status: "modified",
        contentUnavailable: true,
        unavailableReason: "oversized",
      }],
    });

    ctrl.editComment(0, { inPlace: false });

    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().openForms.length, 1);
    assert.equal(ctrl.getState().openForms[0].file, "dual.ts");
    ctrl.dispose();
  });

  it("probes server watch-worktree when deep-link worktree is absent from sessions-list", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-offline-beef0001/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [{ path: "/repo/main", branch: "main", head: "aaa1111", isMain: true }],
    });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      locationSearch: `?worktree=${encodeURIComponent(sandboxPath)}&branch=feat%2Foffline`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.deepEqual(sent, [
      { type: "watch", sessionId: "main-1" },
      { type: "watch-worktree", worktreePath: sandboxPath },
    ]);

    // When the server verifies the on-disk sandbox and broadcasts session_updated, the tab activates.
    ctrl.handleMessage({
      type: "session_updated",
      session: {
        ...sMain,
        worktrees: [
          ...sMain.worktrees,
          {
            path: sandboxPath,
            branch: "feat/offline",
            head: "bbb2222",
            isMain: false,
            sandbox: "podman",
            containerName: "pi-peer-proj-offline-beef0001",
            peerName: "peer-offline",
          },
        ],
      },
    });
    assert.equal(ctrl.getState().activeWorktree?.path, sandboxPath);
    assert.equal(ctrl.getState().activeWorktree?.peerName, "peer-offline");
    ctrl.dispose();
  });

  it("prefers the deep-link sessionId for probing when its worktree is not yet listed", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-offline-beef0001/workspace";
    const sOther = makeSession({ sessionId: "other-repo", cwd: "/repo/other", branch: "main" });
    const sTarget = makeSession({
      sessionId: "target-repo",
      cwd: "/repo/target",
      branch: "main",
      worktrees: [{ path: "/repo/target", branch: "main", head: "aaa1111", isMain: true }],
    });
    const sent: object[] = [];
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(sOther) });
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      storage,
      locationSearch: `?session=target-repo&worktree=${encodeURIComponent(sandboxPath)}`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sOther, sTarget] });

    assert.equal(ctrl.getState().activeSession?.sessionId, "target-repo");
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "target-repo" },
      { type: "watch-worktree", worktreePath: sandboxPath },
    ]);
    ctrl.dispose();
  });

  it("retries pending deep-link watch-worktree probe on reconnect when initial send failed", () => {
    const sandboxPath = "/home/user/.pi/sandboxes/pi-peer-proj-offline-beef0002/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [{ path: "/repo/main", branch: "main", head: "aaa1111", isMain: true }],
    });
    let online = false;
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => {
        if (!online) return false;
        sent.push(m);
        return true;
      },
      locationSearch: `?worktree=${encodeURIComponent(sandboxPath)}`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    assert.deepEqual(sent, []);

    online = true;
    ctrl.setConnected(true);
    assert.deepEqual(sent, [
      { type: "watch", sessionId: "main-1" },
      { type: "watch-worktree", worktreePath: sandboxPath },
    ]);
    ctrl.dispose();
  });

  it("matches symlinked deep-link worktree against canonical Podman sandbox path via server canonicalPath alias", () => {
    const logicalPath = "/home/user/.pi/sandboxes/pi-peer-proj-stow-0001/workspace";
    const canonicalPath = "/home/user/dotfiles/.pi/sandboxes/pi-peer-proj-stow-0001/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        {
          path: logicalPath,
          canonicalPath,
          branch: "feat/stow",
          head: "bbb2222",
          isMain: false,
          sandbox: "podman",
          containerName: "pi-peer-proj-stow-0001",
          peerName: "peer-stow",
        },
      ],
    });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: `?worktree=${encodeURIComponent(canonicalPath)}&branch=feat%2Fstow`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.equal(ctrl.getState().activeWorktree?.path, logicalPath);
    assert.equal(ctrl.getState().activeWorktree?.peerName, "peer-stow");
    ctrl.dispose();
  });

  it("rejects deep-link sharing containerName under a different sandbox base", () => {
    const logicalPath = "/home/user/.pi/sandboxes/pi-peer-proj-stow-0001/workspace";
    const canonicalPath = "/home/user/dotfiles/.pi/sandboxes/pi-peer-proj-stow-0001/workspace";
    const otherBasePath = "/tmp/other-sandboxes/pi-peer-proj-stow-0001/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        {
          path: logicalPath,
          canonicalPath,
          branch: "feat/stow",
          head: "bbb2222",
          isMain: false,
          sandbox: "podman",
          containerName: "pi-peer-proj-stow-0001",
          peerName: "peer-stow",
        },
      ],
    });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: `?worktree=${encodeURIComponent(otherBasePath)}`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });

    assert.equal(ctrl.getState().activeWorktree, null);
    ctrl.dispose();
  });

  it("accepts canonical diff_update cwd when active Podman sandbox carries canonicalPath alias", () => {
    const logicalPath = "/home/user/.pi/sandboxes/pi-peer-proj-stow-0002/workspace";
    const canonicalPath = "/home/user/dotfiles/.pi/sandboxes/pi-peer-proj-stow-0002/workspace";
    const sMain = makeSession({
      sessionId: "main-1",
      cwd: "/repo/main",
      branch: "main",
      worktrees: [
        { path: "/repo/main", branch: "main", head: "aaa1111", isMain: true },
        {
          path: logicalPath,
          canonicalPath,
          branch: "feat/stow",
          head: "bbb2222",
          isMain: false,
          sandbox: "podman",
          containerName: "pi-peer-proj-stow-0002",
          peerName: "peer-stow",
        },
      ],
    });
    const ctrl = createDiffSessionController({
      send: () => true,
      locationSearch: `?worktree=${encodeURIComponent(logicalPath)}`,
    });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "feat/stow",
      cwd: canonicalPath,
      committed: [{ name: "stow.ts", oldContents: "", newContents: "ok\n", status: "added" }],
      staged: [],
      unstaged: [],
    });

    assert.equal(ctrl.getState().diffData.files.length, 1);
    assert.equal(ctrl.getState().diffData.files[0].name, "stow.ts");
    ctrl.dispose();
  });

  it("does not mark an active host worktree tab stale when the owning Podman session canonical sandbox changes", () => {
    const logicalSandbox = "/home/user/.pi/sandboxes/pi-peer-proj-stow-0003/workspace";
    const canonicalSandbox = "/home/user/dotfiles/.pi/sandboxes/pi-peer-proj-stow-0003/workspace";
    const hostWt: Worktree = { path: "/repo/main", branch: "main", head: "aaa1111", isMain: false };
    const sPodman = makeSession({
      sessionId: `7:${logicalSandbox}`,
      cwd: logicalSandbox,
      canonicalPath: canonicalSandbox,
      branch: "feat/stow",
      sandbox: "podman",
      containerName: "pi-peer-proj-stow-0003",
      peerName: "peer-stow",
      worktrees: [
        {
          path: logicalSandbox,
          canonicalPath: canonicalSandbox,
          branch: "feat/stow",
          head: "bbb2222",
          isMain: true,
          sandbox: "podman",
          containerName: "pi-peer-proj-stow-0003",
          peerName: "peer-stow",
        },
        hostWt,
      ],
    });
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "sessions-list", sessions: [sPodman] });
    ctrl.switchWorktree(hostWt);
    ctrl.handleMessage({
      type: "status_changed",
      sessionId: sPodman.sessionId,
      changedWorktrees: [canonicalSandbox],
    });

    assert.equal(ctrl.getState().stale, false);
    assert.equal(ctrl.getState().staleWorktrees.has(canonicalSandbox), true);
    ctrl.dispose();
  });
});

describe("commits-list defaults & swapCommits (#1544)", () => {
  const COMMITS_3 = [
    { hash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111", short: "aaaa111", subject: "newest", date: "2026-11-28" },
    { hash: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222", short: "bbbb222", subject: "previous", date: "2026-11-27" },
    { hash: "cccc3333cccc3333cccc3333cccc3333cccc3333", short: "cccc333", subject: "oldest", date: "2026-11-26" },
  ];

  it("defaults commitFrom to commits[1] on multi-commit commits-list", () => {
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });

    assert.equal(ctrl.getState().commitFrom, COMMITS_3[1].hash);
    ctrl.dispose();
  });

  it("defaults commitTo to commits[0] on multi-commit commits-list", () => {
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });

    assert.equal(ctrl.getState().commitTo, COMMITS_3[0].hash);
    ctrl.dispose();
  });

  it("preserves valid selected commits across commits-list updates", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });
    ctrl.setCommitFrom(COMMITS_3[2].hash);
    ctrl.setCommitTo(COMMITS_3[1].hash);

    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });

    assert.equal(ctrl.getState().commitFrom, COMMITS_3[2].hash);
    assert.equal(ctrl.getState().commitTo, COMMITS_3[1].hash);
    ctrl.dispose();
  });

  it("resets stale commit refs to latest defaults when worktree commits change", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });
    const otherBranchCommits = [
      { hash: "dddd4444dddd4444dddd4444dddd4444dddd4444", short: "dddd444", subject: "other-new", date: "2026-11-28" },
      { hash: "eeee5555eeee5555eeee5555eeee5555eeee5555", short: "eeee555", subject: "other-old", date: "2026-11-27" },
    ];

    ctrl.handleMessage({ type: "commits-list", commits: otherBranchCommits });

    assert.equal(ctrl.getState().commitFrom, otherBranchCommits[1].hash);
    assert.equal(ctrl.getState().commitTo, otherBranchCommits[0].hash);
    ctrl.dispose();
  });

  it("defaults commitTo to commits[0] with empty commitFrom for single-commit branches", () => {
    const ctrl = createDiffSessionController({ send: () => true });

    ctrl.handleMessage({ type: "commits-list", commits: [COMMITS_3[0]] });

    assert.equal(ctrl.getState().commitFrom, "");
    assert.equal(ctrl.getState().commitTo, COMMITS_3[0].hash);
    ctrl.dispose();
  });

  it("clears commit refs when commits-list is empty", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });

    ctrl.handleMessage({ type: "commits-list", commits: [] });

    assert.equal(ctrl.getState().commitFrom, "");
    assert.equal(ctrl.getState().commitTo, "");
    ctrl.dispose();
  });

  it("swaps commitFrom with commitTo via swapCommits", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });

    ctrl.swapCommits();

    assert.equal(ctrl.getState().commitFrom, COMMITS_3[0].hash);
    assert.equal(ctrl.getState().commitTo, COMMITS_3[1].hash);
    ctrl.dispose();
  });

  it("ignores swapCommits when both refs are empty", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    let notifications = 0;
    ctrl.subscribe(() => { notifications += 1; });

    ctrl.swapCommits();

    assert.equal(notifications, 0);
    assert.equal(ctrl.getState().commitFrom, "");
    assert.equal(ctrl.getState().commitTo, "");
    ctrl.dispose();
  });

  it("ignores delayed commits-list whose cwd does not match the active worktree", () => {
    const s1 = makeSession();
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1] });
    ctrl.switchWorktree(WORKTREE_A);

    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3, cwd: s1.cwd });

    assert.equal(ctrl.getState().commits, null);
    assert.equal(ctrl.getState().commitFrom, "");
    assert.equal(ctrl.getState().commitTo, "");
    ctrl.dispose();
  });
});
