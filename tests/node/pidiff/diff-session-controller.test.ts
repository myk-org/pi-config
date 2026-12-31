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
  resolveDeepLinkTarget,
  useDiffSessionController,
  type DiffSessionController,
  type StorageLike,
} from "../../../extensions/pidiff/pidiff-ui/src/lib/diff-session-controller.ts";
import type { PiSession, Worktree } from "../../../extensions/pidiff/pidiff-ui/src/types.ts";
import { installReactDomShim } from "./react-dom-shim.mjs";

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

describe("pure helpers: buildRequestDiffsMessage & getRefreshButtonState", () => {
  it("builds canonical request-diffs payloads for branch and commits modes", () => {
    assert.deepEqual(buildRequestDiffsMessage("branch", "abc", "def"), { type: "request-diffs", mode: "branch" });
    assert.deepEqual(buildRequestDiffsMessage("commits", "aaa111", "bbb222"), { type: "request-diffs", mode: "commits", fromRef: "aaa111", toRef: "bbb222" });
    assert.deepEqual(buildRequestDiffsMessage("commits", "aaa111", ""), { type: "request-diffs", mode: "commits" });
  });

  it("computes refresh button disabled/spinning/unmountBody states", () => {
    assert.deepEqual(getRefreshButtonState(false, true), { disabled: false, spinning: false, unmountBody: false });
    assert.deepEqual(getRefreshButtonState(true, true), { disabled: true, spinning: true, unmountBody: false });
    assert.deepEqual(getRefreshButtonState(false, false), { disabled: true, spinning: false, unmountBody: false });
    assert.deepEqual(getRefreshButtonState(true, false), { disabled: true, spinning: false, unmountBody: false });
  });
});

describe("createDiffSessionController — WebSocket message dispatch & reconnect", () => {
  it("selects saved session, falls back to first live session, clears stale storage when empty, and handles add/update/remove", () => {
    const s1 = makeSession({ sessionId: "s1", branch: "main" });
    const s2 = makeSession({ sessionId: "s2", cwd: "/repo/other", branch: "dev" });
    const sent: object[] = [];
    const storage = createMemoryStorage({ "pidiff-session": JSON.stringify(s2) });
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; }, storage });

    ctrl.handleMessage({ type: "sessions-list", sessions: [s1, s2] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "s2");
    assert.deepEqual(sent, [{ type: "watch", sessionId: "s2" }]);

    ctrl.handleMessage({ type: "session_updated", session: { sessionId: "s2", branch: "release" } });
    assert.equal(ctrl.getState().activeSession?.branch, "release");

    ctrl.handleMessage({ type: "session_added", session: s2 });
    assert.equal(ctrl.getState().sessions.length, 2);

    ctrl.setConnected(true);
    ctrl.switchWorktree(WORKTREE_A);
    ctrl.handleMessage({ type: "status_changed", changedWorktrees: [WORKTREE_A.path] });
    ctrl.refresh();
    ctrl.handleMessage({ type: "session_removed", sessionId: "s2" });
    assert.equal(ctrl.getState().activeSession, null);
    assert.equal(ctrl.getState().activeWorktree, null);
    assert.equal(ctrl.getState().stale, false);
    assert.equal(storage.getItem("pidiff-session"), null);

    // Fallback when saved session missing + clear unbound saved session when empty
    const ctrl2 = createDiffSessionController({ send: () => true, storage: createMemoryStorage({ "pidiff-session": JSON.stringify(makeSession({ sessionId: "dead" })) }) });
    ctrl2.handleMessage({ type: "sessions-list", sessions: [s1] });
    assert.equal(ctrl2.getState().activeSession?.sessionId, "s1");
    const emptyStorage = createMemoryStorage({ "pidiff-session": JSON.stringify(makeSession({ sessionId: "dead" })) });
    const ctrl3 = createDiffSessionController({ send: () => true, storage: emptyStorage });
    ctrl3.handleMessage({ type: "sessions-list", sessions: [] });
    assert.equal(ctrl3.getState().activeSession, null);
    assert.equal(emptyStorage.getItem("pidiff-session"), null);
    ctrl.dispose();
    ctrl2.dispose();
    ctrl3.dispose();
  });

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

  it("Back to a link shows its worktree, not the root of the session", () => {
    const linked = { path: "/repo/a-linked", branch: "feat/a", head: "", isMain: false };
    const session = makeSession({ sessionId: "a1", cwd: "/repo/a", worktrees: [{ path: "/repo/a", branch: "main", head: "", isMain: true }, linked] });
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [session] });
    ctrl.openDeepLink(resolveDeepLinkTarget([session], parseDeepLinkParams("?session=a1&worktree=%2Frepo%2Fa-linked"))!);
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/a-linked");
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

  it("shows why changes are missing instead of an empty diff", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let online = true;
    const ctrl = createDiffSessionController({ send: () => online });
    const shown = () => { const { loading, refreshing, loadError, diffData } = ctrl.getState(); return { loading, refreshing, loadError, files: diffData.files.length }; };
    const diff = { type: "diff_update", mode: "branch", cwd: "/repo/main", branch: "main", unstaged: [{ name: "a.ts", status: "added", oldContents: "", newContents: "1" }] };
    ctrl.setConnected(true);
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession()] });

    t.mock.timers.tick(46_000);
    assert.equal(shown().loading, true, "the server may still wait for the session");
    t.mock.timers.tick(20_000);
    assert.equal(shown().loading, false);
    assert.match(shown().loadError, /No answer yet/);
    ctrl.handleMessage(diff);
    assert.deepEqual(shown(), { loading: false, refreshing: false, loadError: "", files: 1 }, "a late answer still counts");

    ctrl.refresh();
    ctrl.handleMessage({ type: "diff_error", mode: "branch", cwd: "/repo/other", error: "not ours" });
    assert.equal(shown().refreshing, true, "an error of another folder is not ours");
    ctrl.handleMessage({ type: "diff_error", mode: "branch", cwd: "/repo/main", error: "timed out" });
    assert.deepEqual(shown(), { loading: false, refreshing: false, loadError: "The changes could not be loaded: timed out", files: 1 });

    online = false;
    ctrl.setConnected(false);
    ctrl.switchWorktree(WORKTREE_A);
    assert.match(shown().loadError, /Not connected/);
    online = true;
    ctrl.setConnected(true);
    assert.deepEqual(shown(), { loading: true, refreshing: false, loadError: "", files: 0 });

    t.mock.timers.tick(50_000);
    ctrl.setConnected(false);
    assert.equal(shown().loading, false);
    assert.match(shown().loadError, /Not connected/, "the connection is lost while loading");
    ctrl.setConnected(true);
    t.mock.timers.tick(50_000);
    assert.equal(shown().loading, true, "a new connection gets the full time");

    ctrl.switchMode("commits");
    assert.deepEqual(shown(), { loading: false, refreshing: false, loadError: "", files: 0 }, "nothing loads before two commits are chosen");
    t.mock.timers.tick(120_000);
    assert.equal(shown().loadError, "");
    ctrl.setCommitFrom("aaa111");
    ctrl.setCommitTo("bbb222");
    ctrl.compareCommits();
    ctrl.setConnected(false);
    assert.match(shown().loadError, /Not connected/);
    ctrl.setConnected(true);
    assert.deepEqual(shown(), { loading: true, refreshing: false, loadError: "", files: 0 }, "the comparison is asked for again");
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

  it("handles mode switching, commit comparison, refresh guards/preservation, and safety timeout/dispose cleanup", async () => {
    const sent: object[] = [];
    const ctrl = createDiffSessionController({ send: (m) => { sent.push(m); return true; }, timeoutMs: 20 });
    assert.equal(ctrl.refresh(), false); // disconnected

    ctrl.setConnected(true);
    ctrl.switchMode("commits");
    assert.equal(ctrl.compareCommits(), false);
    ctrl.setCommitFrom("aaa111");
    ctrl.setCommitTo("bbb222");
    assert.equal(ctrl.compareCommits(), true);
    assert.deepEqual(sent.at(-1), { type: "request-diffs", mode: "commits", fromRef: "aaa111", toRef: "bbb222" });

    // Commits refresh preserves displayed refs over picker refs
    ctrl.handleMessage({ type: "diff_update", mode: "commits", branch: "main", fromRef: "disp-a", toRef: "disp-b", committed: [] });
    ctrl.setCommitFrom("picker-a");
    ctrl.setCommitTo("picker-b");
    sent.length = 0;
    assert.equal(ctrl.refresh(), true);
    assert.equal(ctrl.refresh(), false); // in flight
    assert.deepEqual(sent, [{ type: "request-diffs", mode: "commits", fromRef: "disp-a", toRef: "disp-b" }]);

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ctrl.getState().refreshing, false);

    // Safety timeout canceled on dispose
    let notifies = 0;
    ctrl.subscribe(() => { notifies += 1; });
    ctrl.refresh();
    notifies = 0;
    ctrl.dispose();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(notifies, 0);

    // Dropped refresh preserves stale
    const dropCtrl = createDiffSessionController({ send: () => false, initialStale: true });
    dropCtrl.setConnected(true);
    assert.equal(dropCtrl.refresh(), false);
    assert.equal(dropCtrl.getState().stale, true);
    dropCtrl.dispose();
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

describe("useDiffSessionController — React reconnect & SecurityError resilience", () => {
  it("restores session watch before worktree watch across a WebSocket reconnect and survives SecurityError localStorage", async () => {
    const prevWindow = globalThis.window;
    const prevWs = globalThis.WebSocket;
    const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const sockets: any[] = [];

    globalThis.window = { location: { protocol: "http:", host: "localhost" } } as Window & typeof globalThis;
    globalThis.localStorage = createMemoryStorage() as unknown as Storage;
    globalThis.WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      sent: object[] = [];
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (ev: { data: string }) => void;
      constructor() { sockets.push(this); }
      send(p: string) { this.sent.push(JSON.parse(p)); }
      close() { this.readyState = 3; this.onclose?.(); }
    } as unknown as typeof WebSocket;

    const container = installReactDomShim();
    let exposed: DiffSessionController | null = null;
    function Probe() { exposed = useDiffSessionController({ reconnectMs: 5 }).controller; return null; }
    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Probe)); });
      await act(async () => {
        sockets[0].readyState = 1;
        sockets[0].onopen?.();
        sockets[0].onmessage?.({ data: JSON.stringify({ type: "sessions-list", sessions: [makeSession({ sessionId: "sess-live" })] }) });
      });
      await act(async () => { exposed!.switchWorktree(WORKTREE_A); });
      await act(async () => { sockets[0].readyState = 3; sockets[0].onclose?.(); await new Promise((r) => setTimeout(r, 25)); });
      await act(async () => { sockets[1].readyState = 1; sockets[1].onopen?.(); });
      assert.deepEqual(sockets[1].sent, [{ type: "watch", sessionId: "sess-live" }, { type: "watch-worktree", worktreePath: WORKTREE_A.path }]);

      Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });
      function SafeProbe() { exposed = useDiffSessionController({ testWs: null }).controller; return null; }
      await act(async () => { root.render(createElement(SafeProbe)); });
      assert.equal(exposed!.getState().activeSession, null);
    } finally {
      await act(async () => { root.unmount(); });
      globalThis.window = prevWindow;
      globalThis.WebSocket = prevWs;
      if (prevStorageDesc) Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});

describe("createDiffSessionController — URL deep-link, Podman sandboxes & unavailable-file editing (#1501, #1542)", () => {
  it("opens no session by itself with ?view=sessions, until one is chosen", () => {
    const first = makeSession({ sessionId: "one", cwd: "/repo/one" });
    const second = makeSession({ sessionId: "two", cwd: "/repo/two" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      storage: createMemoryStorage({ "pidiff-session": JSON.stringify(first) }),
      locationSearch: "?view=sessions",
    });
    assert.equal(ctrl.getState().activeSession, null);
    ctrl.handleMessage({ type: "sessions-list", sessions: [first] });
    ctrl.handleMessage({ type: "session_added", session: second });
    assert.equal(ctrl.getState().activeSession, null);
    assert.equal(ctrl.getState().sessions.length, 2);
    ctrl.addCommentForm("a.ts", "additions", 1);
    ctrl.submitComment("a.ts", "additions", 1, "keep me");
    assert.equal(ctrl.publishReview(), false);
    assert.equal(ctrl.getState().comments.length, 1);
    assert.deepEqual(sent, []);

    ctrl.switchSession(second);
    ctrl.handleMessage({ type: "sessions-list", sessions: [first, second] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "two");
  });

  it("parses deep-link params, selects by session/worktree/branch over localStorage, ignores stale diff_update, and honors late peer vs manual switch", () => {
    assert.equal(parseDeepLinkParams("?other=1"), null);
    assert.deepEqual(parseDeepLinkParams("?session=42%3A%2Frepo%2Fwt-a&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa"), { session: "42:/repo/wt-a", worktree: "/repo/wt-a", branch: "feat/a" });

    const sMain = makeSession({ sessionId: "main-1", cwd: "/repo/main", branch: "main" });
    const sPeer = makeSession({ sessionId: "peer-1", cwd: "/repo/wt-a", branch: "feat/a" });
    const sent: object[] = [];
    const ctrl = createDiffSessionController({
      send: (m) => { sent.push(m); return true; },
      storage: createMemoryStorage({ "pidiff-session": JSON.stringify(sMain) }),
      locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa",
    });
    ctrl.handleMessage({ type: "sessions-list", sessions: [sMain, sPeer] });
    assert.equal(ctrl.getState().activeSession?.sessionId, "peer-1");
    assert.equal(ctrl.getState().activeWorktree?.path, "/repo/wt-a");

    // Ignores stale diff_update from /repo/main, accepts /repo/wt-a
    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "main", cwd: "/repo/main", committed: [{ name: "wrong.ts", oldContents: "", newContents: "x", status: "added" }], staged: [], unstaged: [] });
    assert.equal(ctrl.getState().diffData.files.length, 0);
    ctrl.handleMessage({ type: "diff_update", mode: "branch", branch: "feat/a", cwd: "/repo/wt-a", committed: [{ name: "peer.ts", oldContents: "", newContents: "y", status: "added" }], staged: [], unstaged: [] });
    assert.equal(ctrl.getState().diffData.files[0]?.name, "peer.ts");
    ctrl.dispose();

    // Branch-only deep-link selects owning session and matching worktree
    const branchCtrl = createDiffSessionController({ send: () => true, locationSearch: "?branch=feat%2Fa" });
    branchCtrl.handleMessage({ type: "sessions-list", sessions: [sMain] });
    assert.equal(branchCtrl.getState().activeSession?.sessionId, "main-1");
    assert.equal(branchCtrl.getState().activeWorktree?.path, "/repo/wt-a");
    branchCtrl.dispose();

    // Branch fallback & late peer arrival vs manual switch
    const sOther = makeSession({ sessionId: "other-1", cwd: "/repo/other", branch: "other", worktrees: [{ path: "/repo/other", branch: "other", head: "111", isMain: true }, WORKTREE_B] });
    const lateCtrl = createDiffSessionController({ send: () => true, locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa" });
    lateCtrl.handleMessage({ type: "sessions-list", sessions: [sOther] });
    assert.equal(lateCtrl.getState().activeSession?.sessionId, "other-1");
    lateCtrl.handleMessage({ type: "session_added", session: sPeer });
    assert.equal(lateCtrl.getState().activeSession?.sessionId, "peer-1");
    lateCtrl.dispose();

    const manualCtrl = createDiffSessionController({ send: () => true, locationSearch: "?session=peer-1&worktree=%2Frepo%2Fwt-a&branch=feat%2Fa" });
    manualCtrl.handleMessage({ type: "sessions-list", sessions: [sOther] });
    manualCtrl.switchWorktree(WORKTREE_B);
    manualCtrl.handleMessage({ type: "session_added", session: sPeer });
    assert.equal(manualCtrl.getState().activeSession?.sessionId, "other-1");
    assert.equal(manualCtrl.getState().activeWorktree?.path, WORKTREE_B.path);
    manualCtrl.dispose();
  });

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

describe("commits-list defaults & swapCommits (#1544)", () => {
  const COMMITS_3 = [
    { hash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111", short: "aaaa111", subject: "newest", date: "2026-11-28" },
    { hash: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222", short: "bbbb222", subject: "previous", date: "2026-11-27" },
    { hash: "cccc3333cccc3333cccc3333cccc3333cccc3333", short: "cccc333", subject: "oldest", date: "2026-11-26" },
  ];

  it("defaults/preserves/resets commit refs, swaps commits, and ignores stale-cwd commits-list", () => {
    const ctrl = createDiffSessionController({ send: () => true });
    ctrl.handleMessage({ type: "sessions-list", sessions: [makeSession()] });

    // No-op swap when empty
    let notifies = 0;
    ctrl.subscribe(() => { notifies += 1; });
    ctrl.swapCommits();
    assert.equal(notifies, 0);

    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });
    assert.equal(ctrl.getState().commitFrom, COMMITS_3[1].hash);
    assert.equal(ctrl.getState().commitTo, COMMITS_3[0].hash);

    ctrl.swapCommits();
    assert.equal(ctrl.getState().commitFrom, COMMITS_3[0].hash);
    assert.equal(ctrl.getState().commitTo, COMMITS_3[1].hash);

    // Preserves valid selection on refresh, resets on branch change, handles single/empty
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3 });
    assert.equal(ctrl.getState().commitFrom, COMMITS_3[0].hash);

    ctrl.handleMessage({ type: "commits-list", commits: [COMMITS_3[0]] });
    assert.equal(ctrl.getState().commitFrom, "");
    assert.equal(ctrl.getState().commitTo, COMMITS_3[0].hash);

    ctrl.handleMessage({ type: "commits-list", commits: [] });
    assert.equal(ctrl.getState().commitTo, "");

    ctrl.switchWorktree(WORKTREE_A);
    ctrl.handleMessage({ type: "commits-list", commits: COMMITS_3, cwd: "/repo/main" });
    assert.equal(ctrl.getState().commitTo, "");
    ctrl.dispose();
  });
});
