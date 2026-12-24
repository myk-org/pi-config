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
import { clearCacheMissState, storeCacheResult } from "../../../extensions/shared/cache-miss.ts";
import { getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.ts";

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

async function setupStreamingSession(): Promise<{
  hub: PiWsServerHandle;
  emit: (event: string, payload: any, ctx: any) => Promise<void>;
  ctx: any;
  entries: any[];
}> {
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
  return { hub, emit, ctx, entries };
}

describe("pi session usage streaming", () => {
  it("syncs prior entries once on session_start", async () => {
    const { hub, emit, ctx } = await setupStreamingSession();
    await waitFor(() => {
      const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
      return payload.totals.turns === 2;
    });

    await emit("session_start", { reason: "resume" }, ctx);
    await new Promise((r) => setTimeout(r, 200));
    const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
    assert.equal(payload.totals.turns, 2);
    assert.equal(payload.totals.cost_usd, 0.11);
    assert.equal(payload.projects[0].sessions[0].session_name, "Streaming Session");
    assert.equal(payload.kinds.find((k: any) => k.kind === "decision")?.turns, 1);

    await emit("session_shutdown", {}, ctx);
  });

  /** A cached turn, then `before`, then a turn whose repeated input was not cached. */
  async function missCause(opts: { tool?: string; text?: string; before?: string; persistLate?: boolean }): Promise<unknown> {
    clearCacheMissState();
    const { hub, emit, ctx, entries } = await setupStreamingSession();
    const turn = async (id: string, payload: object, usage: object) => {
      await emit("before_provider_request", { payload }, ctx);
      const message = { role: "assistant", provider: "anthropic", model: "claude-live", timestamp: Date.now(), usage, content: [] };
      const persist = () => entries.push({ type: "message", id, message });
      if (!opts.persistLate) persist();
      await emit("message_end", { message }, ctx);
      if (!opts.persistLate) return;
      persist();
      await emit("turn_end", { message, messageEntryId: id }, ctx);
    };
    const payload = (tool: string, text: string) => ({ system: "s", tools: [{ name: tool }], messages: [{ role: "user", content: text }] });
    await turn("cache-1", payload("read", "hi"), { input: 10, cacheRead: 20_000 });
    if (opts.before) await emit(opts.before, {}, ctx);
    await turn("cache-2", payload(opts.tool ?? "read", opts.text ?? "hi"), { input: 20_010, cacheRead: 0 });
    const misses = () => (hub.usageHandler.queryUsage({ period: "all" }) as any).cache_misses;
    await waitFor(() => misses().judged === 1);
    await emit("session_shutdown", {}, ctx);
    return misses().causes[0]?.cause;
  }

  it("records why a turn missed the prompt cache", async () => {
    assert.equal(await missCause({ tool: "write" }), "tools");
  });

  it("records the cause when Pi stores the message after message_end", async () => {
    assert.equal(await missCause({ tool: "write", persistLate: true }), "tools");
  });

  it("names compaction as the cause", async () => {
    assert.equal(await missCause({ text: "summary", before: "session_compact" }), "compaction");
  });

  it("names a branch switch as the cause", async () => {
    assert.equal(await missCause({ text: "other", before: "session_tree" }), "branch");
  });

  it("keeps a result that was not sent before a reload", async () => {
    clearCacheMissState();
    storeCacheResult("sess-stream-1", "entry-old", "tools");
    const { hub, emit, ctx } = await setupStreamingSession();
    const misses = () => (hub.usageHandler.queryUsage({ period: "all" }) as any).cache_misses;
    await waitFor(() => misses().judged === 1);
    await emit("session_shutdown", {}, ctx);
    assert.equal(misses().causes[0].cause, "tools");
  });

  it("logs a cache tracking failure without disturbing the request", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "usage-stream-home-"));
    tmpDirs.push(home);
    withSavedEnv({ HOME: undefined });
    process.env.HOME = home;
    setGlobalSessionId("cache-tracking-failure");
    const { emit, ctx } = await setupStreamingSession();
    const payload = { get messages(): never { throw new Error("broken payload"); } };
    await emit("before_provider_request", { payload }, ctx);
    const log = fs.readFileSync(getPiLogPath("ws-hub")!, "utf-8");
    await emit("session_shutdown", {}, ctx);
    assert.match(log, /pi_ws_cache_tracking_failed.*broken payload/);
  });

  it("emits usage.record on message_end", async () => {
    const { hub, emit, ctx, entries } = await setupStreamingSession();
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
    const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
    assert.equal(payload.totals.cost_usd, 0.61);
    assert.equal(payload.projects[0].sessions[0].session_name, "Streaming Session");

    await emit("session_shutdown", {}, ctx);
  });
  it("counts identical assistant entries by their distinct session entry ids", async () => {
    const { hub, emit, ctx, entries } = await setupStreamingSession();
    await waitFor(() => {
      const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
      return payload.totals.turns === 2;
    });

    const identicalMessage = {
      role: "assistant",
      provider: "anthropic",
      model: "claude-same",
      timestamp: Date.parse("2026-05-01T11:00:00.000Z"),
      usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0.02 } },
      content: [{ type: "text", text: "identical" }],
    };
    entries.push(
      { type: "message", id: "dup-1", timestamp: "2026-05-01T11:00:00.000Z", message: identicalMessage },
      { type: "message", id: "dup-2", timestamp: "2026-05-01T11:00:00.000Z", message: identicalMessage },
    );
    await emit("session_start", { reason: "resume" }, ctx);
    await waitFor(() => {
      const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
      return payload.totals.turns === 4;
    });
    const payload = hub.usageHandler.queryUsage({ period: "all" }) as any;
    assert.equal(payload.totals.turns, 4);
    assert.equal(payload.totals.cost_usd, 0.15);

    await emit("session_shutdown", {}, ctx);
  });

});
