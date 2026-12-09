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

  it("resolveSidecarListenPort resolves valid ports (options, explicit 0, env)", () => {
    assert.equal(resolveSidecarListenPort(9200, { SIDECAR_PORT: "9100" }), 9200);
    assert.equal(resolveSidecarListenPort(0, { SIDECAR_PORT: "9100" }), 0);
    assert.equal(resolveSidecarListenPort(undefined, { SIDECAR_PORT: "9300" }), 9300);
    assert.equal(resolveSidecarListenPort(undefined, {}), 9100);
  });

  it("resolveSidecarListenPort falls back to 9100 for malformed/out-of-range values", () => {
    const fallbacks: Array<[number | undefined, NodeJS.ProcessEnv]> = [
      [undefined, { SIDECAR_PORT: "abc" }],
      [undefined, { SIDECAR_PORT: "0" }],
      [undefined, { SIDECAR_PORT: "-5" }],
      [-1, {}],
      [Number.NaN, {}],
      [Number.POSITIVE_INFINITY, {}],
      [70000, {}],
    ];
    for (const [optionsPort, env] of fallbacks) {
      assert.equal(resolveSidecarListenPort(optionsPort, env), 9100);
    }
  });

  it("ensureSidecarPortEnv stamps SIDECAR_PORT and restores the inherited value on release", () => {
    const cases: Array<{ port: number; env: NodeJS.ProcessEnv; stamped: string }> = [
      { port: 9200, env: {}, stamped: "9200" },
      { port: 9100, env: {}, stamped: "9100" },
      { port: 0, env: {}, stamped: "0" },
    ];
    for (const { port, env, stamped } of cases) {
      const release = ensureSidecarPortEnv(port, env);
      assert.equal(env.SIDECAR_PORT, stamped);
      release();
      assert.equal("SIDECAR_PORT" in env, false);
    }
    const inherited = { SIDECAR_PORT: "9100" };
    const release = ensureSidecarPortEnv(9200, inherited);
    assert.equal(inherited.SIDECAR_PORT, "9200");
    release();
    assert.equal(inherited.SIDECAR_PORT, "9100");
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

  it("startSidecar close restores inherited SIDECAR_PORT", async () => {
    const prev = process.env.SIDECAR_PORT;
    process.env.SIDECAR_PORT = "9100";
    try {
      const handle = startSidecar({ port: 0, host: "127.0.0.1" });
      assert.equal(process.env.SIDECAR_PORT, "0");
      await handle.ready;
      await handle.close();
      assert.equal(process.env.SIDECAR_PORT, "9100");
    } finally {
      if (prev === undefined) delete process.env.SIDECAR_PORT;
      else process.env.SIDECAR_PORT = prev;
    }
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

  it("bindSidecarListenExit exits once for overlapping fatal signals", async () => {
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
    let exitCount = 0;
    bindSidecarListenExit(handle, () => {
      exitCount += 1;
    });
    const err = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
    rejectReady(err);
    await Promise.resolve();
    resolveStopped({ reason: "listen_error", fatal: true });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(exitCount, 1);
  });

  it("startSidecar close before listen settles ready", async () => {
    let enteredListen = false;
    let releaseListen!: () => void;
    const holdListen = new Promise<void>((resolve) => {
      releaseListen = resolve;
    });
    const handle = startSidecar({
      port: 0,
      host: "127.0.0.1",
      beforeListenReady: async () => {
        enteredListen = true;
        await holdListen;
      },
    });
    try {
      await waitUntil(() => enteredListen);
      const closing = handle.close();
      await handle.ready;
      await closing;
    } finally {
      releaseListen();
      await handle.close();
    }
  });

  it("startSidecar ready settles when beforeListenReady rejects", async () => {
    const handle = startSidecar({
      port: 0,
      host: "127.0.0.1",
      beforeListenReady: async () => {
        throw new Error("hold failed");
      },
    });
    try {
      await handle.ready;
    } finally {
      await handle.close();
    }
  });
});
