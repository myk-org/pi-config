/**
 * Focused single-behavior unit tests for `extensions/pidiff/pidiff.ts` lifecycle fixes (#1892):
 * - `ensureDaemonPort` `inFlightConnect` cleanup & unhandled-rejection protection
 * - `pi_ws_bind` / `PI_WS_BIND` strict precedence over legacy `pidiff_bind` + settings watcher keys
 * - `scheduleDiffChanged` timer cleanup on `session_start`/`session_shutdown` & `ctx.cwd` throw guard
 * - `startPoll()` spawn retry after initial launch failure (and respect for explicit `/pidiff stop`)
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const tmpDirs: string[] = [];
const savedEnv = {
  PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
  PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
  PI_WS_BIND: process.env.PI_WS_BIND,
  PI_PIDIFF_BIND: process.env.PI_PIDIFF_BIND,
  PI_PIDIFF_HOST: process.env.PI_PIDIFF_HOST,
  PI_PIDIFF_PORT: process.env.PI_PIDIFF_PORT,
};

function makeGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env: isolatedGitEnv() });
  return dir;
}

function createHarness() {
  const events = new EventEmitter();
  const piHandlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const pi: any = {
    on(name: string, fn: (event: any, ctx: any) => any) {
      const list = piHandlers.get(name) ?? [];
      list.push(fn);
      piHandlers.set(name, list);
    },
    registerCommand() {},
    registerTool() {},
    sendUserMessage() {},
    events: {
      on(channel: string, fn: (...args: any[]) => void) {
        events.on(channel, fn);
        return () => events.off(channel, fn);
      },
      off(channel: string, fn: (...args: any[]) => void) {
        events.off(channel, fn);
      },
      removeListener(channel: string, fn: (...args: any[]) => void) {
        events.removeListener(channel, fn);
      },
      emit(channel: string, payload?: any) {
        events.emit(channel, payload);
      },
    },
  };
  const emitPi = async (name: string, event: any, ctx?: any) => {
    for (const fn of piHandlers.get(name) ?? []) {
      await fn(event, ctx);
    }
  };
  return { pi, events, emitPi };
}

function makeTuiCtx(cwd: string) {
  return {
    mode: "tui",
    cwd,
    hasUI: true,
    ui: {
      setStatus() {},
      notify() {},
      theme: { fg: (_c: string, s: string) => s },
    },
    sessionManager: {
      getSessionFile: () => join(cwd, "session.jsonl"),
      getSessionId: () => "test-session-1",
    },
  };
}

function capturePidiffExecutor(events: EventEmitter) {
  const holder: { current: ((action: string, ctx: any) => Promise<any>) | null } = { current: null };
  events.on("daemon:register-handler", (data: any) => {
    if (data?.name === "pidiff") holder.current = data.execute;
  });
  return holder;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  for (const dir of tmpDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("registerPidiff lifecycle fixes (#1892)", () => {
  it("clears inFlightConnect after ensureDaemonPort throws so subsequent start succeeds without unhandled rejection", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    const repoDir = makeGitRepo("pidiff-inflight-");
    const settingsFile = join(repoDir, "global-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ pidiff_enable: true }));
    setGlobalSettingsPath(settingsFile);

    const { pi, events, emitPi } = createHarness();
    const ctx = makeTuiCtx(repoDir);
    const executor = capturePidiffExecutor(events);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    let spawnAttempts = 0;
    try {
      registerPidiff(pi, {
        reconnectPollIntervalMs: 60_000,
        probeHealthFn: async () => false,
        resolveSpawnPortFn: async () => {
          spawnAttempts++;
          if (spawnAttempts === 1) throw new Error("transient port probe failure");
          return 19601;
        },
        spawnServerFn: () => {},
        waitReadyFn: async () => true,
      });

      await emitPi("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(unhandled.length, 0, "fire-and-forget session_start must not emit unhandledRejection");
      assert.equal(spawnAttempts, 1);

      const startRes = await executor.current!("start", ctx);
      assert.equal(startRes.ok, true);
      assert.equal(startRes.port, 19601);
      assert.equal(spawnAttempts, 2);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await emitPi("session_shutdown", {}, ctx);
    }
  });

  it("reads pi_ws_bind strictly before legacy pidiff_bind even when pi_ws_bind is explicitly 127.0.0.1", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_WS_BIND;
    process.env.PI_PIDIFF_BIND = "0.0.0.0";
    const repoDir = makeGitRepo("pidiff-bind-precedence-");
    const settingsFile = join(repoDir, "global-settings.json");
    writeFileSync(
      settingsFile,
      JSON.stringify({ pidiff_enable: true, pi_ws_bind: "127.0.0.1", pidiff_bind: "0.0.0.0" }),
    );
    setGlobalSettingsPath(settingsFile);

    const { pi, emitPi } = createHarness();
    const ctx = makeTuiCtx(repoDir);
    const spawnedBinds: Array<string | undefined> = [];

    try {
      registerPidiff(pi, {
        reconnectPollIntervalMs: 60_000,
        probeHealthFn: async () => false,
        resolveSpawnPortFn: async () => 19602,
        spawnServerFn: (_port, _cwd, bind) => { spawnedBinds.push(bind); },
        waitReadyFn: async () => true,
      });

      await emitPi("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 40));

      assert.deepEqual(spawnedBinds, ["127.0.0.1"]);
    } finally {
      await emitPi("session_shutdown", {}, ctx);
    }
  });

  it("watches pi_ws_bind, pi_ws_port, and pidiff_port for live restarts and ignores legacy pidiff_bind", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    const repoDir = makeGitRepo("pidiff-watch-keys-");
    const settingsFile = join(repoDir, "global-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ pidiff_enable: true, pi_ws_bind: "127.0.0.1" }));
    setGlobalSettingsPath(settingsFile);

    const { pi, emitPi } = createHarness();
    const ctx = makeTuiCtx(repoDir);
    let stops = 0;
    let spawns = 0;

    try {
      registerPidiff(pi, {
        reconnectPollIntervalMs: 60_000,
        settingsDebounceMs: 0,
        restartWaitMs: 0,
        probeHealthFn: async () => true,
        resolveSpawnPortFn: async () => 19603,
        spawnServerFn: () => { spawns++; },
        stopDaemonFn: () => { stops++; },
        waitReadyFn: async () => true,
      });

      await emitPi("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(spawns, 1, "initial startup spawns pidiff once");

      // Legacy pidiff_bind must not trigger a restart.
      pi.events.emit("pi-config:settings-changed", { key: "pidiff_bind", cwd: repoDir });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(stops, 0);
      assert.equal(spawns, 1);

      // pi_ws_bind, pi_ws_port, and pidiff_port must trigger restarts.
      pi.events.emit("pi-config:settings-changed", { key: "pi_ws_bind", cwd: repoDir });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(stops, 1);
      assert.equal(spawns, 2);

      pi.events.emit("pi-config:settings-changed", { key: "pi_ws_port", cwd: repoDir });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(stops, 2);
      assert.equal(spawns, 3);

      pi.events.emit("pi-config:settings-changed", { key: "pidiff_port", cwd: repoDir });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(stops, 3);
      assert.equal(spawns, 4);
    } finally {
      await emitPi("session_shutdown", {}, ctx);
    }
  });

  it("clears pending scheduleDiffChanged timer on session_start and swallows throwing ctx.cwd in emitDiffChanged", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    const repoA = makeGitRepo("pidiff-debounce-a-");
    const repoB = makeGitRepo("pidiff-debounce-b-");
    const settingsFile = join(repoA, "global-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ pidiff_enable: false }));
    setGlobalSettingsPath(settingsFile);

    const { pi, events, emitPi } = createHarness();
    const emitted: any[] = [];
    events.on("ws-hub:emit-event", (ev) => {
      if (ev?.domain === "diff" && ev?.event === "diff.changed") emitted.push(ev);
    });

    const ctxA = makeTuiCtx(repoA);
    const ctxB = makeTuiCtx(repoB);
    const throwingCtx = {
      mode: "tui",
      get cwd(): string {
        throw new Error("stale revoked ctx");
      },
    };

    try {
      registerPidiff(pi, { reconnectPollIntervalMs: 60_000 });
      await emitPi("session_start", { reason: "startup" }, ctxA);

      // Schedule a debounced diff.changed for repoA, then immediately switch sessions via session_start.
      await emitPi("tool_result", { toolName: "write" }, ctxA);
      await emitPi("session_start", { reason: "resume" }, ctxB);

      // Wait past DIFF_NOTIFY_DEBOUNCE_MS (500ms) to confirm the stale repoA timer was cancelled.
      await new Promise((r) => setTimeout(r, 560));
      assert.equal(emitted.length, 0, "stale diffNotifyTimer must be cleared on session_start");

      // agent_end calls emitDiffChanged synchronously; a throwing ctx.cwd getter must not crash.
      await assert.doesNotReject(() => emitPi("agent_end", {}, throwingCtx));
      assert.equal(emitted.length, 0);
    } finally {
      await emitPi("session_shutdown", {}, ctxB);
    }
  });

  it("retries spawning in startPoll after initial launch failure while enabled, and stops retrying after explicit stop", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    const repoDir = makeGitRepo("pidiff-poll-retry-");
    const settingsFile = join(repoDir, "global-settings.json");
    writeFileSync(settingsFile, JSON.stringify({ pidiff_enable: true }));
    setGlobalSettingsPath(settingsFile);

    const { pi, events, emitPi } = createHarness();
    const ctx = makeTuiCtx(repoDir);
    const executor = capturePidiffExecutor(events);
    const emittedPorts: number[] = [];
    events.on("diff-viewer:port", (p: unknown) => {
      if (typeof p === "number") emittedPorts.push(p);
    });

    let waitCalls = 0;
    let spawnCalls = 0;
    try {
      registerPidiff(pi, {
        reconnectPollIntervalMs: 40,
        probeHealthFn: async () => false,
        resolveSpawnPortFn: async () => 19604,
        spawnServerFn: () => { spawnCalls++; },
        stopDaemonFn: () => {},
        waitReadyFn: async () => {
          waitCalls++;
          // First startup fails readiness; second (poll retry) succeeds.
          return waitCalls >= 2;
        },
      });

      await emitPi("session_start", { reason: "startup" }, ctx);
      for (let i = 0; i < 30 && emittedPorts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }

      assert.equal(spawnCalls, 2);
      assert.deepEqual(emittedPorts, [19604]);

      // Explicit stop must suppress further poll auto-spawns.
      await executor.current!("stop", ctx);
      const spawnsAfterStop = spawnCalls;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(spawnCalls, spawnsAfterStop);
    } finally {
      await emitPi("session_shutdown", {}, ctx);
    }
  });
});
