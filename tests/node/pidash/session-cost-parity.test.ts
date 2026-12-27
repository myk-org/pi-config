/**
 * #1769 — Focused unit tests for PiDash live cumulative session cost parity:
 * - Shared `scanSessionUsage` helper & TUI footer `$X.XXX` parity
 * - `pidash.ts` `sessionCostUsd` + `sessionUsageTotals` emission across connect/register,
 *   `replaySessionHistory`, `turn_end`, `agent_end`, `session_tree`, `session_compact`,
 *   `appendSessionUsage` (`pidash:usage-recorded`), and `session_switch`
 * - Daemon session state (`registerPidashSession`, `updatePidashSession`, `buildSessionUpdatedBroadcast`)
 *   and loopback `/api/sessions` + `/api/status` exposure
 * - PiDash UI rendering (`InfoBar` desktop + mobile, `SessionSidebar`, `mergeSessionUpdate`)
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { WebSocketServer } from "ws";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { createTwoLineFooterFactory } from "../../../extensions/orchestrator/status-bar.js";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { appendModelUsageRecords, appendSessionUsage } from "../../../extensions/orchestrator/usage-recording.js";
import { registerPidash, replaySessionHistory } from "../../../extensions/pidash/pidash.ts";
import {
  formatSessionCostTooltip,
  formatSessionCostUsd,
  normalizeSessionCostUsd,
  normalizeSessionUsageTotals,
  normalizeTokenUsage,
  scanSessionUsage,
  sessionUsageTotalsEqual,
  tokenUsageEqual,
} from "../../../extensions/shared/session-usage.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { mergeSessionUpdate } from "../../../extensions/pidash/pidash-ui/src/hooks/useSessions.ts";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import { createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import {
  buildSessionUpdatedBroadcast,
  registerPidashSession,
  sanitizeSessionForRemoteViewer,
  updatePidashSession,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let InfoBar: any;
let SessionSidebar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
});

after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => { pidashInternals[key] = value; },
  });
}

const mounted: Root[] = [];
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
});

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: "sess-cost-1",
    pid: 1234,
    cwd: "/tmp/project",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: new Date().toISOString(),
    lastActivity: Date.now(),
    active: true,
    ...overrides,
  };
}

function invokeApi(
  router: ReturnType<typeof createPidashApiRouter>,
  urlPath: string,
  opts: { remoteAddress?: string; host?: string } = {},
): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve) => {
    const req = {
      method: "GET",
      url: urlPath,
      headers: { host: opts.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    let statusCode = 200;
    const chunks: string[] = [];
    const res = {
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(data?: string) {
        if (data) chunks.push(data);
        resolve({ statusCode, body: JSON.parse(chunks.join("") || "null") });
      },
    } as unknown as ServerResponse;
    const handled = router(new URL(urlPath, "http://127.0.0.1:19190"), req, res);
    assert.equal(handled, true);
  });
}

describe("shared scanSessionUsage & TUI footer parity (#1769)", () => {
  it("sums assistant, toolResult, compaction, branch_summary, and usage entries identically to TUI footer", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 1000, output: 250, cacheRead: 4000, cacheWrite: 500, cost: { total: 1.25 } },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
        },
      },
      {
        type: "compaction",
        usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
      },
      {
        type: "branch_summary",
        usage: { input: 150, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
      },
      {
        type: "usage",
        kind: "subagent",
        usage: { input: 500, output: 120, cacheRead: 1000, cacheWrite: 100, cost: { total: 0.334 } },
      },
      null,
      { type: "usage", usage: { input: Number.NaN, cost: { total: Number.POSITIVE_INFINITY } } },
    ];

    const scanned = scanSessionUsage(entries);
    const { costBySource, ...totals } = scanned.usageTotals;
    assert.deepEqual(costBySource, { main: 1.25, tool: 0.1, compaction: 0.05 + 0.02, subagent: 0.334 });
    assert.match(
      formatSessionCostTooltip(totals.cost, normalizeSessionUsageTotals(scanned.usageTotals)),
      /\nMain model: \$1\.250\nAgents: \$0\.334\nTools: \$0\.100\nCompaction: \$0\.070$/,
    );
    assert.deepEqual(totals, {
      input: 2150,
      output: 560,
      cacheRead: 5000,
      cacheWrite: 600,
      cost: 1.25 + 0.1 + 0.05 + 0.02 + 0.334,
    });
    assert.equal(formatSessionCostUsd(scanned.usageTotals.cost), "$1.754");
    assert.equal(Math.round((scanned.latestCacheHitRate ?? 0) * 10) / 10, 72.7);

    // Verify exact TUI footer parity
    const footerFactory = createTwoLineFooterFactory(
      { getThinkingLevel: () => "medium" },
      {
        hasUI: true,
        mode: "tui",
        cwd: "/tmp/project",
        model: { id: "m", name: "Model", provider: "test", contextWindow: 200_000 },
        getContextUsage: () => ({ tokens: 5500, contextWindow: 200_000, percent: 2.75 }),
        sessionManager: {
          getCwd: () => "/tmp/project",
          getEntries: () => entries,
          getEntryCount: () => entries.length,
          getSessionId: () => "sid-1",
          getLeafId: () => "leaf-1",
        },
      },
    );
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const footer = footerFactory(
      { requestRender() {}, terminal: { rows: 40, columns: 160 } } as any,
      theme,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      } as any,
    );
    try {
      const rendered = footer.render(160).join("\n");
      assert.ok(rendered.includes(formatSessionCostUsd(scanned.usageTotals.cost)), `Expected TUI footer to include $1.754, got:\n${rendered}`);
    } finally {
      footer.dispose();
    }
  });

  it("validates wire payloads and formats tooltips cleanly", () => {
    assert.equal(normalizeSessionCostUsd(0), 0);
    assert.equal(normalizeSessionCostUsd(12.345), 12.345);
    assert.equal(normalizeSessionCostUsd(-0.01), undefined);
    assert.equal(normalizeSessionCostUsd(Number.NaN), undefined);
    assert.equal(normalizeSessionCostUsd("1.23"), undefined);

    const validTotals = { input: 100, output: 20, cacheRead: 300, cacheWrite: 40, cost: 0.456 };
    assert.deepEqual(normalizeSessionUsageTotals(validTotals), validTotals);
    assert.equal(normalizeSessionUsageTotals({ input: 100 }), undefined);
    assert.equal(normalizeSessionUsageTotals({ ...validTotals, cost: -1 }), undefined);
    assert.equal(sessionUsageTotalsEqual(validTotals, { ...validTotals }), true);
    assert.equal(sessionUsageTotalsEqual(validTotals, { ...validTotals, cost: 0.5 }), false);
    assert.deepEqual(normalizeSessionUsageTotals({ ...validTotals, costBySource: { main: 0.456, bad: -1 } }), { ...validTotals, costBySource: { main: 0.456 } });
    assert.equal(formatSessionCostTooltip(0.456, { ...validTotals, costBySource: { main: 0.456 } }), formatSessionCostTooltip(0.456, validTotals));
    assert.equal(
      sessionUsageTotalsEqual({ ...validTotals, costBySource: { main: 0.4, advisor: 0.056 } }, { ...validTotals, costBySource: { main: 0.4, decision: 0.056 } }),
      false,
    );
    const record = (kind: string, usage: object) => ({ type: "usage", kind, usage });
    assert.deepEqual(
      scanSessionUsage([record("__proto__", { cost: { total: 1 } }), record("toString", { cost: { total: 2 } }), record("cron", { cacheRead: 5 })]).usageTotals.costBySource,
      { other: 3, cron: 0 },
    );

    const tip = formatSessionCostTooltip(0.456, validTotals);
    assert.match(tip, /\$0\.456/);
    assert.match(tip, /↑100 in/);
    assert.match(tip, /↓20 out/);
    assert.match(tip, /R300 cache read/);
    assert.match(tip, /W40 cache write/);

    // normalizeTokenUsage rejection & normalization branches (#1981)
    assert.equal(normalizeTokenUsage(undefined), undefined);
    assert.equal(normalizeTokenUsage(null), undefined);
    assert.equal(normalizeTokenUsage("bad"), undefined);
    assert.equal(normalizeTokenUsage([10, 20]), undefined);
    assert.equal(normalizeTokenUsage({ input: 100 }), undefined);
    assert.equal(normalizeTokenUsage({ output: 50 }), undefined);
    assert.equal(normalizeTokenUsage({ input: -1, output: 50 }), undefined);
    assert.equal(normalizeTokenUsage({ input: 100, output: Number.NaN }), undefined);
    assert.equal(normalizeTokenUsage({ input: "100", output: 50 }), undefined);
    assert.equal(normalizeTokenUsage({ input: 100, output: 50, cacheRead: -5 }), undefined);
    assert.equal(normalizeTokenUsage({ input: 100, output: 50, cacheWrite: "bad" }), undefined);
    assert.equal(normalizeTokenUsage({ input: 100, output: 50, totalTokens: Number.POSITIVE_INFINITY }), undefined);
    assert.equal(normalizeTokenUsage({ input: 100, output: 50, reasoning: -1 }), undefined);
    assert.deepEqual(normalizeTokenUsage({ input: 100, output: 50 }), { input: 100, output: 50 });
    assert.deepEqual(
      normalizeTokenUsage({ input: 100, output: 50, cacheRead: 200, reasoning: null, cost: { total: 0.1 } }),
      { input: 100, output: 50, cacheRead: 200 },
    );
    assert.equal(tokenUsageEqual({ input: 10, output: 5 }, { input: 10, output: 5 }), true);
    assert.equal(tokenUsageEqual({ input: 10, output: 5 }, { input: 10, output: 6 }), false);
    assert.equal(tokenUsageEqual(undefined, undefined), true);
    assert.equal(tokenUsageEqual({ input: 10, output: 5 }, undefined), false);
  });
});

describe("pidash.ts live sessionCostUsd emission (#1769)", () => {
  it("emits sessionCostUsd on replaySessionHistory when session has usage entries", () => {
    const sent: any[] = [];
    const buffered: string[] = [];
    const entries = [
      {
        type: "message",
        timestamp: 1000,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello" }],
          usage: { input: 500, output: 100, cacheRead: 200, cacheWrite: 50, cost: { total: 0.123 } },
        },
      },
      {
        type: "usage",
        kind: "advisor",
        usage: { input: 300, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.077 } },
      },
    ];

    replaySessionHistory(
      { send: (raw: string) => sent.push(JSON.parse(raw)) },
      { sessionManager: { getEntries: () => entries } },
      (raw) => buffered.push(raw),
    );

    const costUpdate = sent.find((f) => f.type === "update_info" && typeof f.sessionCostUsd === "number");
    assert.ok(costUpdate, "replaySessionHistory must emit update_info with sessionCostUsd");
    assert.equal(Number(costUpdate.sessionCostUsd.toFixed(3)), 0.2);
    assert.deepEqual(costUpdate.sessionUsageTotals, {
      input: 800,
      output: 140,
      cacheRead: 200,
      cacheWrite: 50,
      cost: 0.123 + 0.077,
      costBySource: { main: 0.123, advisor: 0.077 },
    });
    assert.deepEqual(costUpdate.tokens, {
      input: 500,
      output: 100,
      cacheRead: 200,
      cacheWrite: 50,
    });
    // Historical replay frames omit usage so they never backfill bottom-bar stats (#1981)
    const parsedBuffered = buffered.map((raw) => JSON.parse(raw));
    const replayedUpdate = parsedBuffered.find((f) => f.type === "message_update");
    const replayedEnd = parsedBuffered.find((f) => f.type === "message_end");
    assert.equal(replayedUpdate?.assistantMessageEvent?.partial?.usage, undefined);
    assert.equal(replayedEnd?.message?.usage, undefined);
    assert.equal(sent.some((f) => f.type === "replay_complete"), true);
  });

  it("emits live sessionCostUsd on register, turn_end, appendSessionUsage, agent_end, and session_switch", async () => {
    const dir = makeTempDir("pidash-session-cost-");
    const server = createServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const events = new EventEmitter();
    const frames: any[] = [];
    const previousChild = process.env.PI_SUBAGENT_CHILD;
    const emitHook = (name: string, event: unknown, ctx: unknown) => {
      for (const fn of handlers.get(name) ?? []) fn(event, ctx);
    };
    const frameEvents = new EventEmitter();
    const waitFor = (predicate: (frame: any) => boolean, label = "send expected frame") =>
      new Promise<any>((resolve, reject) => {
        const existing = frames.find(predicate);
        if (existing) {
          resolve(existing);
          return;
        }
        const timer = setTimeout(() => {
          frameEvents.off("frame", onFrame);
          reject(new Error(`pidash did not ${label}`));
        }, 3000);
        timer.unref?.();
        const onFrame = (frame: any) => {
          if (!predicate(frame)) return;
          clearTimeout(timer);
          frameEvents.off("frame", onFrame);
          resolve(frame);
        };
        frameEvents.on("frame", onFrame);
      });

    const entries: any[] = [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "turn 1" }],
          usage: { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0, cost: { total: 0.25 } },
        },
      },
    ];

    const pi = {
      events,
      on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      getSessionName: () => "test-session",
      appendUsage: (rec: any) => {
        entries.push({ type: "usage", ...rec });
      },
    } as unknown as ExtensionAPI;

    let getEntriesCalls = 0;
    const ctx = {
      mode: "tui",
      cwd: dir,
      model: { id: "m1", name: "Model 1", contextWindow: 100_000 },
      sessionManager: {
        getEntries: () => {
          getEntriesCalls += 1;
          return entries;
        },
        getEntryCount: () => entries.length,
        getLeafId: () => `leaf-${entries.length}`,
        getSessionFile: () => path.join(dir, "s1.jsonl"),
        getSessionId: () => "s1",
      },
    };

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: address.port }));
      setGlobalSettingsPath(path.join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      registerPidash(pi, { port: address.port, host: "127.0.0.1" });

      const connection = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("pidash did not connect")), 3000);
        timer.unref?.();
        sockets.once("connection", (socket) => {
          clearTimeout(timer);
          socket.on("message", (raw) => {
            const outer = JSON.parse(raw.toString());
            const parsed = outer?.type === "event" && outer?.domain === "runtime" && outer?.event === "pi.frame" ? outer.payload : outer;
            frames.push(parsed);
            frameEvents.emit("frame", parsed);
          });
          resolve();
        });
      });

      emitHook("session_start", { reason: "startup" }, ctx);
      await connection;

      // 1. Register frame carries initial sessionCostUsd + sessionUsageTotals + latest tokens (#1981)
      const reg = await waitFor((f) => f.type === "register");
      assert.equal(reg.sessionCostUsd, 0.25);
      assert.equal(reg.sessionUsageTotals.input, 1000);
      assert.deepEqual(reg.tokens, { input: 1000, output: 200, cacheRead: 500, cacheWrite: 0 });

      // 2. turn_end emits updated cumulative cost, and back-to-back agent_end skips rescanning unchanged entries
      entries.push({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "turn 2" }],
          usage: { input: 400, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.15 } },
        },
      });
      emitHook("turn_end", {}, ctx);
      const afterTurn = await waitFor(
        (f) => f.type === "update_info" && typeof f.sessionCostUsd === "number" && Math.abs(f.sessionCostUsd - 0.4) < 1e-9,
      );
      assert.equal(afterTurn.sessionUsageTotals.input, 1400);
      assert.deepEqual(afterTurn.tokens, { input: 400, output: 100, cacheRead: 0, cacheWrite: 0 });
      const callsBeforeAgentEnd = getEntriesCalls;
      emitHook("agent_end", {}, ctx);
      assert.equal(getEntriesCalls, callsBeforeAgentEnd, "agent_end with unchanged (sessionId, leafId, entryCount) should not rescan entries");

      // 3. appendModelUsageRecords emits a single pidash:usage-recorded event for a multi-model batch
      const callsBeforeBatch = getEntriesCalls;
      const batchCount = appendModelUsageRecords(
        pi,
        [
          {
            provider: "google",
            model: "gemini-4-neon",
            usage: { input: 300, output: 75, cacheRead: 100, cacheWrite: 25, totalTokens: 500, cost: { input: 0.025, output: 0.025, cacheRead: 0, cacheWrite: 0, total: 0.05 } },
          },
          {
            provider: "anthropic",
            model: "claude-sonnet",
            usage: { input: 300, output: 75, cacheRead: 100, cacheWrite: 25, totalTokens: 500, cost: { input: 0.025, output: 0.025, cacheRead: 0, cacheWrite: 0, total: 0.05 } },
          },
        ],
        { kind: "subagent", note: "worker" },
      );
      assert.equal(batchCount, 2);
      const afterUsage = await waitFor(
        (f) => f.type === "update_info" && typeof f.sessionCostUsd === "number" && Math.abs(f.sessionCostUsd - 0.5) < 1e-9,
      );
      assert.equal(afterUsage.sessionUsageTotals.input, 2000);
      assert.equal(getEntriesCalls, callsBeforeBatch + 1, "multi-model batch should trigger only one usage scan");

      // Also verify single appendSessionUsage triggers immediate sync
      const appended = appendSessionUsage(pi, {
        kind: "advisor",
        provider: "google",
        model: "gemini-4-neon",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 } },
      });
      assert.equal(appended, true);
      const afterAdvisor = await waitFor(
        (f) => f.type === "update_info" && typeof f.sessionCostUsd === "number" && Math.abs(f.sessionCostUsd - 0.52) < 1e-9,
      );
      assert.equal(afterAdvisor.sessionUsageTotals.input, 2100);

      // 4. session_tree moving to a leaf with no assistant usage clears tokens via null (#1981)
      entries.length = 0;
      entries.push({ type: "message", message: { role: "user", content: "only user prompt" } });
      emitHook("session_tree", {}, ctx);
      const afterTreeClear = await waitFor(
        (f) => f.type === "update_info" && f.tokens === null,
        "emit update_info with tokens: null when assistant usage disappears",
      );
      assert.equal(afterTreeClear.tokens, null);

      // 5. session_switch resets cost and tokens to the newly selected session's entries
      const switchedCtx = {
        mode: "tui",
        cwd: dir,
        model: { id: "m1", name: "Model 1", contextWindow: 100_000 },
        sessionManager: {
          getEntries: () => [],
          getEntryCount: () => 0,
          getSessionFile: () => path.join(dir, "s2.jsonl"),
          getSessionId: () => "s2",
        },
      };
      emitHook("session_start", { reason: "new" }, switchedCtx);
      const sw = await waitFor((f) => f.type === "session_switch");
      assert.equal(sw.sessionCostUsd, 0);
      assert.equal(sw.sessionUsageTotals.cost, 0);
      assert.equal(sw.tokens, null);
    } finally {
      emitHook("session_shutdown", {}, {});
      for (const ws of sockets.clients) ws.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      setGlobalSettingsPath(null);
      if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = previousChild;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PiDash daemon state & loopback /api/* sessionCostUsd exposure (#1769)", () => {
  it("propagates validated sessionCostUsd on register, update_info, and session_updated broadcasts", () => {
    const sessions = new Map<string, PiClient>();
    const totals = { input: 2000, output: 500, cacheRead: 8000, cacheWrite: 300, cost: 2.345 };
    const client = registerPidashSession(
      sessions,
      { send() {} },
      { sessionId: "s-1", pid: 10, cwd: "/tmp/p", sessionCostUsd: 2.345, sessionUsageTotals: totals },
      () => {},
    );
    assert.equal(client.session.sessionCostUsd, 2.345);
    assert.deepEqual(client.session.sessionUsageTotals, totals);

    // Invalid payloads are ignored
    updatePidashSession(client.session, { sessionCostUsd: -5, sessionUsageTotals: { input: -1 } });
    assert.equal(client.session.sessionCostUsd, 2.345);
    assert.deepEqual(client.session.sessionUsageTotals, totals);

    // Explicit null clears both fields and preserves null on wire broadcast
    const cleared = { sessionCostUsd: null, sessionUsageTotals: null };
    updatePidashSession(client.session, cleared);
    assert.equal(client.session.sessionCostUsd, undefined);
    assert.equal(client.session.sessionUsageTotals, undefined);
    const wire = buildSessionUpdatedBroadcast(client.session, cleared);
    assert.equal(wire.session.sessionCostUsd, null);
    assert.equal(wire.session.sessionUsageTotals, null);
  });

  it("exposes sessionCostUsd and sessionUsageTotals on /api/sessions and /api/status", async () => {
    const cwd = makeTempDir("pidash-api-cost-");
    const srv = createDaemonServer({
      port: 0,
      uiDir: path.resolve("extensions/pidash/pidash-ui/dist"),
      uiName: "pidash-ui",
      log: () => {},
      listenAddress: "127.0.0.1",
      originPattern: /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
      onPiMessage: () => {},
      onPiClose: () => {},
      onPiError: () => {},
      onBrowserWatch: (_ws, id) => id,
      onBrowserMessage: () => {},
    });
    await new Promise<void>((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = srv.server.address() as { port: number };
      const totalsA = { input: 1000, output: 200, cacheRead: 500, cacheWrite: 100, cost: 1.5 };
      const totalsB = { input: 3000, output: 600, cacheRead: 1000, cacheWrite: 0, cost: 2.25 };
      registerPidashSession(
        srv.piClients,
        { send() {} },
        { sessionId: "s-a", pid: 41, cwd, sessionCostUsd: 1.5, sessionUsageTotals: totalsA },
        () => {},
      );
      registerPidashSession(
        srv.piClients,
        { send() {} },
        { sessionId: "s-b", pid: 42, cwd, sessionCostUsd: 2.25, sessionUsageTotals: totalsB },
        () => {},
      );

      // 1. /api/sessions
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/sessions`);
      assert.equal(res.status, 200);
      const list = (await res.json()) as SessionInfo[];
      const matchA = list.find((s) => s.sessionId === "s-a");
      assert.ok(matchA);
      assert.equal(matchA.sessionCostUsd, 1.5);
      assert.deepEqual(matchA.sessionUsageTotals, totalsA);

      // 2. /api/status excludes ephemeral subagentChild (no sessionFile — rolled up into parent)
      // while including persisted subagentChild (non-empty sessionFile — skipped by parent recording)
      registerPidashSession(
        srv.piClients,
        { send() {} },
        { sessionId: "s-sub-ephemeral", pid: 43, cwd, subagentChild: true, subagentAgent: "worker", parentSessionId: "s-a", sessionCostUsd: 0.99 },
        () => {},
      );
      registerPidashSession(
        srv.piClients,
        { send() {} },
        {
          sessionId: "s-sub-persisted",
          pid: 45,
          cwd,
          subagentChild: true,
          subagentAgent: "reviewer",
          parentSessionId: "s-a",
          sessionFile: path.join(cwd, "sub-persisted.jsonl"),
          sessionCostUsd: 0.75,
        },
        () => {},
      );
      registerPidashSession(
        srv.piClients,
        { send() {} },
        { sessionId: "s-peer", pid: 44, cwd, supervisedPeer: true, comsName: "peer-1", sessionCostUsd: 5.0, sessionUsageTotals: totalsA },
        () => {},
      );
      const router = createPidashApiRouter({
        getPort: () => addr.port,
        getBind: () => "0.0.0.0",
        getPiClients: () => srv.piClients,
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        defaultCwd: cwd,
        probeLocalHttp: async () => null,
        execVersionCmd: async () => null,
      });

      // Loopback caller sees supervised peer + persisted subagent cost, excludes ephemeral subagent: 1.5 + 2.25 + 0.75 + 5.0 = 9.5
      const localRes = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`);
      assert.equal(localRes.statusCode, 200);
      assert.equal(localRes.body.sessions.activeCostUsd, 9.5);
      const localPeer = localRes.body.sessions.sessions.find((s: SessionInfo) => s.sessionId === "s-peer");
      assert.equal(localPeer.sessionCostUsd, 5.0);

      // LAN caller on explicitly non-loopback bind (0.0.0.0) gets full peer/session/cost data (no localhost-only stripping)
      const remoteRes = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`, {
        remoteAddress: "192.168.1.50",
        host: "192.168.1.10:19190",
      });
      assert.equal(remoteRes.statusCode, 200);
      assert.equal(remoteRes.body.sessions.activeCostUsd, 9.5);
      const remotePeer = remoteRes.body.sessions.sessions.find((s: SessionInfo) => s.sessionId === "s-peer");
      assert.ok(remotePeer);
      assert.equal(remotePeer.sessionCostUsd, 5.0);
      assert.deepEqual(remotePeer.sessionUsageTotals, totalsA);

      // sanitizeSessionForRemoteViewer preserves full spend/tokens on non-loopback bind, strips only on loopback bind
      const lanPeer = sanitizeSessionForRemoteViewer(
        { sessionId: "p1", supervisedPeer: true, sessionCostUsd: 4.2, sessionUsageTotals: totalsA, tokens: { input: 10, output: 5 } },
        "10.0.0.8",
        "0.0.0.0",
      );
      assert.equal(lanPeer.sessionCostUsd, 4.2);
      assert.deepEqual(lanPeer.sessionUsageTotals, totalsA);
      assert.deepEqual(lanPeer.tokens, { input: 10, output: 5 });
      const sanitizedPeer = sanitizeSessionForRemoteViewer(
        { sessionId: "p1", supervisedPeer: true, sessionCostUsd: 4.2, sessionUsageTotals: totalsA, tokens: { input: 10, output: 5 } },
        "10.0.0.8",
      );
      assert.equal("sessionCostUsd" in sanitizedPeer, false);
      assert.equal("sessionUsageTotals" in sanitizedPeer, false);
      assert.equal("tokens" in sanitizedPeer, false);
      const sanitizedLocalhostOnly = sanitizeSessionForRemoteViewer(
        { sessionId: "p2", localhostOnly: true, sessionCostUsd: 1.1, tokens: { input: 20, output: 8 } },
        "10.0.0.8",
      );
      assert.equal("sessionCostUsd" in sanitizedLocalhostOnly, false);
      assert.equal("tokens" in sanitizedLocalhostOnly, false);
      const sanitizedNormal = sanitizeSessionForRemoteViewer(
        { sessionId: "n1", sessionCostUsd: 4.2, tokens: { input: 30, output: 12 } },
        "10.0.0.8",
      );
      assert.equal(sanitizedNormal.sessionCostUsd, 4.2);
      assert.deepEqual(sanitizedNormal.tokens, { input: 30, output: 12 });
    } finally {
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("PiDash UI live session cost rendering (#1769)", () => {
  it("renders cumulative $X.XXX cost and tooltip in InfoBar (desktop + mobile) and opens Usage panel on click", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const openedPanels: string[] = [];
    const totals = { input: 12_345, output: 4_567, cacheRead: 98_765, cacheWrite: 1_234, cost: 43.964 };
    const s = makeSession({ sessionCostUsd: 43.964, sessionUsageTotals: totals });

    await act(async () =>
      root.render(
        createElement(InfoBar, {
          session: s,
          model: s.model,
          tokens: null,
          send: () => {},
          onMessage: () => () => {},
          activePanel: null,
          onOpenPanel: (tab: string) => openedPanels.push(tab),
          onCompact: () => {},
        }),
      ),
    );

    const desktopCost = elements(container, "button").find((el) => el.getAttribute("data-testid") === "pidash-session-cost");
    const mobileCost = elements(container, "button").find((el) => el.getAttribute("data-testid") === "pidash-session-cost-mobile");
    assert.ok(desktopCost, "desktop session cost button should render");
    assert.ok(mobileCost, "mobile session cost button should render");
    assert.equal(desktopCost.textContent.trim(), "$43.964");
    assert.equal(mobileCost.textContent.trim(), "$43.964");
    assert.match(desktopCost.getAttribute("title") ?? "", /\$43\.964/);
    assert.match(desktopCost.getAttribute("title") ?? "", /12,345/);
    assert.match(desktopCost.getAttribute("title") ?? "", /98,765/);

    // Clicking opens the Usage panel
    await act(async () => {
      desktopCost.dispatchEvent(new Event("click", { bubbles: true }));
    });
    assert.deepEqual(openedPanels, ["usage"]);

    // Omitted when sessionCostUsd is undefined
    const noCost = makeSession();
    await act(async () =>
      root.render(
        createElement(InfoBar, {
          session: noCost,
          model: noCost.model,
          tokens: null,
          send: () => {},
          onMessage: () => () => {},
          activePanel: null,
          onOpenPanel: () => {},
          onCompact: () => {},
        }),
      ),
    );
    assert.equal(elements(container, "button").find((el) => el.getAttribute("data-testid") === "pidash-session-cost"), undefined);
    assert.equal(elements(container, "button").find((el) => el.getAttribute("data-testid") === "pidash-session-cost-mobile"), undefined);
  });

  it("renders the Claude plan limits only when the hub sent them, with copyable details (#2134)", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const render = (session: SessionInfo) => act(async () => root.render(createElement(InfoBar, {
      session, model: session.model, tokens: null, send: () => {}, onMessage: () => () => {}, activePanel: null, onOpenPanel: () => {}, onCompact: () => {},
    })));
    const trigger = () => elements(container, "button").find((el) => el.textContent.startsWith("Claude 5h"));
    const resetsAt = Date.now() + 60_000;
    const session = makeSession({ planLimits: { five_hour: { percent: 85, resetsAt }, seven_day: { percent: 0, resetsAt }, plan: "claude", warning: true } });
    await render(session);
    assert.equal(trigger()?.textContent, "Claude 5h 85% · week 0%");
    assert.match(trigger()!.getAttribute("class") ?? "", /orange/);
    await render(mergeSessionUpdate(session, { planLimits: null } as any));
    assert.equal(trigger(), undefined);
  });

  it("removes the Claude plan limits of a protected session for remote viewers (#2134)", () => {
    const session = makeSession({ supervisedPeer: true, planLimits: { plan: "claude", warning: false } });
    assert.equal("planLimits" in sanitizeSessionForRemoteViewer(session, "192.0.2.10", "127.0.0.1"), false);
    assert.equal("planLimits" in sanitizeSessionForRemoteViewer(session, "127.0.0.1", "127.0.0.1"), true);
  });

  it("renders compact live cost badge in SessionSidebar only for active sessions with spend > 0", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);

    const activeSpend = makeSession({ sessionId: "s-active-spend", active: true, sessionCostUsd: 3.456 });
    const activeZero = makeSession({ sessionId: "s-active-zero", active: true, sessionCostUsd: 0 });
    const inactiveSpend = makeSession({ sessionId: "s-inactive-spend", active: false, sessionCostUsd: 9.876 });

    await act(async () =>
      root.render(
        createElement(SessionSidebar, {
          sessions: [activeSpend, activeZero, inactiveSpend],
          activeSessionId: activeSpend.sessionId,
          connected: true,
          onSelect: () => {},
          collapsed: false,
          onToggle: () => {},
        }),
      ),
    );

    const badges = elements(container, "span").filter((el) => el.getAttribute("data-testid") === "sidebar-session-cost");
    assert.equal(badges.length, 1);
    assert.equal(badges[0].textContent.trim(), "$3.456");
  });

  it("merges and clears sessionCostUsd / sessionUsageTotals in mergeSessionUpdate", () => {
    const prev = makeSession({
      sessionCostUsd: 1.5,
      sessionUsageTotals: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 1.5 },
    });
    const updated = mergeSessionUpdate(prev, { sessionCostUsd: 2.75 });
    assert.equal(updated.sessionCostUsd, 2.75);

    const cleared = mergeSessionUpdate(updated, {
      sessionCostUsd: null as any,
      sessionUsageTotals: null as any,
      tokens: null as any,
      decisionModelStats: null as any,
    });
    assert.equal("sessionCostUsd" in cleared, false);
    assert.equal("sessionUsageTotals" in cleared, false);
    assert.equal("tokens" in cleared, false);
    assert.equal("decisionModelStats" in cleared, false);

    const broadcast = buildSessionUpdatedBroadcast(cleared, { decisionModelStats: null, tokens: null });
    assert.equal(broadcast.session.decisionModelStats, null);
    assert.equal(broadcast.session.tokens, null);
  });

  it("includes kind='decision' usage in scanSessionUsage, formatSessionCostTooltip, and live TUI footer refresh (#1857)", () => {
    const entries: any[] = [
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
        },
      },
      {
        type: "usage",
        kind: "decision",
        provider: "google",
        model: "gemini-decision-2",
        usage: { input: 20000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 20000, cost: { input: 0.002, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
      },
    ];
    const scanned = scanSessionUsage(entries);
    assert.equal(scanned.usageTotals.input, 21000);
    assert.equal(scanned.usageTotals.output, 100);
    assert.ok(Math.abs(scanned.usageTotals.cost - 0.502) < 1e-9);

    const tooltip = formatSessionCostTooltip(0.502);
    assert.match(tooltip, /decision models/i);

    // Live TUI footer invalidates cache and calls requestRender() when appendSessionUsage emits pidash:usage-recorded
    const bus = new EventEmitter();
    let renderRequests = 0;
    const fakePi = {
      getThinkingLevel: () => "medium",
      appendUsage: (rec: any) => {
        entries.push({ type: "usage", ...rec });
      },
      events: {
        on: (ev: string, fn: (data?: unknown) => void) => {
          bus.on(ev, fn);
          return () => bus.off(ev, fn);
        },
        emit: (ev: string, data?: unknown) => {
          bus.emit(ev, data);
        },
      },
    };
    const fakeCtx = {
      cwd: "/tmp/project",
      model: { id: "gemini-2.5-pro", provider: "google", contextWindow: 100_000 },
      getContextUsage: () => ({ tokens: 1000, percent: 1 }),
      sessionManager: {
        getSessionId: () => "sess-dm-live",
        getLeafId: () => `leaf-${entries.length}`,
        getEntryCount: () => entries.length,
        getEntries: () => entries,
      },
    };
    const footer = createTwoLineFooterFactory(fakePi as any, fakeCtx)(
      { requestRender: () => { renderRequests += 1; }, terminal: { rows: 40, columns: 120 } } as any,
      { fg: (_c: string, s: string) => s, bold: (s: string) => s } as any,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      } as any,
    );

    const beforeLines = footer.render(120);
    assert.ok(beforeLines.join("\n").includes("$0.502"));

    appendSessionUsage(fakePi as any, {
      kind: "decision",
      provider: "google",
      model: "gemini-decision-2",
      usage: { input: 50000, output: 0, totalTokens: 50000, cost: { input: 0.005, output: 0, total: 0.005 } },
    });
    assert.equal(renderRequests, 1);

    const afterLines = footer.render(120);
    assert.ok(afterLines.join("\n").includes("$0.507"));
    footer.dispose();
  });
});
