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

import { createPidashApiRouter, PIDASH_API_ROUTES, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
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
      get writableEnded() {
        return ended;
      },
      setHeader() {},
      writeHead(code: number) {
        statusCode = code;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) body += String(chunk);
        ended = true;
        resolve({ handled: true, statusCode, json: body ? JSON.parse(body) : null });
      },
    } as unknown as ServerResponse;

    const url = new URL(opts.urlPath, "http://127.0.0.1:19190");
    const handled = router(url, req, res);
    if (!handled) resolve({ handled: false, statusCode: 0, json: null });
  });
}

function seedUsageDb(dbPath: string): void {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE indexed_files (
        path TEXT PRIMARY KEY,
        inode INTEGER NOT NULL,
        mtime_ns INTEGER NOT NULL,
        size INTEGER NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        project_key TEXT NOT NULL,
        project_name TEXT NOT NULL,
        session_id TEXT NOT NULL DEFAULT '',
        session_cwd TEXT NOT NULL DEFAULT '',
        session_name TEXT NOT NULL DEFAULT '',
        first_ts TEXT NOT NULL DEFAULT '',
        last_ts TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE usage_buckets (
        file_path TEXT NOT NULL,
        day TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        turns INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0.0,
        PRIMARY KEY (file_path, day, provider, model),
        FOREIGN KEY (file_path) REFERENCES indexed_files(path) ON DELETE CASCADE
      );
    `);

    const insertFile = db.prepare(`
      INSERT INTO indexed_files (
        path, inode, mtime_ns, size, byte_offset,
        project_key, project_name, session_id, session_cwd, session_name, first_ts, last_ts
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertBucket = db.prepare(`
      INSERT INTO usage_buckets (
        file_path, day, provider, model, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        reasoning_tokens, total_tokens, cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertFile.run(
      "/tmp/sessions/alpha/s1.jsonl", 1, 100, 500, 500,
      "/workspace/alpha", "alpha", "sess-1", "/workspace/alpha", "Refactor API",
      "2026-05-30T08:00:00Z", "2026-05-30T09:00:00Z",
    );
    insertFile.run(
      "/tmp/sessions/alpha/s2.jsonl", 2, 100, 500, 500,
      "/workspace/alpha", "alpha", "sess-2", "/workspace/alpha/.worktrees/feat-x", "Worktree Fix",
      "2026-05-25T10:00:00Z", "2026-05-25T11:00:00Z",
    );
    insertFile.run(
      "/tmp/sessions/beta/s3.jsonl", 3, 100, 500, 500,
      "/workspace/beta", "beta", "sess-3", "/workspace/beta", "Old Task",
      "2026-04-01T10:00:00Z", "2026-04-01T11:00:00Z",
    );

    insertBucket.run("/tmp/sessions/alpha/s1.jsonl", "2026-05-30", "anthropic", "claude-sonnet-4-5", 3, 1000, 500, 3000, 500, 100, 5000, 0.30);
    insertBucket.run("/tmp/sessions/alpha/s2.jsonl", "2026-05-25", "google", "gemini-2.5-pro", 2, 400, 200, 600, 0, 0, 1200, 0.10);
    insertBucket.run("/tmp/sessions/beta/s3.jsonl", "2026-04-01", "ollama", "qwen3-coder", 4, 2000, 1000, 0, 0, 0, 3000, 0.0);
  } finally {
    db.close();
  }
}

describe("pidash /api/usage loopback API (#1632)", () => {
  let tmpDir: string;
  let homeDir: string;
  let repoDir: string;
  // Local noon on 2026-05-30 so local calendar date is deterministically 2026-05-30 in every TZ
  const fixedNow = new Date(2026, 4, 30, 12, 0, 0).getTime();

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-usage-api-"));
    homeDir = path.join(tmpDir, "home");
    repoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDeps(overrides: Partial<PidashApiDeps> = {}): PidashApiDeps {
    return {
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
  }

  it("registers /api/usage in PIDASH_API_ROUTES", () => {
    assert.equal(PIDASH_API_ROUTES.has("/api/usage"), true);
  });

  it("returns graceful empty payload when usage.db is missing without creating files", async () => {
    const missingDb = path.join(homeDir, ".pi", "statuspage", "usage.db");
    const router = createPidashApiRouter(makeDeps({ usageDbPath: missingDb }));
    const res = await invokeRouter(router, { urlPath: "/api/usage" });

    assert.equal(res.handled, true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.period, "all");
    assert.equal(res.json.db_available, false);
    assert.equal(res.json.totals.cost_usd, 0);
    assert.equal(fs.existsSync(missingDb), false);
    assert.equal(fs.existsSync(path.dirname(missingDb)), false);
  });

  it("returns 500 when usage.db is corrupt instead of reporting uninitialized", async () => {
    const corruptDb = path.join(tmpDir, "corrupt.db");
    fs.writeFileSync(corruptDb, "not a sqlite database file", "utf8");
    const router = createPidashApiRouter(makeDeps({ usageDbPath: corruptDb }));
    const res = await invokeRouter(router, { urlPath: "/api/usage" });

    assert.equal(res.statusCode, 500);
    assert.match(String(res.json.error || ""), /Failed to read usage database/);
  });

  it("aggregates totals, models, projects, sessions for period=all", async () => {
    const dbPath = path.join(tmpDir, "usage.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const allRes = await invokeRouter(router, { urlPath: "/api/usage?period=all" });
    assert.equal(allRes.statusCode, 200);
    assert.equal(allRes.json.db_available, true);
    assert.equal(allRes.json.db_stats.files_indexed, 3);
    assert.equal(allRes.json.totals.cost_usd, 0.4);
    assert.equal(allRes.json.totals.total_tokens, 9200);
    assert.equal(allRes.json.totals.turns, 9);
    assert.equal(allRes.json.totals.sessions, 3);
    assert.equal(allRes.json.totals.projects, 2);
    assert.equal(allRes.json.projects[0].sessions[0].models[0].model, "claude-sonnet-4-5");
  });

  it("filters usage by local period cutoff", async () => {
    const dbPath = path.join(tmpDir, "usage.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const todayRes = await invokeRouter(router, { urlPath: "/api/usage?period=today" });
    assert.equal(todayRes.statusCode, 200);
    assert.equal(todayRes.json.totals.cost_usd, 0.3);
    assert.equal(todayRes.json.totals.sessions, 1);

    const sevenRes = await invokeRouter(router, { urlPath: "/api/usage?period=7d" });
    assert.equal(sevenRes.statusCode, 200);
    assert.equal(sevenRes.json.totals.cost_usd, 0.4);
    assert.equal(sevenRes.json.totals.projects, 1);
  });

  it("returns 400 on invalid period", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage?period=invalid" });
    assert.equal(res.statusCode, 400);
  });

  it("rejects non-loopback caller with 403", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage", remoteAddress: "192.168.1.99" });
    assert.equal(res.statusCode, 403);
  });

  it("rejects non-GET method with 405", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage", method: "POST" });
    assert.equal(res.statusCode, 405);
  });

  it("builds Status Page usage URL for loopback browsers", () => {
    assert.equal(buildStatuspageUsageUrl(47145, "localhost"), "http://127.0.0.1:47145/?view=usage");
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", { period: "7d", project: "/workspace/alpha", session: "sess-1" }),
      "http://127.0.0.1:47145/?view=usage&period=7d&project=%2Fworkspace%2Falpha&session=sess-1",
    );
  });

  it("allows non-loopback /api/usage when pidash_bind is non-loopback while blocking DNS rebinding", async () => {
    const dbPath = path.join(tmpDir, "usage-lan.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath, getBind: () => "0.0.0.0" }));

    const okRes = await invokeRouter(router, {
      urlPath: "/api/usage?period=all",
      remoteAddress: "192.168.1.99",
      host: "192.168.1.20:19190",
      origin: "http://192.168.1.20:19190",
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.json.db_available, true);

    const badHost = await invokeRouter(router, {
      urlPath: "/api/usage",
      remoteAddress: "192.168.1.99",
      host: "rebind.evil.com:19190",
    });
    assert.equal(badHost.statusCode, 403);
  });

  it("rewrites Status Page usage URL for non-loopback LAN and IPv6 browsers", () => {
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20"), "http://192.168.1.20:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(47145, "2001:db8::1"), "http://[2001:db8::1]:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(47145, "::1"), "http://[::1]:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20", undefined, "127.0.0.1"), null);
    assert.equal(buildStatuspageUsageUrl(47145, "192.168.1.20", undefined, "100.64.9.9"), "http://100.64.9.9:47145/?view=usage");
    assert.equal(buildStatuspageUsageUrl(null, "127.0.0.1"), null);
  });

  it("forwards custom from/to range on Status Page usage URL", () => {
    assert.equal(
      buildStatuspageUsageUrl(47145, "localhost", {
        period: "today",
        from: "2026-05-10",
        to: "2026-05-15",
        project: "/workspace/alpha",
      }),
      "http://127.0.0.1:47145/?view=usage&from=2026-05-10&to=2026-05-15&project=%2Fworkspace%2Falpha",
    );
  });

  it("filters /api/usage by single-day from/to bounds", async () => {
    const dbPath = path.join(tmpDir, "usage-single.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-25&to=2026-05-25" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.period, "custom");
    assert.deepEqual(res.json.date_range, { from: "2026-05-25", to: "2026-05-25" });
    assert.ok(Math.abs(res.json.totals.cost_usd - 0.10) < 1e-6);
    assert.equal(res.json.totals.total_tokens, 1200);
  });

  it("filters /api/usage by bounded from/to range", async () => {
    const dbPath = path.join(tmpDir, "usage-range.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-25&to=2026-05-30" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.period, "custom");
    assert.deepEqual(res.json.date_range, { from: "2026-05-25", to: "2026-05-30" });
    assert.ok(Math.abs(res.json.totals.cost_usd - 0.40) < 1e-6);
    assert.equal(res.json.totals.total_tokens, 6200);
  });

  it("filters /api/usage by open-ended from bound", async () => {
    const dbPath = path.join(tmpDir, "usage-open-from.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-30" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.date_range, { from: "2026-05-30", to: null });
    assert.ok(Math.abs(res.json.totals.cost_usd - 0.30) < 1e-6);
    assert.equal(res.json.totals.total_tokens, 5000);
  });

  it("filters /api/usage by open-ended to bound", async () => {
    const dbPath = path.join(tmpDir, "usage-open-to.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, { urlPath: "/api/usage?to=2026-05-25" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.date_range, { from: null, to: "2026-05-25" });
    assert.ok(Math.abs(res.json.totals.cost_usd - 0.10) < 1e-6);
    assert.equal(res.json.totals.total_tokens, 4200);
  });

  it("returns sorted active_days across full database", async () => {
    const dbPath = path.join(tmpDir, "usage-active-days.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-25&to=2026-05-25" });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.active_days, ["2026-04-01", "2026-05-25", "2026-05-30"]);
  });

  it("returns 400 on malformed from date", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-5-1" });
    assert.equal(res.statusCode, 400);
  });

  it("returns 400 on impossible calendar date", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage?to=2026-02-30" });
    assert.equal(res.statusCode, 400);
  });

  it("returns 400 when from exceeds to", async () => {
    const router = createPidashApiRouter(makeDeps({ usageDbPath: path.join(tmpDir, "none.db") }));
    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-30&to=2026-05-01" });
    assert.equal(res.statusCode, 400);
  });

  it("scopes active_days to active_days_project", async () => {
    const dbPath = path.join(tmpDir, "usage-scope-proj.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, {
      urlPath: "/api/usage?period=all&active_days_project=%2Fworkspace%2Fbeta",
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.active_days, ["2026-04-01"]);
    assert.equal(res.json.projects.length, 2);
  });

  it("scopes active_days to active_days_session", async () => {
    const dbPath = path.join(tmpDir, "usage-scope-sess.db");
    seedUsageDb(dbPath);
    const router = createPidashApiRouter(makeDeps({ usageDbPath: dbPath }));

    const res = await invokeRouter(router, {
      urlPath: "/api/usage?period=all&active_days_project=%2Fworkspace%2Falpha&active_days_session=sess-2",
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.active_days, ["2026-05-25"]);
  });

  it("logs usage_query_complete debug summary", async () => {
    const dbPath = path.join(tmpDir, "usage-log.db");
    seedUsageDb(dbPath);
    const debugCalls: Array<{ msg: string; meta: any }> = [];
    const router = createPidashApiRouter(
      makeDeps({
        usageDbPath: dbPath,
        logger: {
          debug: (msg: string, meta?: any) => debugCalls.push({ msg, meta }),
          info: () => {},
          warn: () => {},
          error: () => {},
        },
      }),
    );

    const res = await invokeRouter(router, { urlPath: "/api/usage?from=2026-05-25&to=2026-05-30" });
    assert.equal(res.statusCode, 200);
    const entry = debugCalls.find((c) => c.msg === "usage_query_complete");
    assert.ok(entry, "Expected usage_query_complete debug log");
    assert.equal(entry.meta.period, "custom");
    assert.equal(entry.meta.from, "2026-05-25");
    assert.equal(entry.meta.to, "2026-05-30");
    assert.equal(entry.meta.rows, 2);
    assert.equal(entry.meta.activeDays, 3);
  });
});

// ── PiDash UI UsagePanel parity tests ───────────────────────────────

let vite: ViteDevServer;
let UsagePanel: any;

before(async () => {
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ UsagePanel } = await vite.ssrLoadModule("/src/components/UsagePanel.tsx"));
});
after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => {
      pidashInternals[key] = value;
    },
  });
}

function makeMockUsagePayload(period: string, cost: number) {
  return {
    period,
    generated_at: "2026-05-30T15:00:00Z",
    db_available: true,
    db_stats: { files_indexed: 2, files_updated: 0, sync_ms: 0 },
    totals: {
      cost_usd: cost,
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_tokens: 8000,
      cache_write_tokens: 500,
      reasoning_tokens: 200,
      total_tokens: 10000,
      cache_hit_pct: 84.2,
      turns: 12,
      sessions: 1,
      projects: 1,
    },
    models: [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        turns: 8,
        input_tokens: 700,
        output_tokens: 300,
        cache_read_tokens: 6000,
        cache_write_tokens: 400,
        reasoning_tokens: 200,
        total_tokens: 7400,
        cache_hit_pct: 84.5,
        cost_usd: cost,
        share_pct: 80.0,
      },
      {
        provider: "google",
        model: "gemini-2.5-pro",
        turns: 4,
        input_tokens: 300,
        output_tokens: 200,
        cache_read_tokens: 2000,
        cache_write_tokens: 100,
        reasoning_tokens: 0,
        total_tokens: 2600,
        cache_hit_pct: 83.3,
        cost_usd: 0.25,
        share_pct: 20.0,
      },
    ],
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
        models: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            turns: 8,
            input_tokens: 700,
            output_tokens: 300,
            cache_read_tokens: 6000,
            cache_write_tokens: 400,
            reasoning_tokens: 200,
            total_tokens: 7400,
            cache_hit_pct: 84.5,
            cost_usd: cost,
            share_pct: 100.0,
          },
        ],
        sessions: [
          {
            session_id: "sess-alpha-1",
            session_name: "Alpha Session",
            session_cwd: "/workspace/alpha/.worktrees/feat-1",
            first_ts: "2026-05-30T13:00:00Z",
            last_ts: "2026-05-30T14:00:00Z",
            turns: 8,
            cost_usd: cost,
            total_tokens: 7400,
            input_tokens: 700,
            output_tokens: 300,
            cache_read_tokens: 6000,
            cache_write_tokens: 400,
            reasoning_tokens: 200,
            cache_hit_pct: 84.5,
            models: [
              {
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                turns: 8,
                input_tokens: 700,
                output_tokens: 300,
                cache_read_tokens: 6000,
                cache_write_tokens: 400,
                reasoning_tokens: 200,
                total_tokens: 7400,
                cache_hit_pct: 84.5,
                cost_usd: cost,
                share_pct: 100.0,
              },
            ],
          },
        ],
      },
    ],
  };
}

function makeSession(): SessionInfo {
  return {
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
  } as SessionInfo;
}

function installFreshLocalStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    },
  });
  return store;
}

describe("UsagePanel collapsible UI parity (#1632)", () => {
  const mounted: Root[] = [];
  const origFetch = globalThis.fetch;
  const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  beforeEach(() => {
    installFreshLocalStorage();
  });

  afterEach(async () => {
    while (mounted.length) await act(async () => mounted.pop()!.unmount());
    globalThis.fetch = origFetch;
    if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
    else delete (globalThis as any).navigator;
    if (origLocalStorage) Object.defineProperty(globalThis, "localStorage", origLocalStorage);
    else delete (globalThis as any).localStorage;
  });

  it("defaults to period=today on first visit", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (url: any) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) };
    }) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(requestedUrls.some((u) => u.startsWith("/api/usage?period=today")));
  });

  it("starts all usage sections collapsed by default", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const btns = elements(container, "button");
    const totalsToggle = btns.find((b) => b.textContent.includes("Totals") && b.getAttribute("aria-expanded") !== null);
    const topToggle = btns.find((b) => b.textContent.includes("Top 5 Projects (1)"));
    const modelsToggle = btns.find((b) => b.textContent.includes("Models (2)"));
    const treeToggle = btns.find((b) => b.textContent.includes("Projects Tree (1)"));
    assert.equal(totalsToggle?.getAttribute("aria-expanded"), "false");
    assert.equal(topToggle?.getAttribute("aria-expanded"), "false");
    assert.equal(modelsToggle?.getAttribute("aria-expanded"), "false");
    assert.equal(treeToggle?.getAttribute("aria-expanded"), "false");
  });

  it("renders Status Page usage link when statuspagePort is present", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const spLink = elements(container, "a").find((a) => a.getAttribute("data-testid") === "usage-statuspage-link");
    assert.equal(spLink?.getAttribute("href"), "http://127.0.0.1:47145/?view=usage&period=today");
  });

  it("shows full untruncated models when expanded", async () => {
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const modelsToggle = elements(container, "button").find((b) => b.textContent.includes("Models (2)"));
    await act(async () => {
      (modelsToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(container.textContent.includes("anthropic/claude-sonnet-4-5"));
    assert.ok(container.textContent.includes("google/gemini-2.5-pro"));
  });

  it("copies complete project breakdown from Projects Copy button", async () => {
    let copiedText = "";
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (txt: string) => {
            copiedText = txt;
          },
        },
      },
    });
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const projectsCopy = elements(container, "button").find((b) => b.getAttribute("title") === "Copy per-project usage");
    assert.ok(projectsCopy);
    await act(async () => {
      (projectsCopy as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    assert.ok(copiedText.includes("alpha (/workspace/alpha)"));
    assert.ok(copiedText.includes("anthropic/claude-sonnet-4-5"));
    assert.ok(copiedText.includes("Alpha Session [sess-alpha-1]"));
    assert.ok(copiedText.includes("/workspace/alpha/.worktrees/feat-1"));
  });

  it("ignores stale out-of-order response after rapid period switch", async () => {
    const resolvers: Array<(val: any) => void> = [];
    globalThis.fetch = (async (url: any) => {
      if (String(url).startsWith("/api/daemons")) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return new Promise((resolve) => {
        resolvers.push(resolve);
      });
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    assert.equal(resolvers.length, 1);

    const btn7d = elements(container, "button").find((b) => b.textContent.trim() === "7d");
    await act(async () => {
      (btn7d as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(resolvers.length, 2);

    await act(async () => {
      resolvers[1]({ ok: true, status: 200, json: async () => makeMockUsagePayload("7d", 0.5) });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolvers[0]({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 99.99) });
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.ok(container.textContent.includes("$0.50"), "newer 7d cost must remain displayed");
    assert.equal(container.textContent.includes("$99.99"), false, "stale response must be ignored");
  });

  it("drills from Top 5 Projects into Project Page with Top 5 Sessions", async () => {
    const payload = makeMockUsagePayload("today", 2.5);
    payload.projects.push({
      project_key: "/workspace/beta",
      project_name: "beta",
      cost_usd: 0.75,
      total_tokens: 1500,
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
      cache_hit_pct: 0,
      turns: 3,
      sessions_count: 1,
      last_ts: "2026-05-30T11:00:00Z",
      models: [
        {
          provider: "google",
          model: "gemini-2.5-pro",
          turns: 3,
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          total_tokens: 1500,
          cache_hit_pct: 0,
          cost_usd: 0.75,
          share_pct: 100,
        },
      ],
      sessions: [
        {
          session_id: "sess-beta-1",
          session_name: "Beta Run",
          session_cwd: "/workspace/beta",
          first_ts: "2026-05-30T10:00:00Z",
          last_ts: "2026-05-30T11:00:00Z",
          turns: 3,
          cost_usd: 0.75,
          total_tokens: 1500,
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          reasoning_tokens: 0,
          cache_hit_pct: 0,
          models: [
            {
              provider: "google",
              model: "gemini-2.5-pro",
              turns: 3,
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_tokens: 0,
              cache_write_tokens: 0,
              reasoning_tokens: 0,
              total_tokens: 1500,
              cache_hit_pct: 0,
              cost_usd: 0.75,
              share_pct: 100,
            },
          ],
        },
      ],
    });
    payload.totals.cost_usd = 3.25;
    payload.totals.projects = 2;

    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const topToggle = elements(container, "button").find((b) => b.textContent.includes("Top 5 Projects (2)"));
    await act(async () => {
      (topToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const betaBtn = elements(container, "button").find((b) => b.textContent.includes("beta") && b.textContent.includes("$0.75"));
    assert.ok(betaBtn);
    await act(async () => {
      (betaBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    assert.ok(container.textContent.includes("Top 5 Sessions (1)"));
    assert.ok(container.textContent.includes("Beta Run"));
    assert.equal(globalThis.localStorage.getItem("pidash.usage.project"), "/workspace/beta");
  });

  it("displays full untruncated session ids for unnamed sessions", async () => {
    const longId = "01a23716-9b79-7280-a7df-522805855bd5";
    const payload = makeMockUsagePayload("today", 1.25);
    payload.projects[0].sessions[0].session_name = "";
    payload.projects[0].sessions[0].session_id = longId;
    (payload.projects[0].sessions[0] as any).session_key = longId;

    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const treeToggle = elements(container, "button").find((b) => b.textContent.includes("Projects Tree (1)"));
    await act(async () => {
      (treeToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const projExpand = elements(container, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for alpha");
    await act(async () => {
      (projExpand as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.ok(container.textContent.includes(longId), "expanded tree must show full untruncated session id");
  });

  it("selects distinct copied sessions sharing the same session_id via session_key", async () => {
    const sharedId = "dup-session-id-9999999999999999";
    const payload = makeMockUsagePayload("today", 1.5);
    payload.projects[0].sessions = [
      {
        ...payload.projects[0].sessions[0],
        session_id: sharedId,
        session_name: "Copy One",
        cost_usd: 1.0,
      },
      {
        ...payload.projects[0].sessions[0],
        session_id: sharedId,
        session_name: "Copy Two",
        cost_usd: 0.5,
      },
    ];
    (payload.projects[0].sessions[0] as any).session_key = `${sharedId}#aaaaaaaa`;
    (payload.projects[0].sessions[1] as any).session_key = `${sharedId}#bbbbbbbb`;

    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;
    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const treeToggle = elements(container, "button").find((b) => b.textContent.includes("Projects Tree (1)"));
    await act(async () => {
      (treeToggle as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const projExpand = elements(container, "button").find((b) => b.getAttribute("aria-label") === "Toggle sessions for alpha");
    await act(async () => {
      (projExpand as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const copyTwoBtn = elements(container, "button").find((b) => b.textContent.includes("Copy Two"));
    assert.ok(copyTwoBtn);
    await act(async () => {
      (copyTwoBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    assert.ok(container.textContent.includes("$0.50"), "selecting second duplicate session must show its $0.50 cost");
    assert.equal(globalThis.localStorage.getItem("pidash.usage.session"), `${sharedId}#bbbbbbbb`);
  });

  it("excludes sibling sessions when copying a single session report", async () => {
    let copiedText = "";
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (txt: string) => {
            copiedText = txt;
          },
        },
      },
    });
    const payload = makeMockUsagePayload("today", 1.5);
    payload.projects[0].sessions.push({
      ...payload.projects[0].sessions[0],
      session_id: "sess-sibling-2",
      session_name: "Sibling Session",
      cost_usd: 0.25,
    });
    (payload.projects[0].sessions[0] as any).session_key = "sess-alpha-1";
    (payload.projects[0].sessions[1] as any).session_key = "sess-sibling-2";

    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/alpha");
    globalThis.localStorage.setItem("pidash.usage.session", "sess-alpha-1");
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const fullCopyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy full usage report");
    assert.ok(fullCopyBtn);
    await act(async () => {
      (fullCopyBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    assert.ok(copiedText.includes("Alpha Session [sess-alpha-1]"));
    assert.equal(copiedText.includes("Sibling Session"), false, "session report copy must not include sibling sessions");
  });

  it("shows empty-period notice when selected project has no activity in active period", async () => {
    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/inactive-today");
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => makeMockUsagePayload("today", 1.25) })) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(container.textContent.includes("No recorded usage for"));
    assert.ok(container.textContent.includes("Show All Time"));
    assert.equal(globalThis.localStorage.getItem("pidash.usage.project"), "/workspace/inactive-today");
  });

  it("exposes per-kind usage breakdown on /api/usage and renders collapsible By Source section in UsagePanel", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-kinds-"));
    try {
      const dbPath = path.join(tmpDir, "usage.db");
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE indexed_files (
          path TEXT PRIMARY KEY,
          inode INTEGER NOT NULL,
          mtime_ns INTEGER NOT NULL,
          size INTEGER NOT NULL,
          byte_offset INTEGER NOT NULL DEFAULT 0,
          prefix_hash TEXT NOT NULL DEFAULT '',
          project_key TEXT NOT NULL,
          project_name TEXT NOT NULL,
          session_id TEXT NOT NULL DEFAULT '',
          session_cwd TEXT NOT NULL DEFAULT '',
          session_name TEXT NOT NULL DEFAULT '',
          first_ts TEXT NOT NULL DEFAULT '',
          last_ts TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE usage_buckets (
          file_path TEXT NOT NULL,
          day TEXT NOT NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'assistant',
          turns INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          reasoning_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd REAL NOT NULL DEFAULT 0.0,
          PRIMARY KEY (file_path, day, provider, model, kind)
        );
        INSERT INTO indexed_files VALUES (
          '/tmp/s1.jsonl', 1, 1, 100, 100, '', '/workspace/alpha', 'alpha',
          'sess-k1', '/workspace/alpha', 'Kinds Session', '2026-05-10T09:00:00Z', '2026-05-10T09:05:00Z'
        );
        INSERT INTO usage_buckets VALUES
          ('/tmp/s1.jsonl', '2026-05-10', 'anthropic', 'claude-sonnet-4-5', 'assistant', 2, 400, 100, 0, 0, 0, 500, 0.70),
          ('/tmp/s1.jsonl', '2026-05-10', 'anthropic', 'claude-sonnet-4-5', 'subagent', 1, 200, 50, 0, 0, 0, 250, 0.25),
          ('/tmp/s1.jsonl', '2026-05-10', 'google', 'gemini-2.5-flash', 'advisor', 1, 100, 20, 0, 0, 0, 120, 0.05);
      `);
      db.close();

      const router = createPidashApiRouter({
        getPort: () => 18281,
        getSessions: () => [],
        getStartedAt: () => Date.now(),
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => new Map(),
        usageDbPath: dbPath,
      } as unknown as PidashApiDeps);
      const res = await invokeRouter(router, {
        urlPath: "/api/usage?period=all",
        method: "GET",
        remoteAddress: "127.0.0.1",
        host: "127.0.0.1:18281",
      });
      assert.equal(res.handled, true);
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json.kinds.map((k: any) => k.kind), ["assistant", "subagent", "advisor"]);
      assert.equal(res.json.projects[0].kinds.length, 3);
      assert.equal(res.json.projects[0].sessions[0].kinds.length, 3);

      // Render UsagePanel and confirm By Source is collapsed by default with a Copy button.
      globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => res.json })) as any;
      const { container } = installReactDomShim();
      (globalThis as any).window.location = { hostname: "127.0.0.1" };
      const root = createRoot(container);
      mounted.push(root);

      await act(async () => {
        root.render(createElement(UsagePanel, { session: makeSession() }));
      });
      await act(async () => {
        await Promise.resolve();
      });

      const kindsSection = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-section-kinds");
      assert.ok(kindsSection, "By Source section must render");
      const toggleBtn = elements(kindsSection, "button").find((b) => b.textContent.includes("By Source (3)"));
      assert.ok(toggleBtn);
      assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
      const copyBtn = elements(kindsSection, "button").find((b) => b.getAttribute("title") === "Copy per-source usage");
      assert.ok(copyBtn, "By Source section must have a visible Copy button");

      await act(async () => {
        (toggleBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
      assert.ok(kindsSection.textContent.includes("subagent"));
      assert.ok(kindsSection.textContent.includes("advisor"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps UsagePanel calendar picker collapsed by default", async () => {
    const payload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10", "2026-05-15"],
    };
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    assert.ok(trigger, "Expected calendar trigger button");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    const popover = elements(container, "div").find((d) => d.getAttribute("data-testid") === "usage-calendar-popover");
    assert.equal(popover, undefined, "Calendar picker must be collapsed by default");
  });

  it("marks active_days inside expanded UsagePanel calendar grid", async () => {
    const payload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10", "2026-05-15"],
    };
    globalThis.fetch = (async () => ({ ok: true, status: 200, json: async () => payload })) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    assert.ok(trigger);
    await act(async () => {
      (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const day10 = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10");
    const day11 = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-11");
    assert.ok(day10);
    assert.ok(day11);
    assert.equal(day10.getAttribute("data-active-day"), "true");
    assert.equal(day11.getAttribute("data-active-day"), "false");
  });

  it("selects single day on first UsagePanel calendar click", async () => {
    const requestedUrls: string[] = [];
    const payload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10", "2026-05-15"],
    };
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => payload };
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    await act(async () => {
      (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const day10 = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10");
    assert.ok(day10);
    await act(async () => {
      (day10 as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(requestedUrls.includes("/api/usage?from=2026-05-10&to=2026-05-10"));
    assert.equal(globalThis.localStorage.getItem("pidash.usage.from"), "2026-05-10");
    assert.equal(globalThis.localStorage.getItem("pidash.usage.to"), "2026-05-10");
  });

  it("selects date range on second UsagePanel calendar click", async () => {
    const requestedUrls: string[] = [];
    const payload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10", "2026-05-15"],
    };
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => payload };
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: { ...makeSession(), statuspagePort: 47145 } }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    await act(async () => {
      (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const day10 = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10");
    const day15 = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-15");
    assert.ok(day10 && day15);
    await act(async () => {
      (day10 as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      (day15 as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(requestedUrls.includes("/api/usage?from=2026-05-10&to=2026-05-15"));
    const spLink = elements(container, "a").find((a) => a.getAttribute("data-testid") === "usage-statuspage-link");
    assert.ok(spLink);
    assert.equal(
      spLink.getAttribute("href"),
      "http://127.0.0.1:47145/?view=usage&from=2026-05-10&to=2026-05-15",
    );
  });

  it("clears UsagePanel custom date range via Clear button", async () => {
    globalThis.localStorage.setItem("pidash.usage.from", "2026-05-10");
    globalThis.localStorage.setItem("pidash.usage.to", "2026-05-15");
    const requestedUrls: string[] = [];
    const payload = {
      ...makeMockUsagePayload("custom", 1.25),
      date_range: { from: "2026-05-10", to: "2026-05-15" },
      active_days: ["2026-05-10", "2026-05-15"],
    };
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => payload };
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(requestedUrls.includes("/api/usage?from=2026-05-10&to=2026-05-15"));
    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    await act(async () => {
      (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const clearBtn = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-date-clear");
    assert.ok(clearBtn);
    await act(async () => {
      (clearBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.equal(globalThis.localStorage.getItem("pidash.usage.from"), "");
    assert.equal(globalThis.localStorage.getItem("pidash.usage.to"), "");
    assert.ok(requestedUrls.includes("/api/usage?period=today"));
  });

  it("requests project-scoped active_days when opening UsagePanel calendar in project scope", async () => {
    globalThis.localStorage.setItem("pidash.usage.project", "/workspace/alpha");
    const requestedUrls: string[] = [];
    const payload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10"],
    };
    globalThis.fetch = (async (url: string) => {
      requestedUrls.push(String(url));
      return { ok: true, status: 200, json: async () => payload };
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.ok(requestedUrls.some((u) => u.includes("active_days_project=%2Fworkspace%2Falpha")));
  });

  it("hides stale scope active_days after a failed scope-change fetch", async () => {
    let callCount = 0;
    const allPayload = {
      ...makeMockUsagePayload("today", 1.25),
      date_range: { from: null, to: null },
      active_days: ["2026-05-10"],
    };
    globalThis.fetch = (async (url: any) => {
      if (String(url).startsWith("/api/daemons")) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      callCount += 1;
      if (callCount === 1) {
        return { ok: true, status: 200, json: async () => allPayload };
      }
      return { ok: false, status: 500, json: async () => ({ error: "boom" }) };
    }) as any;

    const { container } = installReactDomShim();
    (globalThis as any).window.location = { hostname: "127.0.0.1" };
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(createElement(UsagePanel, { session: makeSession() }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Open calendar in All Projects scope (marks 2026-05-10 active).
    const trigger = elements(container, "button").find((b) => b.getAttribute("data-testid") === "usage-calendar-trigger");
    await act(async () => {
      (trigger as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const dayBefore = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10");
    assert.equal(dayBefore?.getAttribute("data-active-day"), "true");

    // Drill into alpha project while calendar is open; scope fetch fails (HTTP 500).
    const topBtn = elements(container, "button").find((b) => b.textContent.includes("Top 5 Projects"));
    await act(async () => {
      (topBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const projBtn = elements(container, "button").find((b) => b.textContent.includes("alpha"));
    await act(async () => {
      (projBtn as FakeElement).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Previous All-Projects active_days must not remain marked on alpha after failed scope fetch.
    const dayAfter = elements(container, "button").find((b) => b.getAttribute("data-cal-day") === "2026-05-10");
    assert.equal(dayAfter?.getAttribute("data-active-day"), "false");
  });
});
