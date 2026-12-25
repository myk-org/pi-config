/**
 * pidiff-server /api/sessions must be strictly GET-only: non-GET methods fail
 * closed with HTTP 405 + `Allow: GET`, matching pidash and the documented
 * daemon API policy (scripts/pidash-api.ts).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { findOwningSession, startPidiffServer } from "../../../scripts/pidiff-server.ts";

describe("pidiff /api/sessions method guard", () => {
  let server: Awaited<ReturnType<typeof startPidiffServer>>;

  beforeEach(async () => {
    server = await startPidiffServer({ port: 0, bind: "127.0.0.1" });
  });

  afterEach(async () => {
    await server.stop();
  });

  it("responds 405 with Allow GET to POST on /api/sessions", async () => {
    const post = await fetch(`http://127.0.0.1:${server.port}/api/sessions`, { method: "POST" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
  });

  it("serves GET /api/sessions with an empty JSON array", async () => {
    const get = await fetch(`http://127.0.0.1:${server.port}/api/sessions`);
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), []);
  });

  it("answers 400 to a request target that is not a URL and keeps running", async () => {
    assert.equal((await fetch(`http://127.0.0.1:${server.port}//`)).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/health`)).status, 200);
  });
});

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
