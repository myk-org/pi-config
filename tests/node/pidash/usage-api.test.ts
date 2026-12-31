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
import { afterEach, beforeEach, describe, it } from "node:test";

import { collectUsage, createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";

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
});
