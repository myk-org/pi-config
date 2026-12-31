/**
 * `GET /sessions/:id/events` (#1019) driven in-process: rejections staying
 * plain JSON before any event-stream header, and the Origin/Host guard being
 * scoped to this endpoint.
 *
 * Socket-free (issue #1126): the handler runs against a fake request/response,
 * so nothing binds a port and no request leaves the process.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { SessionStore } from "../../src/sessions.js";
import { isAllowedStreamRequest } from "../../src/index.js";
import { createRequestHandler } from "../../src/request-handler.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";
import { invoke, type InvokeResult, type RequestHandler } from "./helpers/invoke-handler.js";
import { makeTempDir } from "./helpers/temp-dirs.js";

/** Fake loopback port for Origin/Host headers — nothing listens on it. */
const LOOPBACK = "127.0.0.1:9201";

type Emit = (event: any) => void;

/** Fixture AgentSession: no SDK, no provider — stream bookkeeping only. */
function fixtureSession() {
  return {
    subscribe: (_onEvent: Emit) => () => {},
    prompt: async () => {},
    dispose: () => {},
    abort: async () => {},
  };
}

/** A rejection must be plain JSON — an event-stream header would have committed SSE. */
function assertPlainJson(response: InvokeResult, status: number): void {
  const contentType = String(response.headers["content-type"] ?? "");
  assert.equal(response.status, status, response.body);
  assert.match(contentType, /application\/json/, `rejection must be JSON, got content-type "${contentType}"`);
  assert.ok(!contentType.includes("text/event-stream"), "no event-stream header may precede a rejection");
  assert.ok(response.json.error, "the rejection carries an error message");
}

describe("GET /sessions/:id/events (#1019) in-process", () => {
  let dir: string;
  let store: SessionStore;
  let handler: RequestHandler;
  const env = {
    offline: process.env.PI_OFFLINE,
    recording: process.env.RECORD_TRANSCRIPTS,
    transcriptsDir: process.env.PI_SIDECAR_TRANSCRIPTS_DIR,
  };

  /** In-memory session via store.create(), so POST /prompt and DELETE have a real store entry. */
  async function addSession(): Promise<string> {
    return store.create({
      provider: "test",
      model: "test",
      systemPrompt: "sse route test",
      cwd: "/tmp",
    });
  }

  before(() => {
    dir = makeTempDir("sidecar-sse-1019-");
    process.env.PI_SIDECAR_TRANSCRIPTS_DIR = dir;
    process.env.PI_OFFLINE = "1";
    delete process.env.RECORD_TRANSCRIPTS;
    store = new SessionStore({
      runtime: new InMemoryProviderRuntime({
        ready: true,
        allowAnyModel: true,
        sessionFactory: () => fixtureSession(),
      }),
    });
    handler = createRequestHandler({
      store,
      isDraining: () => false,
      getTrustBindHost: () => "127.0.0.1",
      beginRequest: () => {},
      endRequest: () => {},
    });
  });
  after(() => {
    if (env.offline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = env.offline;
    if (env.recording === undefined) delete process.env.RECORD_TRANSCRIPTS;
    else process.env.RECORD_TRANSCRIPTS = env.recording;
    if (env.transcriptsDir === undefined) delete process.env.PI_SIDECAR_TRANSCRIPTS_DIR;
    else process.env.PI_SIDECAR_TRANSCRIPTS_DIR = env.transcriptsDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects a foreign Origin or Host on the feed only, leaving /prompt unaffected", async () => {
    // Unknown session: the origin guard runs first, so a 403 proves it fired
    // and a 404 proves it did not.
    const foreignOrigin = await invoke(handler, {
      method: "GET",
      url: "/sessions/does-not-exist/events",
      headers: { origin: "https://evil.example" },
    });
    assertPlainJson(foreignOrigin, 403);

    const foreignHost = await invoke(handler, {
      method: "GET",
      url: "/sessions/does-not-exist/events",
      headers: { host: "evil.example" },
    });
    assertPlainJson(foreignHost, 403);

    const loopbackOrigin = await invoke(handler, {
      method: "GET",
      url: "/sessions/does-not-exist/events",
      headers: { origin: `http://${LOOPBACK}` },
    });
    assert.equal(loopbackOrigin.status, 404, "a same-origin request passes the guard and reaches session lookup");

    // /prompt keeps its old behaviour: the stream guard does not apply to it.
    const sessionId = await addSession();
    const prompt = await invoke(handler, {
      method: "POST",
      url: `/sessions/${sessionId}/prompt`,
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: {},
    });
    assert.equal(prompt.status, 400, `prompt must not be origin-guarded: ${prompt.body}`);
    assert.match(prompt.body, /message is required/);
    await invoke(handler, { method: "DELETE", url: `/sessions/${sessionId}` });
    assert.equal(store.count(), 0);
  });
});

describe("isAllowedStreamRequest (#1019)", () => {
  it("accepts a loopback name or an IP literal Host under a wildcard bind", () => {
    for (const bound of ["0.0.0.0", "::", "[::]"]) {
      assert.equal(isAllowedStreamRequest(undefined, "192.168.1.10:9201", bound), true, `LAN IP under ${bound}`);
      assert.equal(isAllowedStreamRequest(undefined, "localhost:9201", bound), true, `loopback Host under ${bound}`);
      assert.equal(isAllowedStreamRequest(undefined, "127.0.0.1:9201", bound), true);
      assert.equal(isAllowedStreamRequest(undefined, "[::1]:9201", bound), true);
      assert.equal(isAllowedStreamRequest("http://127.0.0.1:9201", "127.0.0.1:9201", bound), true);
    }
  });

  it("rejects a hostname Host under a wildcard bind — the rebinding hole", () => {
    for (const bound of ["0.0.0.0", "::", "[::]"])
      for (const origin of [undefined, "http://evil.com:9201"])
        assert.equal(isAllowedStreamRequest(origin, "evil.com:9201", bound), false, `Host evil.com under ${bound}, origin=${origin}`);
  });

  it("still rejects a foreign Origin under a wildcard bind — the rebinding guard", () => {
    assert.equal(isAllowedStreamRequest("https://evil.example", "127.0.0.1:8123", "0.0.0.0"), false);
    assert.equal(isAllowedStreamRequest("null", "127.0.0.1:8123", "0.0.0.0"), false);
    assert.equal(isAllowedStreamRequest("https://evil.example", "192.168.1.10:8123", "0.0.0.0"), false);
    assert.equal(isAllowedStreamRequest(undefined, "", "0.0.0.0"), false, "an unparsable Host still fails closed");
  });

  it("keeps the strict Host rule on a loopback bind", () => {
    assert.equal(isAllowedStreamRequest(undefined, "127.0.0.1:8123", "127.0.0.1"), true);
    assert.equal(isAllowedStreamRequest(undefined, "evil.example", "127.0.0.1"), false);
    assert.equal(isAllowedStreamRequest(undefined, "192.168.1.10:8123", "127.0.0.1"), false);
    assert.equal(isAllowedStreamRequest(undefined, "[::1]:8123", "::1"), true);
  });

  it("keeps the strict Host rule on a specific non-loopback bind", () => {
    assert.equal(isAllowedStreamRequest(undefined, "192.168.1.10:9201", "192.168.1.10"), true);
    assert.equal(isAllowedStreamRequest(undefined, "192.168.1.11:9201", "192.168.1.10"), false);
    assert.equal(isAllowedStreamRequest(undefined, "service.internal:9201", "service.internal"), true);
  });
});
