/**
 * #1632 — Unit tests for PiDash loopback GET /api/usage (scripts/pidash-api.ts)
 * and PiDash collapsible UsagePanel UI parity (extensions/pidash/pidash-ui).
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";

import { collectUsage, createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import { buildStatuspageUsageUrl } from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim, type FakeElement } from "./react-dom-shim.mjs";

function invokeRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  opts: { urlPath: string; method?: string; remoteAddress?: string; host?: string; origin?: string },
): Promise<{ handled: boolean; statusCode: number; json: any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let body = "";
    let ended = false;
    const headers: Record<string, string> = { host: opts.host ?? "127.0.0.1:19190" };
    if (opts.origin !== undefined) headers.origin = opts.origin;
    const req = {
      method: opts.method ?? "GET",
      url: opts.urlPath,
      headers,
      socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() { return ended; },
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) body += String(chunk);
        ended = true;
        resolve({ handled: true, statusCode, json: body ? JSON.parse(body) : null });
      },
    } as unknown as ServerResponse;

    const handled = router(new URL(opts.urlPath, "http://127.0.0.1:19190"), req, res);
    if (!handled) resolve({ handled: false, statusCode: 0, json: null });
  });
}

function hubFetchFor(dbPath: string | undefined, now: () => number = Date.now) {
  return async (query: any) =>
    collectUsage(
      { usageDbPath: dbPath, now } as PidashApiDeps,
      query.period,
      query.from,
      query.to,
      {
        activeDaysProject: query.activeDaysProject,
        activeDaysSession: query.activeDaysSession,
      },
    );
}

function seedUsageDb(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE indexed_files (
        path TEXT PRIMARY KEY, inode INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0, project_key TEXT NOT NULL, project_name TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '', session_cwd TEXT NOT NULL DEFAULT '', session_name TEXT NOT NULL DEFAULT '',
        first_ts TEXT NOT NULL DEFAULT '', last_ts TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE usage_buckets (
        file_path TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0.0,
        PRIMARY KEY (file_path, day, provider, model),
        FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
      );
    `);
    const insF = db.prepare(`INSERT INTO indexed_files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insB = db.prepare(`INSERT INTO usage_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insF.run("/tmp/sessions/alpha/s1.jsonl", 1, 100, 500, 500, "/workspace/alpha", "alpha", "sess-1", "/workspace/alpha", "Refactor API", "2026-05-30T08:00:00Z", "2026-05-30T09:00:00Z");
    insF.run("/tmp/sessions/alpha/s2.jsonl", 2, 100, 500, 500, "/workspace/alpha", "alpha", "sess-2", "/workspace/alpha/.worktrees/feat-x", "Worktree Fix", "2026-05-25T10:00:00Z", "2026-05-25T11:00:00Z");
    insF.run("/tmp/sessions/beta/s3.jsonl", 3, 100, 500, 500, "/workspace/beta", "beta", "sess-3", "/workspace/beta", "Old Task", "2026-04-01T10:00:00Z", "2026-04-01T11:00:00Z");
    insB.run("/tmp/sessions/alpha/s1.jsonl", "2026-05-30", "anthropic", "claude-sonnet-4-5", 3, 1000, 500, 3000, 500, 100, 5000, 0.30);
    insB.run("/tmp/sessions/alpha/s2.jsonl", "2026-05-25", "google", "gemini-2.5-pro", 2, 400, 200, 600, 0, 0, 1200, 0.10);
    insB.run("/tmp/sessions/beta/s3.jsonl", "2026-04-01", "ollama", "qwen3-coder", 4, 2000, 1000, 0, 0, 0, 3000, 0.0);
  } finally {
    db.close();
  }
}

describe("pidash /api/usage loopback API (#1632)", () => {
  let tmpDir: string;
  let homeDir: string;
  let repoDir: string;
  const fixedNow = new Date(2026, 4, 30, 12, 0, 0).getTime();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-usage-api-"));
    homeDir = path.join(tmpDir, "home");
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const makeDeps = (overrides: Partial<PidashApiDeps> = {}): PidashApiDeps => {
    const merged: PidashApiDeps = {
      getPort: () => 19190,
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
      homeDir,
      comsDir: path.join(homeDir, ".pi", "coms"),
      now: () => fixedNow,
      env: {},
      ...overrides,
    };
    return { ...merged, fetchUsage: overrides.fetchUsage ?? hubFetchFor(merged.usageDbPath, () => fixedNow) };
  };

  it("handles missing DB read-only, corrupt DB 500, auth/method guards, and non-loopback bind", async () => {
    const missingDb = path.join(homeDir, ".pi", "statuspage", "usage.db");
    const missingRouter = createPidashApiRouter(makeDeps({ usageDbPath: missingDb }));
    const empty = await invokeRouter(missingRouter, { urlPath: "/api/usage" });
    assert.equal(empty.statusCode, 200);
    assert.equal(empty.json.db_available, false);
    assert.equal(fs.existsSync(missingDb), false);
    assert.equal(fs.existsSync(path.dirname(missingDb)), false);

    assert.equal((await invokeRouter(missingRouter, { urlPath: "/api/usage", remoteAddress: "192.168.1.99" })).statusCode, 403);
    assert.equal((await invokeRouter(missingRouter, { urlPath: "/api/usage", method: "POST" })).statusCode, 405);

    const corruptDb = path.join(tmpDir, "corrupt.db");
    fs.writeFileSync(corruptDb, "not a sqlite database", "utf8");
    const corruptRes = await invokeRouter(createPidashApiRouter(makeDeps({ usageDbPath: corruptDb })), { urlPath: "/api/usage" });
    assert.equal(corruptRes.statusCode, 500);

    const dbPath = path.join(tmpDir, "usage-lan.db");
    seedUsageDb(dbPath);
    const lanRouter = createPidashApiRouter(makeDeps({ usageDbPath: dbPath, getBind: () => "0.0.0.0" }));
    assert.equal((await invokeRouter(lanRouter, { urlPath: "/api/usage?period=all", remoteAddress: "192.168.1.99", host: "192.168.1.20:19190", origin: "http://192.168.1.20:19190" })).statusCode, 200);
    assert.equal((await invokeRouter(lanRouter, { urlPath: "/api/usage", remoteAddress: "192.168.1.99", host: "rebind.evil.com:19190" })).statusCode, 403);
  });

  it("aggregates period cutoffs, custom from/to bounds, scoped active_days, and 400 validation errors", async () => {
    const dbPath = path.join(tmpDir, "usage.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const allRes = await invokeRouter(router, { urlPath: "/api/usage?period=all" });
    assert.equal(allRes.json.totals.cost_usd, 0.4);
    assert.equal(allRes.json.totals.total_tokens, 9200);
    assert.equal(allRes.json.totals.sessions, 3);

    const todayRes = await invokeRouter(router, { urlPath: "/api/usage?period=today" });
    assert.equal(todayRes.json.totals.cost_usd, 0.3);
    assert.equal(todayRes.json.totals.sessions, 1);

    const sevenRes = await invokeRouter(router, { urlPath: "/api/usage?period=7d" });
    assert.equal(sevenRes.json.totals.projects, 1);

    const single = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-25&to=2026-05-25" });
    assert.equal(single.json.period, "custom");
    assert.equal(single.json.totals.total_tokens, 1200);
    assert.deepEqual(single.json.active_days, ["2026-04-01", "2026-05-25", "2026-05-30"]);

    const openFrom = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-30" });
    assert.equal(openFrom.json.totals.total_tokens, 5000);
    const openTo = await invokeRouter(router, { urlPath: "/api/usage?to=2026-05-25" });
    assert.equal(openTo.json.totals.total_tokens, 4200);

    const projScoped = await invokeRouter(router, { urlPath: "/api/usage?period=all&active_days_project=%2Fworkspace%2Fbeta" });
    assert.deepEqual(projScoped.json.active_days, ["2026-04-01"]);
    const sessScoped = await invokeRouter(router, { urlPath: "/api/usage?period=all&active_days_project=%2Fworkspace%2Falpha&active_days_session=sess-2" });
    assert.deepEqual(sessScoped.json.active_days, ["2026-05-25"]);

    for (const bad of ["/api/usage?period=invalid", "/api/usage?from=2026-5-1", "/api/usage?to=2026-02-30", "/api/usage?from=2026-05-30&to=2026-05-01"]) {
      assert.equal((await invokeRouter(router, { urlPath: bad })).statusCode, 400);
    }
  });

  it("builds Status Page usage URLs for loopback, LAN, IPv6, and custom from/to ranges", () => {
    assert.equal(buildStatuspageUsageUrl(47145, "localhost"), "http://127.0.0.1:47145/?view=usage");
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", { period: "7d", project: "/workspace/alpha", session: "sess-1" }),
      "http://127.0.0.1:47145/?view=usage&period=7d&project=%2Fworkspace%2Falpha&session=sess-1",
    );
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20"), "http://192.168.1.20:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(47145, "2001:db8::1"), "http://[2001:db8::1]:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20", undefined, "127.0.0.1"), null);
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20", undefined, "100.64.9.9"), "http://100.64.9.9:47145/?view=usage");
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", { period: "today", from: "2026-05-10", to: "2026-05-15", project: "/workspace/alpha" }),
      "http://127.0.0.1:47145/?view=usage&from=2026-05-10&to=2026-05-15&project=%2Fworkspace%2Falpha",
    );
  });
});

// ── PiDash UI UsagePanel parity tests ───────────────────────────────

let vite: ViteDevServer;
let UsagePanel: any;

before(async () => {
  vite = await createServer({ root: path.resolve("extensions/pidash/pidash-ui"), server: { middlewareMode: true, hmr: false }, appType: "custom" });
  ({ UsagePanel } = await vite.ssrLoadModule("/src/components/UsagePanel.tsx"));
});
after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, { configurable: true, get: () => pidashInternals[key], set: (v) => { pidashInternals[key] = v; } });
}

function makeMockUsagePayload(period: string, cost: number) {
  const modelA = { provider: "anthropic", model: "claude-sonnet-4-5", turns: 8, input_tokens: 700, output_tokens: 300, cache_read_tokens: 6000, cache_write_tokens: 400, reasoning_tokens: 200, total_tokens: 7400, cache_hit_pct: 84.5, cost_usd: cost, share_pct: 80.0 };
  const modelB = { provider: "google", model: "gemini-2.5-pro", turns: 4, input_tokens: 300, output_tokens: 200, cache_read_tokens: 2000, cache_write_tokens: 100, reasoning_tokens: 0, total_tokens: 2600, cache_hit_pct: 83.3, cost_usd: 0.25, share_pct: 20.0 };
  return {
    period,
    generated_at: "2026-05-30T15:00:00Z",
    db_available: true,
    db_stats: { files_indexed: 2, files_updated: 0, sync_ms: 0 },
    totals: { cost_usd: cost, input_tokens: 1000, output_tokens: 500, cache_read_tokens: 8000, cache_write_tokens: 500, reasoning_tokens: 200, total_tokens: 10000, cache_hit_pct: 84.2, turns: 12, sessions: 1, projects: 1 },
    models: [modelA, modelB],
    projects: [
      {
        project_key: "/workspace/alpha",
        project_name: "alpha",
        cost_usd: cost,
        total_tokens: 7400,
        input_tokens: 700,
        output_tokens: 300,
        cache_read_tokens: 6000,
        cache_write_tokens: 400,
        reasoning_tokens: 200,
        cache_hit_pct: 84.5,
        turns: 8,
        sessions_count: 1,
        last_ts: "2026-05-30T14:00:00Z",
        models: [modelA],
        sessions: [
          {
            session_key: "sess-alpha-1",
            session_id: "sess-alpha-1",
            session_name: "Alpha Session",
            session_cwd: "/workspace/alpha/.worktrees/feat-1",
            first_ts: "2026-05-30T13:00:00Z",
            last_ts: "2026-05-30T14:00:00Z",
            is_peer: false,
            parent_session_id: "",
            turns: 8,
            cost_usd: cost,
            total_tokens: 7400,
            input_tokens: 700,
            output_tokens: 300,
            cache_read_tokens: 6000,
            cache_write_tokens: 400,
            reasoning_tokens: 200,
            cache_hit_pct: 84.5,
            models: [modelA],
          },
        ],
      },
    ],
  };
}

const makeSession = (): SessionInfo => ({
  sessionId: "s-usage-1632",
  cwd: "/workspace/alpha",
  branch: "main",
  gitDirty: false,
  active: true,
  activity: "idle",
  model: "claude-sonnet-4-5",
  statuspagePort: 47145,
  startedAt: new Date().toISOString(),
  lastActivity: Date.now(),
} as SessionInfo);

describe("UsagePanel collapsible UI parity (#1632)", () => {
  const mounted: Root[] = [];
  const origFetch = globalThis.fetch;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, String(v)), removeItem: (k: string) => store.delete(k), clear: () => store.clear() },
    });
  });

  afterEach(async () => {
    while (mounted.length) await act(async () => mounted.pop()!.unmount());
    globalThis.fetch = origFetch;
    if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
    else delete (globalThis as any).navigator;
    if (origLocalStorage) Object.defineProperty(globalThis, "localStorage", origLocalStorage);
    else delete (globalThis as any).localStorage;
  });

  async function mountPanel(session = makeSession()) {
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => { root.render(createElement(UsagePanel, { session })); });
    await act(async () => { await Promise.resolve(); });
    return container;
  }

  it("defaults to period=today collapsed, renders Status Page link, expands untruncated models, and copies project breakdown", async () => {
    const requestedUrls: string[] = [];
    let copiedText = "";
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (t: string) => { copiedText = t; } } } });
    globalThis.fetch = (async (url: any) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) };
    }) as any;

    const container = await mountPanel();
    assert.ok(requestedUrls.some((u) => u.startsWith("/api/usage?period=today")));

    const btns = elements(container, "button");
    for (const label of ["Totals", "Top 5 Projects (1)", "Models (2)", "Projects Tree (1)"]) {
      assert.equal(btns.find((b) => b.textContent.includes(label) && b.getAttribute("aria-expanded") !== null)?.getAttribute("aria-expanded"), "false");
    }
    assert.equal(elements(container, "a").find((a) => a.getAttribute("data-testid") === "usage-statuspage-link")?.getAttribute("href"), "http://127.0.0.1:47145/?view=usage&period=today");

    await act(async () => { (btns.find((b) => b.textContent.includes("Models (2)")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.ok(container.textContent.includes("anthropic/claude-sonnet-4-5") && container.textContent.includes("google/gemini-2.5-pro"));

    await act(async () => {
      (elements(container, "button").find((b) => b.getAttribute("title") === "Copy per-project usage") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    assert.ok(copiedText.includes("alpha (/workspace/alpha)") && copiedText.includes("Alpha Session [sess-alpha-1]"));
  });

  it("ignores stale out-of-order response after rapid period switch", async () => {
    const resolvers: Array<(val: any) => void> = [];
    globalThis.fetch = (async (url: any) => (String(url).startsWith("/api/daemons") ? { ok: true, status: 200, json: async () => ({}) } : new Promise((r) => resolvers.push(r)))) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => { root.render(createElement(UsagePanel, { session: makeSession() })); });
    await act(async () => { (elements(container, "button").find((b) => b.textContent.trim() === "7d") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    await act(async () => { resolvers[1]({ ok: true, status: 200, json: async () => makeMockUsagePayload("7d", 0.5) }); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { resolvers[0]({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 99.99) }); await Promise.resolve(); await Promise.resolve(); });
    assert.ok(container.textContent.includes("$0.50"));
    assert.equal(container.textContent.includes("$99.99"), false);
  });

  it("drills into projects/sessions via session_key, isolates single-session copy, and shows empty-period notice", async () => {
    let copiedText = "";
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { clipboard: { writeText: async (t: string) => { copiedText = t; } } } });
    const sharedId = "dup-session-id-9999999999999999";
    const payload = makeMockUsagePayload("today", 1.5);
    payload.projects[0].sessions = [
      { ...payload.projects[0].sessions[0], session_id: sharedId, session_name: "", cost_usd: 1.0 },
      { ...payload.projects[0].sessions[0], session_id: sharedId, session_name: "Copy Two", cost_usd: 0.5 },
    ];
    (payload.projects[0].sessions[0] as any).session_key = `${sharedId}#aaaaaaaa`;
    (payload.projects[0].sessions[1] as any).session_key = `${sharedId}#bbbbbbbb`;
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;

    const container = await mountPanel();
    await act(async () => { (elements(container, "button").find((b) => b.textContent.includes("Projects Tree (1)")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { (elements(container, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for alpha") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.ok(container.textContent.includes(sharedId));

    await act(async () => { (elements(container, "button").find((b) => b.textContent.includes("Copy Two")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.ok(container.textContent.includes("$0.50"));
    assert.equal(globalThis.localStorage.getItem("pidash.usage.session"), `${sharedId}#bbbbbbbb`);

    await act(async () => {
      (elements(container, "button").find((b) => b.getAttribute("title") === "Copy full usage report") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    assert.ok(copiedText.includes("Copy Two"));
    assert.equal(copiedText.includes("$1.00"), false);

    // Empty-period notice for inactive project
    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/inactive-today");
    globalThis.localStorage.removeItem("pidash.usage.session");
    const c2 = await mountPanel();
    assert.ok(c2.textContent.includes("No recorded usage for") && c2.textContent.includes("Show All Time"));
  });

  it("exposes per-kind breakdown on /api/usage and renders collapsible By Source section in UsagePanel", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-kinds-"));
    try {
      const dbPath = path.join(tmpDir, "usage.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE indexed_files (path TEXT PRIMARY KEY, inode INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL, byte_offset INTEGER NOT NULL DEFAULT 0, prefix_hash TEXT NOT NULL DEFAULT '', project_key TEXT NOT NULL, project_name TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', session_cwd TEXT NOT NULL DEFAULT '', session_name TEXT NOT NULL DEFAULT '', first_ts TEXT NOT NULL DEFAULT '', last_ts TEXT NOT NULL DEFAULT '');
        CREATE TABLE usage_buckets (file_path TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'assistant', turns INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0.0, PRIMARY KEY (file_path, day, provider, model, kind));
        INSERT INTO indexed_files VALUES ('/tmp/s1.jsonl', 1, 1, 100, 100, '', '/workspace/alpha', 'alpha', 'sess-k1', '/workspace/alpha', 'Kinds Session', '2026-05-10T09:00:00Z', '2026-05-10T09:05:00Z');
        INSERT INTO usage_buckets VALUES ('/tmp/s1.jsonl', '2026-05-10', 'anthropic', 'claude-sonnet-4-5', 'assistant', 2, 400, 100, 0, 0, 0, 500, 0.70), ('/tmp/s1.jsonl', '2026-05-10', 'anthropic', 'claude-sonnet-4-5', 'subagent', 1, 200, 50, 0, 0, 0, 250, 0.25), ('/tmp/s1.jsonl', '2026-05-10', 'google', 'gemini-2.5-flash', 'advisor', 1, 100, 20, 0, 0, 0, 120, 0.05);
      `);
      db.close();

      const router = createPidashApiRouter({ getPort: () => 18281, getPiClients: () => new Map(), getBrowserCount: () => 0, getAsyncAgents: () => [], usageDbPath: dbPath, fetchUsage: hubFetchFor(dbPath) } as unknown as PidashApiDeps);
      const res = await invokeRouter(router, { urlPath: "/api/usage?period=all", host: "127.0.0.1:18281" });
      assert.deepEqual(res.json.kinds.map((k: any) => k.kind), ["assistant", "subagent", "advisor"]);

      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => res.json })) as any;
      const container = await mountPanel();
      const kindsSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-kinds")!;
      const toggleBtn = elements(kindsSection, "button").find((b) => b.textContent.includes("By Source (3)"))!;
      assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
      assert.ok(elements(kindsSection, "button").find((b) => b.getAttribute("title") === "Copy per-source usage"));
      await act(async () => { (toggleBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      assert.ok(kindsSection.textContent.includes("subagent") && kindsSection.textContent.includes("advisor"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("surfaces indexed Podman sandbox peer sessions on /api/usage and UsagePanel without truncating session IDs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-podman-"));
    try {
      const dbPath = path.join(tmpDir, "usage.db");
      const peerFilePath = "/home/alice/.pi/sandboxes/pi-peer-home__alice__repo-worker-1-a1b2c3d4/agent-dir/sessions/--workspace--/peer.jsonl";
      const fullSessionId = "podman-session-uuid-1234567890-abcdef123456";
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE indexed_files (path TEXT PRIMARY KEY, inode INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL, byte_offset INTEGER NOT NULL DEFAULT 0, prefix_hash TEXT NOT NULL DEFAULT '', project_key TEXT NOT NULL, project_name TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', session_cwd TEXT NOT NULL DEFAULT '', session_name TEXT NOT NULL DEFAULT '', first_ts TEXT NOT NULL DEFAULT '', last_ts TEXT NOT NULL DEFAULT '');
        CREATE TABLE usage_buckets (file_path TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'assistant', turns INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0.0, PRIMARY KEY (file_path, day, provider, model, kind));
      `);
      db.prepare("INSERT INTO indexed_files VALUES (?, 1, 1, 100, 100, '', '/home/alice/repo', 'repo', ?, '/home/alice/repo/.worktrees/feat-1', 'peer:worker-1', '2026-05-10T09:00:00Z', '2026-05-10T09:10:00Z')").run(peerFilePath, fullSessionId);
      db.prepare("INSERT INTO usage_buckets VALUES (?, '2026-05-10', 'google', 'gemini-4-carbon', 'peer', 3, 500, 200, 100, 0, 0, 800, 0.85)").run(peerFilePath);
      db.prepare("INSERT INTO usage_buckets VALUES (?, '2026-05-10', 'anthropic', 'claude-haiku-4-5', 'subagent', 1, 100, 50, 0, 0, 0, 150, 0.15)").run(peerFilePath);
      db.close();

      const router = createPidashApiRouter({ getPort: () => 18281, getPiClients: () => new Map(), getBrowserCount: () => 0, getAsyncAgents: () => [], usageDbPath: dbPath, fetchUsage: hubFetchFor(dbPath) } as unknown as PidashApiDeps);
      const res = await invokeRouter(router, { urlPath: "/api/usage?period=all", host: "127.0.0.1:18281" });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json.projects.length, 1);
      assert.equal(res.json.projects[0].project_key, "/home/alice/repo");
      assert.equal(res.json.projects[0].sessions[0].session_name, "peer:worker-1");
      assert.equal(res.json.projects[0].sessions[0].session_id, fullSessionId);
      assert.deepEqual(res.json.kinds.map((k: any) => k.kind), ["peer", "subagent"]);

      let copied = "";
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: { clipboard: { writeText: async (text: string) => { copied = text; } } },
      });
      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => res.json })) as any;
      const container = await mountPanel();
      const kindsSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-kinds")!;
      await act(async () => {
        (elements(kindsSection, "button").find((b) => b.textContent.includes("By Source (2)")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.ok(kindsSection.textContent.includes("peer") && kindsSection.textContent.includes("subagent"));
      const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
      await act(async () => {
        (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      await act(async () => {
        (elements(treeSection, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for repo") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.ok(treeSection.textContent.includes("peer:worker-1"));
      assert.ok(treeSection.textContent.includes(fullSessionId));

      await act(async () => {
        (elements(treeSection, "button").find((b) => b.getAttribute("title") === "Copy per-project usage") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });
      assert.ok(copied.includes(`peer:worker-1 [${fullSessionId}] (/home/alice/repo/.worktrees/feat-1)`));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports calendar picker single/range selection, Clear, project-scoped active_days, and failed scope fetch cleanup", async () => {
    const requestedUrls: string[] = [];
    let failNext = false;
    const payload = { ...makeMockUsagePayload("today", 1.25), date_range: { from: null, to: null }, active_days: ["2026-05-10", "2026-05-15"] };
    globalThis.fetch = (async (url: any) => {
      if (String(url).startsWith("/api/daemons")) return { ok: true, status: 200, json: async () => ({}) };
      requestedUrls.push(String(url));
      if (failNext) return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
      return { ok: true, status: 200, json: async () => payload };
    }) as any;

    const container = await mountPanel();
    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger")!;
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    await act(async () => { (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.equal(elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10")?.getAttribute("data-active-day"), "true");
    assert.equal(elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-11")?.getAttribute("data-active-day"), "false");

    await act(async () => { (elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    assert.ok(requestedUrls.includes("/api/usage?from=2026-05-10&to=2026-05-10"));

    await act(async () => { (elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-15") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    assert.ok(requestedUrls.includes("/api/usage?from=2026-05-10&to=2026-05-15"));
    assert.equal(elements(container, "a").find((a) => a.getAttribute("data-testid") === "usage-statuspage-link")?.getAttribute("href"), "http://127.0.0.1:47145/?view=usage&from=2026-05-10&to=2026-05-15");

    await act(async () => { (elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-date-clear") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(globalThis.localStorage.getItem("pidash.usage.from"), "");

    // Failed scope fetch clears stale active_days
    failNext = true;
    await act(async () => { (elements(container, "button").find((b) => b.textContent.includes("Top 5 Projects")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { (elements(container, "button").find((b) => b.textContent.includes("alpha")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await act(async () => { await Promise.resolve(); });
    assert.ok(requestedUrls.some((u) => u.includes("active_days_project=%2Fworkspace%2Falpha")));
    assert.equal(elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10")?.getAttribute("data-active-day"), "false");
  });

  function makeNestedPeersPayload() {
    const base = makeMockUsagePayload("all", 1.7);
    base.projects = [{
      ...base.projects[0],
      project_key: "/workspace/pi-config",
      project_name: "pi-config",
      cost_usd: 1.7,
      sessions_count: 3,
      sessions: [
        { ...base.projects[0].sessions[0], session_key: "main-uuid-1#aaa", session_id: "main-uuid-1", session_name: "Main Orchestrator", cost_usd: 1.0, is_peer: false, parent_session_id: "" },
        { ...base.projects[0].sessions[0], session_key: "peer-uuid-1#bbb", session_id: "peer-uuid-1", session_name: "peer:feat-1778", cost_usd: 0.45, is_peer: true, parent_session_id: "main-uuid-1" },
        { ...base.projects[0].sessions[0], session_key: "peer-uuid-orphan#ccc", session_id: "peer-uuid-orphan", session_name: "peer:solo-worker", cost_usd: 0.25, is_peer: true, parent_session_id: "absent-parent-uuid" },
      ],
    }];
    return base;
  }

  function createPeerUsageDb(tmpDir: string): string {
    const dbPath = path.join(tmpDir, "usage.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE indexed_files (
        path TEXT PRIMARY KEY, inode INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0, prefix_hash TEXT NOT NULL DEFAULT '',
        project_key TEXT NOT NULL, project_name TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '', session_cwd TEXT NOT NULL DEFAULT '',
        session_name TEXT NOT NULL DEFAULT '', first_ts TEXT NOT NULL DEFAULT '', last_ts TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL DEFAULT 'host', is_peer INTEGER NOT NULL DEFAULT 0,
        parent_session_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE usage_buckets (
        file_path TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'assistant', turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0, PRIMARY KEY (file_path, day, provider, model, kind)
      );
    `);
    db.prepare("INSERT INTO indexed_files VALUES ('/tmp/main.jsonl', 1, 1, 100, 100, '', '/workspace/pi-config', 'pi-config', 'main-uuid-1', '/workspace/pi-config', 'Main Orchestrator', '2026-05-10T09:00:00Z', '2026-05-10T09:30:00Z', 'host', 0, '')").run();
    db.prepare("INSERT INTO indexed_files VALUES ('/tmp/peer1.jsonl', 2, 1, 100, 100, '', '/workspace/pi-config', 'pi-config', 'peer-uuid-1', '/workspace/pi-config', 'peer:feat-1778', '2026-05-10T09:05:00Z', '2026-05-10T09:20:00Z', 'sandbox', 1, 'main-uuid-1')").run();
    db.prepare("INSERT INTO usage_buckets VALUES ('/tmp/main.jsonl', '2026-05-10', 'anthropic', 'claude-sonnet-4-5', 'assistant', 5, 500, 200, 0, 0, 0, 700, 1.00)").run();
    db.prepare("INSERT INTO usage_buckets VALUES ('/tmp/peer1.jsonl', '2026-05-10', 'google', 'gemini-4-neon', 'peer', 3, 300, 100, 0, 0, 0, 400, 0.45)").run();
    db.close();
    return dbPath;
  }

  it("exposes is_peer flag on /api/usage session rows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-is-peer-"));
    try {
      const dbPath = createPeerUsageDb(tmpDir);
      const router = createPidashApiRouter({
        getPort: () => 18281,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        usageDbPath: dbPath,
        fetchUsage: hubFetchFor(dbPath),
      } as unknown as PidashApiDeps);
      const res = await invokeRouter(router, { urlPath: "/api/usage?period=all", host: "127.0.0.1:18281" });
      assert.equal(res.statusCode, 200);
      const byId = new Map<string, any>(res.json.projects[0].sessions.map((s: any) => [s.session_id, s]));
      assert.equal(byId.get("main-uuid-1").is_peer, false);
      assert.equal(byId.get("peer-uuid-1").is_peer, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes parent_session_id linkage on /api/usage session rows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-parent-sid-"));
    try {
      const dbPath = createPeerUsageDb(tmpDir);
      const router = createPidashApiRouter({
        getPort: () => 18281,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        usageDbPath: dbPath,
        fetchUsage: hubFetchFor(dbPath),
      } as unknown as PidashApiDeps);
      const res = await invokeRouter(router, { urlPath: "/api/usage?period=all", host: "127.0.0.1:18281" });
      assert.equal(res.statusCode, 200);
      const byId = new Map<string, any>(res.json.projects[0].sessions.map((s: any) => [s.session_id, s]));
      assert.equal(byId.get("main-uuid-1").parent_session_id, "");
      assert.equal(byId.get("peer-uuid-1").parent_session_id, "main-uuid-1");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("nests peer sessions collapsed by default under their owning main session in UsagePanel", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeNestedPeersPayload() })) as any;
    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for pi-config") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(treeSection.textContent.includes("Main Orchestrator"));
    assert.ok(treeSection.textContent.includes("1 peer"));
    assert.equal(treeSection.textContent.includes("peer:feat-1778"), false);

    const parentToggle = elements(treeSection, "button").find((b) =>
      (b.getAttribute("aria-label") || "").includes("Expand 1 peer for Main Orchestrator"),
    )!;
    await act(async () => { (parentToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.ok(treeSection.textContent.includes("peer:feat-1778"));
    assert.ok(treeSection.textContent.includes("peer-uuid-1"));
  });

  it("persists UsagePanel peer group expansion across reload via localStorage", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeNestedPeersPayload() })) as any;
    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for pi-config") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (elements(treeSection, "button").find((b) => (b.getAttribute("aria-label") || "").includes("Expand 1 peer")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const reloaded = await mountPanel();
    const treeReloaded = elements(reloaded, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeReloaded, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(treeReloaded.textContent.includes("peer:feat-1778"));
    assert.equal(treeReloaded.textContent.includes("peer:solo-worker"), false);
  });

  it("auto-expands the owning peer group when UsagePanel restores a selected peer on reload", async () => {
    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/pi-config");
    globalThis.localStorage.setItem("pidash.usage.session", "peer-uuid-1#bbb");
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeNestedPeersPayload() })) as any;

    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(treeSection.textContent.includes("peer:feat-1778"));
    assert.ok(container.textContent.includes("$0.45"));
  });

  it("groups orphan peers under a collapsible Peers (N) node in UsagePanel", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeNestedPeersPayload() })) as any;
    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for pi-config") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const orphanToggle = elements(treeSection, "button").find((b) => b.textContent.includes("Peers (1)"))!;
    assert.equal(orphanToggle.getAttribute("aria-expanded"), "false");
    assert.equal(treeSection.textContent.includes("peer:solo-worker"), false);

    await act(async () => { (orphanToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert.ok(treeSection.textContent.includes("peer:solo-worker"));
    assert.ok(treeSection.textContent.includes("peer-uuid-orphan"));
  });

  it("keeps peer attachment deterministic across period spend ordering when duplicate main session UUIDs exist", async () => {
    const payload = makeNestedPeersPayload();
    const sharedUuid = "dup-main-uuid";
    const template = payload.projects[0].sessions[0];
    // Higher-cost copy has lexicographically larger session_key (#zzzz) — canonical owner must stay #aaaa
    payload.projects[0].sessions = [
      { ...template, session_key: `${sharedUuid}#zzzz`, session_id: sharedUuid, session_name: "Copy Z", cost_usd: 5.0, is_peer: false, parent_session_id: "" },
      { ...template, session_key: `${sharedUuid}#aaaa`, session_id: sharedUuid, session_name: "Copy A", cost_usd: 1.0, is_peer: false, parent_session_id: "" },
      { ...template, session_key: "peer-dup#1111", session_id: "peer-dup", session_name: "peer:child", cost_usd: 0.3, is_peer: true, parent_session_id: sharedUuid },
    ];
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;

    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for pi-config") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const copyANode = elements(treeSection, "div").find((d) => d.getAttribute("data-usage-parent-node") === `${sharedUuid}#aaaa`)!;
    const copyZNode = elements(treeSection, "div").find((d) => d.getAttribute("data-usage-parent-node") === `${sharedUuid}#zzzz`)!;
    assert.ok(copyANode.textContent.includes("1 peer"));
    assert.equal(copyZNode.textContent.includes("1 peer"), false);
  });

  it("opens orphan Peers group in UsagePanel when period filter hides selected peer parent", async () => {
    const withParent = makeNestedPeersPayload();
    const withoutParent = makeNestedPeersPayload();
    withoutParent.projects[0].sessions = withoutParent.projects[0].sessions.filter((s) => s.session_id !== "main-uuid-1");
    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/pi-config");
    globalThis.localStorage.setItem("pidash.usage.session", "peer-uuid-1#bbb");
    globalThis.fetch = (async (url: any) => {
      if (String(url).startsWith("/api/daemons")) return { ok: true, status: 200, json: async () => ({}) };
      if (String(url).includes("period=7d")) return { ok: true, status: 200, json: async () => withoutParent };
      return { ok: true, status: 200, json: async () => withParent };
    }) as any;

    const container = await mountPanel();
    const treeSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-tree")!;
    await act(async () => {
      (elements(treeSection, "button").find((b) => b.textContent.includes("Projects Tree")) as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(treeSection.textContent.includes("peer:feat-1778"));

    // Switch to 7d where parent main-uuid-1 has no turns so peer-uuid-1 moves to orphan Peers group
    await act(async () => {
      (elements(container, "button").find((b) => b.textContent.trim() === "7d") as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => { await Promise.resolve(); });
    assert.ok(treeSection.textContent.includes("Peers (2)"));
    assert.ok(treeSection.textContent.includes("peer:feat-1778"));
  });
});
