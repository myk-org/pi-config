/**
 * pidiff-server /api/sessions must be strictly GET-only: non-GET methods fail
 * closed with HTTP 405 + `Allow: GET`, matching pidash and the documented
 * daemon API policy (scripts/pidash-api.ts).
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startPidiffServer } from "../../../scripts/pidiff-server.ts";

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
});
