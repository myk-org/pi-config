import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { bindSidecarListenExit, startSidecar } from "../../src/index.js";
import type { SidecarStopResult } from "../../src/index.js";
import {
  ensureSidecarPortEnv,
  resolveSidecarListenPort,
} from "../../src/sidecar-port.js";

async function occupyListenPort(): Promise<{ port: number; close: () => Promise<void> }> {
  const blocker = createServer();
  await new Promise<void>((resolve, reject) => {
    blocker.once("error", reject);
    blocker.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = blocker.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    close: () => new Promise((resolve) => blocker.close(() => resolve())),
  };
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start >= timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("sidecar listen port env (#768 MCP)", () => {
  let inheritedSidecarPort: string | undefined;

  beforeEach(() => {
    inheritedSidecarPort = process.env.SIDECAR_PORT;
  });

  afterEach(() => {
    if (inheritedSidecarPort === undefined) delete process.env.SIDECAR_PORT;
    else process.env.SIDECAR_PORT = inheritedSidecarPort;
  });

  it("ensureSidecarPortEnv is concurrent-safe and idempotent on release", () => {
    // An active stamp is ignored by port resolution so concurrent starts collide-free.
    const env: NodeJS.ProcessEnv = {};
    const release = ensureSidecarPortEnv(9200, env);
    assert.equal(resolveSidecarListenPort(undefined, env), 9100);
    release();

    // Nested stamps keep the marker until the last release.
    const shared: NodeJS.ProcessEnv = { SIDECAR_PORT: "9100" };
    const first = ensureSidecarPortEnv(9200, shared);
    const second = ensureSidecarPortEnv(9300, shared);
    assert.equal(shared.SIDECAR_PORT, "9300");
    first();
    assert.equal(shared.SIDECAR_PORT, "9300");
    second();
    assert.equal(shared.SIDECAR_PORT, "9100");

    // Double release is a no-op.
    const fresh: NodeJS.ProcessEnv = {};
    const double = ensureSidecarPortEnv(9200, fresh);
    double();
    double();
    assert.equal("SIDECAR_PORT" in fresh, false);
  });

  it("startSidecar ready rejects (EADDRINUSE) and releases SIDECAR_PORT when listen fails", async () => {
    const blocker = await occupyListenPort();
    assert.ok(blocker.port > 0);
    const prev = process.env.SIDECAR_PORT;
    delete process.env.SIDECAR_PORT;
    try {
      const handle = startSidecar({ port: blocker.port, host: "127.0.0.1" });
      handle.ready.catch(() => {});
      await waitUntil(() => !("SIDECAR_PORT" in process.env));
      await assert.rejects(
        () => handle.ready,
        (err: NodeJS.ErrnoException) => err.code === "EADDRINUSE",
      );
      await handle.close();
    } finally {
      await blocker.close();
      if (prev === undefined) delete process.env.SIDECAR_PORT;
      else process.env.SIDECAR_PORT = prev;
    }
  });

  it("bindSidecarListenExit exits 1 when ready rejects or stopped is fatal", async () => {
    for (const trigger of ["ready-reject", "stopped-fatal"] as const) {
      let rejectReady!: (err: Error) => void;
      let resolveStopped!: (result: SidecarStopResult) => void;
      const handle = {
        close: async () => {},
        ready: new Promise<void>((_, reject) => {
          rejectReady = reject;
        }),
        stopped: new Promise<SidecarStopResult>((resolve) => {
          resolveStopped = resolve;
        }),
      };
      let exitCode: number | undefined;
      bindSidecarListenExit(handle, (code) => {
        exitCode = code;
      });
      if (trigger === "ready-reject") {
        rejectReady(Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" }));
        await Promise.resolve();
      } else {
        resolveStopped({ reason: "server_error", fatal: true });
        await Promise.resolve();
        await Promise.resolve();
      }
      assert.equal(exitCode, 1);
    }
  });
});
