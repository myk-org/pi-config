/**
 * Session-side usage streaming into `pi-ws-server` (extensions/ws-hub/index.ts).
 *
 * Verifies that a connected Pi session emits `usage.record` on `message_end`
 * and a bounded idempotent `usage.sync_batch` on connect/session switch, with
 * `(sessionId, entryId)` dedupe shared by live and replayed entries.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";

const servers: PiWsServerHandle[] = [];
const tmpDirs: string[] = [];
const envCleanups: Array<() => void> = [];

function withSavedEnv(overrides: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(overrides)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  envCleanups.push(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function createFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const bus = new Map<string, Array<(data: unknown) => void>>();
  const pi: any = {
    on(event: string, fn: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    registerTool() {},
    registerFlag() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    getActiveTools: () => [],
    setActiveTools() {},
    sendMessage() {},
    sendUserMessage() {},
    events: {
      on(ev: string, fn: (data: unknown) => void) {
        const list = bus.get(ev) ?? [];
        list.push(fn);
        bus.set(ev, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx !== -1) list.splice(idx, 1);
        };
      },
      emit(ev: string, data: unknown) {
        for (const fn of bus.get(ev) ?? []) fn(data);
      },
    },
  };
  return {
    pi,
    async emit(event: string, payload: any, ctx: any) {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

afterEach(async () => {
  for (const fn of envCleanups.splice(0).reverse()) fn();
  for (const server of servers.splice(0)) {
    try {
      await server.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("pi session usage streaming", () => {
  it("emits usage.record on message_end and syncs prior entries once on session_start", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "usage-stream-"));
    tmpDirs.push(tmp);
    const dbPath = path.join(tmp, "usage.db");
    const hub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null, usageDbPath: dbPath });
    servers.push(hub);

    const entries: any[] = [
      {
        type: "message",
        id: "entry-old",
        timestamp: "2026-05-01T09:00:00.000Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-old",
          timestamp: Date.parse("2026-05-01T09:00:00.000Z"),
          usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, totalTokens: 16, cost: { total: 0.1 } },
          content: [],
        },
      },
      {
        type: "usage",
        id: "usage-decision-1",
        timestamp: "2026-05-01T09:01:00.000Z",
        kind: "decision",
        provider: "google",
        model: "gemini-decision",
        usage: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.01 } },
      },
    ];

    const { pi, emit } = createFakePi();
    withSavedEnv({
      PI_WS_URL: `ws://127.0.0.1:${hub.port}/ws/peer`,
      PI_SUBAGENT_CHILD: undefined,
      PI_ONESHOT: undefined,
      PI_COMS_SUPERVISED_PEER: undefined,
      PI_COMS_SUPERVISED: undefined,
      PI_PODMAN_PEER: undefined,
      PI_COMS_CONTAINER_NAME: undefined,
      PI_PEER_CNAME: undefined,
    });
    registerWsHub(pi, { stopProcessFn: () => false });

    const ctx = {
      cwd: "/workspace/alpha",
      hasUI: true,
      mode: "tui",
      isIdle: () => true,
      model: { provider: "anthropic", id: "claude-live" },
      sessionManager: {
        getSessionId: () => "sess-stream-1",
        getSessionName: () => "Streaming Session",
        getEntries: () => entries,
      },
    };
    await emit("session_start", { reason: "startup" }, ctx);
    await waitFor(() => hub.hub.getPeerSessionIds().includes("sess-stream-1"));
    await waitFor(() => {
      const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
      return payload.totals.turns === 2;
    });

    const liveMessage = {
      role: "assistant",
      provider: "anthropic",
      model: "claude-live",
      timestamp: Date.parse("2026-05-01T10:00:00.000Z"),
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.5 } },
      content: [],
    };
    entries.push({ type: "message", id: "entry-live", timestamp: "2026-05-01T10:00:00.000Z", message: liveMessage });
    await emit("message_end", { message: liveMessage }, ctx);
    await waitFor(() => {
      const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
      return payload.totals.turns === 3;
    });

    // Re-running session_start (reconnect/replay) must not re-count the live turn.
    await emit("session_start", { reason: "resume" }, ctx);
    await new Promise((r) => setTimeout(r, 200));
    const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
    assert.equal(payload.totals.turns, 3);
    assert.equal(payload.totals.cost_usd, 0.61);
    assert.equal(payload.projects[0].sessions[0].session_name, "Streaming Session");
    assert.equal(payload.kinds.find((k: any) => k.kind === "decision")?.turns, 1);

    await emit("session_shutdown", {}, ctx);
  });
});
