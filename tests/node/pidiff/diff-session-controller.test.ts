/**
 * In-process unit tests and React hook integration tests for DiffSessionController (#1359).
 * Run with: npx tsx --test tests/node/pidiff/diff-session-controller.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createDiffSessionController,
  type StorageLike,
} from "../../../extensions/pidiff/pidiff-ui/src/lib/diff-session-controller.ts";
import type { PiSession, Worktree } from "../../../extensions/pidiff/pidiff-ui/src/types.ts";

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

describe("createDiffSessionController — WebSocket message dispatch & reconnect", () => {
  it("goes on in the same folder when the session ends, and never moves to another project by itself", () => {
    const watched = makeSession({ sessionId: "a1", cwd: "/repo/a" });
    const other = makeSession({ sessionId: "b1", cwd: "/repo/b" });
    const elsewhere = makeSession({ sessionId: "a2", cwd: "/repo/a", remote: true, machine: "build-host" });
    const ctrl = createDiffSessionController({ send: () => true });
    const active = () => ctrl.getState().activeSession?.sessionId;
    ctrl.handleMessage({ type: "sessions-list", sessions: [watched, other] });
    ctrl.handleMessage({ type: "session_removed", sessionId: "a1" });
    ctrl.handleMessage({ type: "sessions-list", sessions: [other] });
    ctrl.handleMessage({ type: "session_added", session: elsewhere });
    assert.equal(active(), undefined);
    ctrl.handleMessage({ type: "session_added", session: makeSession({ sessionId: "a3", cwd: "/repo/a" }) });
    assert.equal(active(), "a3");
    ctrl.handleMessage({ type: "session_removed", sessionId: "a3" });
    ctrl.switchSession(other);
    assert.equal(active(), "b1", "another project when asked");
    ctrl.dispose();
  });

  it("deduplicates diff_update by unstaged > staged > committed, clears loading/refreshing, ignores inactive mode, and tracks staleness", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession()] });
    ctrl.refresh();
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "feat",
      committed: [{ name: "shared.ts", status: "modified", oldContents: "c0", newContents: "c1" }, { name: "c.ts", status: "added", oldContents: "", newContents: "x" }],
      staged: [{ name: "shared.ts", status: "modified", oldContents: "s0", newContents: "s1" }, { name: "s.ts", status: "modified", oldContents: "a", newContents: "b" }],
      unstaged: [{ name: "shared.ts", status: "modified", oldContents: "u0", newContents: "u1" }],
    });
    assert.deepEqual(ctrl.getState().diffData.files.map((f) => [f.name, f.area]), [["shared.ts", "unstaged"], ["s.ts", "staged"], ["c.ts", "committed"]]);
    assert.equal(ctrl.getState().loading, false);
    assert.equal(ctrl.getState().refreshing, false);

    // Background vs active staleness + unscoped status_changed
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });
    assert.equal(ctrl.getState().stale, false);
    assert.equal(ctrl.getState().staleWorktrees.has(WORKTREE_A.path), true);
    ctrl.switchWorktree(WORKTREE_A);
    assert.equal(ctrl.getState().stale, true);

    // Inactive mode diff_update is ignored
    ctrl.switchMode("commits");
    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "main", committed: [{ name: "x.ts", status: "added", oldContents: "", newContents: "1" }] });
    assert.equal(ctrl.getState().diffData.files.length, 0);
    ctrl.dispose();
  });

  it("restores session watch before worktree watch only on disconnected-to-connected edge and clears refreshing on disconnect", () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; } });
    ctrl.setConnected(false);
    assert.deepEqual(sent, []);

    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess" })] });
    ctrl.switchWorktree(WORKTREE_A);
    ctrl.refresh();
    sent.length = 0;

    ctrl.setConnected(true); // repeated connected no-op
    assert.deepEqual(sent, []);

    ctrl.setConnected(false);
    assert.equal(ctrl.getState().refreshing, false);
    ctrl.setConnected(true);
    assert.deepEqual(sent, [{ type: "watch", sessionId: "sess" }, { type: "watch-worktree", worktreePath: WORKTREE_A.path }]);
    ctrl.dispose();
  });
});

describe("createDiffSessionController — review comments & persistence", () => {
  it("hydrates, submits, edits, replies, resolves, persists, and publishes comments (retaining on send drop)", () => {
    const storage = createMemoryStorage({ "pidiff-comments": JSON.stringify([{ file: "a.ts", line: 4, side: "new", body: "hydrated" }, { file: "a.ts", line: 5, side: "new", body: "old", resolved: true }]) });
    let allowSend = true;
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { if (!allowSend) return false; sent.push(m); return true; }, storage });
    assert.equal(ctrl.getState().comments.length, 1);

    ctrl.switchWorktree(WORKTREE_A);
    ctrl.addCommentForm("src/a.ts", "deletions", 12);
    ctrl.submitComment("src/a.ts", "deletions", 12, "  fix null check  ");
    assert.equal(ctrl.getState().comments[1].body, "fix null check");
    assert.equal(ctrl.getState().comments[1].worktreePath, WORKTREE_A.path);

    ctrl.replyToComment(1, "fixed");
    assert.equal(ctrl.getState().comments[1].replies?.[0].body, "fixed");
    ctrl.resolveComment(1); // a resolved comment is not listed and not published
    assert.equal(ctrl.getState().comments.length, 1);

    ctrl.editComment(0); // editing never removes the comment, so Cancel cannot lose it
    assert.equal(ctrl.getState().editingCommentDraft, "hydrated");
    assert.equal(ctrl.getState().openForms.length, 0);
    ctrl.cancelEditComment();
    assert.equal(ctrl.getState().comments[0].body, "hydrated");

    allowSend = false;
    assert.equal(ctrl.publishReview(), false);
    assert.equal(ctrl.getState().comments.length, 1);

    allowSend = true;
    ctrl.switchSession(makeSession());
    ctrl.editComment(0);
    ctrl.setEditingCommentDraft("changed, not saved");
    assert.equal(ctrl.publishReview(), true);
    assert.equal((sent.at(-1) as any).comments[0].body, "changed, not saved");
    assert.equal(ctrl.getState().comments.length, 0);
    assert.equal(storage.getItem("pidiff-comments"), null);
    ctrl.dispose();
  });
});

describe("createDiffSessionController — URL deep-link, Podman sandboxes & unavailable-file editing (#1501, #1542)", () => {
  it("handles Podman sandbox deep-links, on-disk watch-worktree probing + reconnect retry, canonicalPath aliases, and removed tab fallback", () => {
    const logical = "/home/user/.pi/sandboxes/pi-peer-proj-linked-0001/workspace";
    const canonical = "/home/user/linked/.pi/sandboxes/pi-peer-proj-linked-0001/workspace";
    const sandboxWt: Worktree = { path: logical, canonicalPath: canonical, branch: "feat/linked", head: "bbb", isMain: false, sandbox: "podman", containerName: "pi-peer-proj-linked-0001", peerName: "peer-linked" };
    const sMain = makeSession({ sessionId: "main-1", worktrees: [{ path: "/repo/main", branch: "main", head: "aaa", isMain: true }, sandboxWt] });

    // Matches canonicalPath alias, accepts canonical diff_update cwd, resets when tab removed
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; }, locationSearch: `?worktree=${encodeURIComponent(canonical)}&branch=feat%2Flinked` });
    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    assert.equal(ctrl.getState().activeWorktree?.path, logical);
    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "feat/linked", cwd: canonical, committed: [{ name: "linked.ts", oldContents: "", newContents: "ok\n", status: "added" }], staged: [], unstaged: [] });
    assert.equal(ctrl.getState().diffData.files[0]?.name, "linked.ts");

    sent.length = 0;
    ctrl.handleMessage({ type: "session_updated", session: { ...sMain, worktrees: [{ path: "/repo/main", branch: "main", head: "aaa", isMain: true }] } });
    assert.equal(ctrl.getState().activeWorktree, null);
    assert.deepEqual(sent, [{ type: "watch", sessionId: "main-1" }]);
    ctrl.dispose();

    // Background canonical sandbox status_changed does not mark active host worktree tab stale
    const hostWt: Worktree = { path: "/repo/main", branch: "main", head: "aaa", isMain: false };
    const sPodman = makeSession({ sessionId: `7:${logical}`, cwd: logical, canonicalPath: canonical, branch: "feat/linked", sandbox: "podman", worktrees: [{ ...sandboxWt, isMain: true }, hostWt] });
    const bgCtrl = createDiffSessionController({ send: () => true });
    bgCtrl.handleMessage({ type: "sessions-list", sessions: [sPodman] });
    bgCtrl.switchWorktree(hostWt);
    bgCtrl.handleMessage({ type: "status_changed", sessionId: sPodman.sessionId, changedWorktrees: [canonical] });
    assert.equal(bgCtrl.getState().stale, false);
    assert.equal(bgCtrl.getState().staleWorktrees.has(canonical), true);
    bgCtrl.dispose();

    // Rejects same containerName under different sandbox base
    const badCtrl = createDiffSessionController({ send: () => true, locationSearch: `?worktree=${encodeURIComponent("/tmp/other/pi-peer-proj-linked-0001/workspace")}` });
    badCtrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    assert.equal(badCtrl.getState().activeWorktree, null);
    badCtrl.dispose();

    // Probes watch-worktree on reconnect when sandbox absent from initial sessions-list
    let online = false;
    const probeSent: object[] = [];
    const probeCtrl = createDiffSessionController({
      send: (m) => { if (!online) return false; probeSent.push(m); return true; },
      locationSearch: `?worktree=${encodeURIComponent(logical)}`,
    });
    probeCtrl.handleMessage({ type: "sessions-list", sessions: [{ ...sMain, worktrees: [{ path: "/repo/main", branch: "main", head: "aaa", isMain: true }] }] });
    assert.deepEqual(probeSent, []);
    online = true;
    probeCtrl.setConnected(true);
    assert.deepEqual(probeSent, [{ type: "watch", sessionId: "main-1" }, { type: "watch-worktree", worktreePath: logical }]);
    probeCtrl.dispose();
  });

  it("supports in-place editing of comments on contentUnavailable files (save, cancel, delete index shift, resolve, switch)", () => {
    const s1 = makeSession({ sessionId: "s1" });
    const s2 = makeSession({ sessionId: "s2", cwd: "/repo/other", branch: "other" });
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });
    ctrl.submitComment("other.ts", "additions", 1, "first");
    ctrl.submitComment("large.ts", "additions", 2, "original");
    ctrl.handleMessage({
      type: "diff_update",
      mode: "branch",
      branch: "main",
      cwd: "/repo/main",
      committed: [],
      staged: [],
      unstaged: [{ name: "large.ts", oldContents: "", newContents: "", status: "modified", contentUnavailable: true, unavailableReason: "oversized" }],
    });

    ctrl.editComment(1);
    assert.equal(ctrl.getState().editingCommentIndex, 1);
    ctrl.setEditingCommentDraft("draft");
    ctrl.deleteComment(0);
    assert.equal(ctrl.getState().editingCommentIndex, 0);
    assert.equal(ctrl.getState().editingCommentDraft, "draft");

    ctrl.saveEditedComment(0, "   "); // whitespace ignored
    assert.equal(ctrl.getState().comments[0].body, "original");
    ctrl.saveEditedComment(0, "updated body");
    assert.equal(ctrl.getState().editingCommentIndex, null);
    assert.equal(ctrl.getState().comments[0].body, "updated body");

    ctrl.editComment(0);
    ctrl.cancelEditComment();
    assert.equal(ctrl.getState().editingCommentIndex, null);

    ctrl.editComment(0);
    ctrl.resolveComment(0);
    assert.equal(ctrl.getState().editingCommentIndex, null);

    ctrl.editComment(0);
    ctrl.switchWorktree(WORKTREE_A);
    assert.equal(ctrl.getState().editingCommentIndex, null);

    ctrl.editComment(0);
    ctrl.deleteComment(0);
    assert.equal(ctrl.getState().editingCommentIndex, null);
    ctrl.dispose();
  });
});
