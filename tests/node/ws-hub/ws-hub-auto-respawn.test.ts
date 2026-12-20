/**
 * Focused regression tests for `extensions/ws-hub/index.ts` mid-session auto-respawn (#1889):
 * - Interactive host sessions respawn a dead `pi-ws-server` after unexpected disconnect.
 * - Explicit `/pi-ws stop` suppresses auto-respawn completely.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  matchesPiWsServerCmdline,
  registerWsHub,
  stopPiWsProcess,
} from "../../../extensions/ws-hub/index.ts";
import { killDaemon } from "../../../extensions/shared/daemon-manager.ts";
import {
  publishedWsHubClient,
  resetSessionBridge,
} from "../../../extensions/shared/session-bridge.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { makeTempDir } from "../helpers/temp-dirs.ts";

const servers: PiWsServerHandle[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const s of servers.splice(0).reverse()) await s.stop().catch(() => {});
  resetSessionBridge({ all: true });
});

async function waitUntil(pred: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function createFakePi() {
  const handlers = new Map<string, (...args: any[]) => any>();
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> | void }>();
  return {
    handlers,
    commands,
    on: (ev: string, fn: (...args: any[]) => any) => handlers.set(ev, fn),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: () => {},
    sendMessage: () => {},
    events: { on: () => () => {}, emit: () => {} },
  };
}

function withSavedEnv(overrides: Record<string, string | undefined>): () => void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

describe("extensions/ws-hub mid-session auto-respawn (#1889)", () => {
  it("respawns pi-ws-server after unexpected disconnect", async () => {
    const dir = makeTempDir("ws-hub-respawn-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const first = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(first);
    const port = first.port;

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: String(port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnCount = 0;
    let respawned: PiWsServerHandle | null = null;
    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 60,
      respawnCooldownMs: 250,
      startupWaitSeconds: 3,
      spawnDaemonFn: () => {
        spawnCount++;
        void startPiWsServer({ port, bind: "127.0.0.1", lockfilePath }).then((srv) => {
          respawned = srv;
          servers.push(srv);
        });
      },
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-1" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await waitUntil(() => first.hub.getPeerCount() >= 1, 3_000, "initial peer connect");

    // Simulate mid-session daemon crash.
    await first.stop();
    await waitUntil(() => spawnCount === 1 && Boolean(respawned && respawned.hub.getPeerCount() >= 1), 4_000, "auto-respawn & peer reconnect");
    assert.equal(spawnCount, 1);
  });

  it("does NOT auto-respawn after explicit /pi-ws stop", async () => {
    const dir = makeTempDir("ws-hub-user-stop-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const srv = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(srv);
    const port = srv.port;

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: String(port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnCount = 0;
    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 50,
      respawnCooldownMs: 200,
      startupWaitSeconds: 2,
      stopProcessFn: () => false,
      spawnDaemonFn: () => {
        spawnCount++;
      },
      stopProcessFn: () => false,
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-stop" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await waitUntil(() => srv.hub.getPeerCount() >= 1, 3_000, "initial peer connect");

    // Stop server manually first so stopPiWsProcess doesn't SIGTERM our own test process pid in lockfile!
    await srv.stop();
    await pi.commands.get("pi-ws")?.handler("stop", ctx);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(spawnCount, 0);
  });

  it("suppresses sibling session auto-respawn while stop marker exists", async () => {
    const dir = makeTempDir("ws-hub-cross-session-stop-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const stoppedMarkerPath = `${lockfilePath}.stopped`;
    const first = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(first);
    const port = first.port;

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: String(port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnCountA = 0;
    let spawnCountB = 0;
    const piA = createFakePi();
    const piB = createFakePi();

    registerWsHub(piA as any, {
      respawnProbeDelayMs: 40,
      respawnCooldownMs: 200,
      startupWaitSeconds: 3,
      spawnDaemonFn: () => {
        spawnCountA++;
      },
      stopProcessFn: () => false,
    });
    registerWsHub(piB as any, {
      respawnProbeDelayMs: 40,
      respawnCooldownMs: 200,
      startupWaitSeconds: 3,
      spawnDaemonFn: () => {
        spawnCountB++;
      },
      stopProcessFn: () => false,
    });

    const ctxA = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-a" },
    };
    const ctxB = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-b" },
    };
    cleanups.push(() => piA.handlers.get("session_shutdown")?.());
    cleanups.push(() => piB.handlers.get("session_shutdown")?.());

    await piA.handlers.get("session_start")?.({ reason: "startup" }, ctxA);
    await piB.handlers.get("session_start")?.({ reason: "startup" }, ctxB);
    await waitUntil(() => first.hub.getPeerCount() >= 2, 3_000, "both sibling peers connected");

    await first.stop();
    await piA.commands.get("pi-ws")?.handler("stop", ctxA);
    assert.equal(fs.existsSync(stoppedMarkerPath), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(stoppedMarkerPath).mode & 0o777, 0o600);
    }

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(spawnCountA, 0);
    assert.equal(spawnCountB, 0);
  });

  it("clears stale stop marker when startPiWsServer starts directly", async () => {
    const dir = makeTempDir("ws-hub-stale-marker-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const stoppedMarkerPath = `${lockfilePath}.stopped`;
    fs.writeFileSync(stoppedMarkerPath, JSON.stringify({ stoppedAt: new Date().toISOString(), pid: 1 }), { mode: 0o600 });

    const manualSrv = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(manualSrv);
    assert.equal(fs.existsSync(stoppedMarkerPath), false);
  });

  it("does NOT spawn pi-ws-server on session_start when stop marker exists", async () => {
    const dir = makeTempDir("ws-hub-start-suppressed-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const stoppedMarkerPath = `${lockfilePath}.stopped`;
    fs.writeFileSync(stoppedMarkerPath, JSON.stringify({ stoppedAt: new Date().toISOString(), pid: 1 }), { mode: 0o600 });

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: "1",
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnCount = 0;
    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 40,
      respawnCooldownMs: 200,
      startupWaitSeconds: 2,
      probeHealthFn: async () => null,
      spawnDaemonFn: () => {
        spawnCount++;
      },
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-suppressed-start" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(spawnCount, 0);
    assert.equal(fs.existsSync(stoppedMarkerPath), true);
  });

  it("spawns pi-ws-server on explicit /pi-ws start despite existing stop marker", async () => {
    const dir = makeTempDir("ws-hub-explicit-start-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const stoppedMarkerPath = `${lockfilePath}.stopped`;
    const probeSrv = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    const port = probeSrv.port;
    await probeSrv.stop();

    fs.writeFileSync(stoppedMarkerPath, JSON.stringify({ stoppedAt: new Date().toISOString(), pid: 1 }), { mode: 0o600 });

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: String(port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnCount = 0;
    let started: PiWsServerHandle | null = null;
    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 40,
      respawnCooldownMs: 200,
      startupWaitSeconds: 3,
      spawnDaemonFn: () => {
        spawnCount++;
        void startPiWsServer({ port, bind: "127.0.0.1", lockfilePath }).then((srv) => {
          started = srv;
          servers.push(srv);
        });
      },
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-explicit-start" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.commands.get("pi-ws")?.handler("start", ctx);
    await waitUntil(() => Boolean(started && started.hub.getPeerCount() >= 1), 3_000, "peer connect after /pi-ws start");

    assert.equal(fs.existsSync(stoppedMarkerPath), false);
    assert.equal(spawnCount, 1);
  });

  it("stopPiWsProcess never signals an unverified unrelated PID", () => {
    const dir = makeTempDir("ws-hub-pid-verify-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: 999999, port: 19192 }), "utf8");

    cleanups.push(
      withSavedEnv({
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_WS_LOCKFILE: lockfilePath,
      }),
    );

    const killed: number[] = [];
    let fallbackCalled = false;
    const stopped = stopPiWsProcess(lockfilePath, 999999, {
      isLocalPid: () => false,
      killPid: (pid) => { killed.push(pid); },
      killFallback: () => { fallbackCalled = true; },
    });

    assert.equal(stopped, false);
    assert.deepEqual(killed, []);
    assert.equal(fallbackCalled, false);
    assert.equal(matchesPiWsServerCmdline(["node", "/app/scripts/pi-ws-server.ts", "--port", "19192"]), true);
    assert.equal(matchesPiWsServerCmdline(["vim", "/app/scripts/pi-ws-server.ts"]), false);
    assert.equal(matchesPiWsServerCmdline(["sleep", "60"]), false);
  });

  it("stopPiWsProcess skips local kill when PI_WS_URL targets a remote host", () => {
    const dir = makeTempDir("ws-hub-remote-stop-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    fs.writeFileSync(lockfilePath, JSON.stringify({ pid: 424242, port: 19192 }), "utf8");

    cleanups.push(
      withSavedEnv({
        PI_WS_URL: "ws://10.20.30.40:19192",
        PI_WS_HOST: undefined,
        PI_WS_LOCKFILE: lockfilePath,
      }),
    );

    const killed: number[] = [];
    let fallbackCalled = false;
    const stopped = stopPiWsProcess(lockfilePath, 424242, {
      isLocalPid: () => true,
      killPid: (pid) => { killed.push(pid); },
      killFallback: () => { fallbackCalled = true; },
    });

    assert.equal(stopped, false);
    assert.deepEqual(killed, []);
    assert.equal(fallbackCalled, false);
  });

  it("retains explicit remote PI_WS_URL without local fallback or spawn on health failure", async () => {
    const dir = makeTempDir("ws-hub-remote-outage-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const localSrv = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(localSrv);

    cleanups.push(
      withSavedEnv({
        PI_WS_URL: "ws://192.0.2.99:19999",
        PI_WS_HOST: undefined,
        PI_WS_PORT: String(localSrv.port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    const probed: Array<{ host: string | undefined; port: number }> = [];
    let spawnCount = 0;
    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 40,
      respawnCooldownMs: 200,
      startupWaitSeconds: 2,
      probeHealthFn: async (port, host) => {
        probed.push({ host, port });
        return null;
      },
      spawnDaemonFn: () => {
        spawnCount++;
      },
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "remote-outage-session" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);

    assert.deepEqual(probed, [{ host: "192.0.2.99", port: 19999 }]);
    assert.equal(spawnCount, 0);
    assert.equal(localSrv.hub.getPeerCount(), 0);
    assert.ok(publishedWsHubClient("remote-outage-session"));
  });

  it("stops newly spawned daemon when /pi-ws stop runs during in-flight auto-respawn", async () => {
    const dir = makeTempDir("ws-hub-stop-race-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");
    const first = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath });
    servers.push(first);
    const port = first.port;

    cleanups.push(
      withSavedEnv({
        PI_WS_PORT: String(port),
        PI_WS_LOCKFILE: lockfilePath,
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_SUBAGENT_CHILD: undefined,
        PI_ONESHOT: undefined,
        PI_COMS_SUPERVISED_PEER: undefined,
      }),
    );

    let spawnEntered = false;
    let allowRespawnHealth = false;
    const stoppedPids: Array<number | null> = [];

    const pi = createFakePi();
    registerWsHub(pi as any, {
      respawnProbeDelayMs: 30,
      respawnCooldownMs: 100,
      startupWaitSeconds: 3,
      probeHealthFn: async (p, host) => {
        if (allowRespawnHealth) {
          return {
            ok: true,
            status: "ok",
            port: p,
            bind: host || "127.0.0.1",
            pid: 55555,
            sessions: 0,
            peers: 0,
            clients: 0,
            domains: ["session"],
            protocolVersion: 1,
          };
        }
        return first.hub.getPeerCount() >= 0 && fs.existsSync(lockfilePath)
          ? {
              ok: true,
              status: "ok",
              port: first.port,
              bind: first.bind,
              pid: process.pid,
              sessions: 0,
              peers: first.hub.getPeerCount(),
              clients: 0,
              domains: ["session"],
              protocolVersion: 1,
            }
          : null;
      },
      spawnDaemonFn: () => {
        spawnEntered = true;
      },
      stopProcessFn: (_lockPath, pid) => {
        stoppedPids.push(pid);
        return true;
      },
    });

    const ctx = {
      cwd: dir,
      hasUI: true,
      mode: "tui",
      ui: { notify: () => {} },
      sessionManager: { getSessionId: () => "host-tui-race" },
    };
    cleanups.push(() => pi.handlers.get("session_shutdown")?.());

    await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
    await waitUntil(() => first.hub.getPeerCount() >= 1, 3_000, "initial peer connect");

    // Crash server to trigger in-flight auto-respawn.
    await first.stop();
    await waitUntil(() => spawnEntered, 3_000, "auto-respawn entered");

    // Issue `/pi-ws stop` while spawnAndWaitForDaemon is still polling health.
    await pi.commands.get("pi-ws")?.handler("stop", ctx);
    allowRespawnHealth = true;

    await waitUntil(() => stoppedPids.includes(55555), 3_000, "in-flight respawned daemon stopped");
    assert.ok(stoppedPids.includes(55555));
  });

  it("stopPiWsProcess returns false for a custom lockfile when no PID candidates exist", () => {
    const dir = makeTempDir("ws-hub-custom-lock-");
    const lockfilePath = path.join(dir, "pi-ws-server.lock");

    cleanups.push(
      withSavedEnv({
        PI_WS_URL: undefined,
        PI_WS_HOST: undefined,
        PI_WS_LOCKFILE: undefined,
      }),
    );

    let fallbackCalled = false;
    const stopped = stopPiWsProcess(lockfilePath, null, {
      killFallback: () => {
        fallbackCalled = true;
      },
    });

    assert.equal(stopped, false);
    assert.equal(fallbackCalled, false);
  });

  it("killDaemon is a no-op under NODE_TEST_CONTEXT", () => {
    const logs: string[] = [];
    let execCalled = false;
    killDaemon(
      "scripts/pi-ws-server.ts",
      (msg) => logs.push(msg),
      {
        env: { NODE_TEST_CONTEXT: "child-v8" },
        exec: () => {
          execCalled = true;
        },
      },
    );

    assert.equal(execCalled, false);
    assert.ok(logs.some((m) => m.includes("kill_daemon_skipped_in_test_context")));
  });

  it("killDaemon is a no-op when PI_TEST_ISOLATED is 1", () => {
    const logs: string[] = [];
    let execCalled = false;
    killDaemon(
      "scripts/pi-ws-server.ts",
      (msg) => logs.push(msg),
      {
        env: { PI_TEST_ISOLATED: "1" },
        exec: () => {
          execCalled = true;
        },
      },
    );

    assert.equal(execCalled, false);
    assert.ok(logs.some((m) => m.includes("kill_daemon_skipped_in_test_context")));
  });
});
