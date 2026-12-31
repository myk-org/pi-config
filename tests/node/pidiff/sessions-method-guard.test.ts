import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findOwningSession } from "../../../scripts/pidiff-server.ts";

describe("pidiff session that owns a worktree", () => {
  const entry = (sessionId: string, cwd: string, worktrees: string[] = [cwd], machine?: string) => ({
    session: { sessionId, cwd, branch: "main", repo: "project", worktrees: [], ...(machine ? { machine } : {}) },
    ownWorktrees: worktrees.map((path) => ({ path, branch: "main", head: "", isMain: path === cwd })),
  });
  const owner = (entries: ReturnType<typeof entry>[], path: string, preferred?: string) =>
    findOwningSession(entries, path, preferred)?.session.sessionId;

  it("prefers the watched session, then sessions on its machine", () => {
    const root = "/srv/dev/project";
    const tree = `${root}/.worktrees/a`;
    const entries = [entry("first", root), entry("remote", tree, [tree], "build-host"), entry("second", root, [root, tree])];
    assert.equal(owner(entries, root, "second"), "second", "two sessions in one folder");
    assert.equal(owner(entries, tree, "second"), "second", "same path on another machine");
    assert.equal(owner([...entries, entry("worker", tree)], tree, "second"), "worker", "the session running in the worktree");
    assert.equal(owner(entries, "/srv/dev/other", "second"), "second");
    assert.equal(owner(entries, tree), "remote");
    assert.equal(owner(entries, "/srv/dev/other"), undefined);
  });
});
