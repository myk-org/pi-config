/**
 * Focused tests for the sole usage writer (`scripts/ws-hub/usage-handler.ts`).
 *
 * Covers idempotent `usage.record` / `usage.sync_batch`, historical-row
 * preservation, hub-authenticated machine/remote attribution, and the
 * read-only `GET /api/usage` surface (including remote path redaction).
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { createUsageHandler } from "../../../scripts/ws-hub/usage-handler.ts";
import { redactUsageProjectKeyForRemote } from "../../../scripts/ws-hub/usage-redaction.ts";

const servers: PiWsServerHandle[] = [];
const clients: WsHubClient[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function httpJson(
  port: number,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: pathname, method: "GET", headers, agent: false },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (raw += chunk));
        res.on("end", () => {
          let body: any = null;
          try {
            body = raw ? JSON.parse(raw) : null;
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

async function connectPeer(
  port: number,
  hello: ConstructorParameters<typeof Object>[0] & Record<string, unknown>,
  token?: string,
): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `ws://127.0.0.1:${port}/ws/peer`,
    ...(token ? { token } : {}),
    hello: hello as any,
    reconnect: false,
  });
  clients.push(client);
  const welcomed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("welcome timeout")), 4000);
    client.onWelcome(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  client.connect();
  await welcomed;
  return client;
}

async function startRemoteAttributionServer(prefix: string): Promise<PiWsServerHandle> {
  const tmp = makeTmpDir(prefix);
  const dbPath = path.join(tmp, "usage.db");
  const machine = {
    alias: "build-host",
    host: "127.0.0.1",
    port: 22,
    user: "u",
    backend: "podman" as const,
    maxPeers: 4,
    enabled: true,
    tokenHash: "x",
    createdAt: new Date().toISOString(),
  };
  const server = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    usageDbPath: dbPath,
    hubToken: "hub-secret",
    isLocalClient: () => false,
    machinesOptions: {
      isEnabled: () => true,
      loadMachines: () => [machine],
      loadHubToken: () => "hub-secret",
      ensureHubToken: () => "hub-secret",
    },
  });
  servers.push(server);
  return server;
}

async function emitRemoteUsage(server: PiWsServerHandle): Promise<void> {
  const remotePeer = await connectPeer(
    server.port,
    {
      sessionId: "remote-sess-1",
      project: "remote-proj",
      cwd: "/home/user/remote-proj",
      machine: "remote-host",
      hostname: "remote-host",
      backend: "podman",
      supervised: true,
      capabilities: ["session", "usage"],
    },
    "hub-secret",
  );
  remotePeer.emitEvent("usage", "usage.record", {
    ...baseRecord({
      sessionId: "spoofed-session",
      entryId: "remote-entry",
      cwd: "/home/user/remote-proj",
      project: "remote-proj",
      sessionName: "Remote Peer",
      isPeer: true,
      parentSessionId: "parent-1",
    }),
  });

  const nativePeer = await connectPeer(
    server.port,
    {
      sessionId: "remote-native-1",
      project: "native-proj",
      cwd: "/home/user/native-proj",
      machine: "remote-host",
      hostname: "remote-host",
      backend: "native",
      capabilities: ["session", "usage"],
    },
    "hub-secret",
  );
  nativePeer.emitEvent("usage", "usage.record", {
    ...baseRecord({
      entryId: "native-entry",
      cwd: "/home/user/native-proj",
      project: "native-proj",
      sessionName: "Remote Native",
      isPeer: false,
    }),
  });
  await new Promise((r) => setTimeout(r, 250));
}

function baseRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId: "sess-usage-1",
    entryId: "entry-1",
    ts: "2026-05-01T10:00:00Z",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
    costUsd: 0.25,
    cwd: "/workspace/alpha",
    project: "alpha",
    sessionName: "Alpha Session",
    isPeer: false,
    parentSessionId: "",
    ...overrides,
  };
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
  }
  for (const server of servers.splice(0)) {
    try {
      await server.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("pi-ws-server usage handler", () => {
  it("persists idempotent usage.record and usage.sync_batch without double-counting", async () => {
    const tmp = makeTmpDir("usage-handler-idem-");
    const dbPath = path.join(tmp, "usage.db");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null, usageDbPath: dbPath });
    servers.push(server);

    const peer = await connectPeer(server.port, {
      sessionId: "sess-usage-1",
      project: "alpha",
      cwd: "/workspace/alpha",
      machine: "host-a",
      backend: "native",
      capabilities: ["session", "usage"],
    });

    const first = baseRecord();
    peer.emitEvent("usage", "usage.record", first);
    peer.emitEvent("usage", "usage.record", first);
    peer.emitEvent("usage", "usage.sync_batch", {
      sessionId: "sess-usage-1",
      records: [first, baseRecord({ entryId: "entry-2", costUsd: 0.5, ts: "2026-05-02T10:00:00Z" })],
    });
    // Replay the exact same batch to prove reconnect/replay idempotency.
    peer.emitEvent("usage", "usage.sync_batch", {
      sessionId: "sess-usage-1",
      records: [first, baseRecord({ entryId: "entry-2", costUsd: 0.5, ts: "2026-05-02T10:00:00Z" })],
    });

    await new Promise((r) => setTimeout(r, 250));
    const api = await httpJson(server.port, "/api/usage?period=all");
    assert.equal(api.status, 200);
    assert.equal(api.body.totals.turns, 2);
    assert.equal(api.body.totals.cost_usd, 0.75);
    assert.equal(api.body.totals.sessions, 1);
    assert.equal(api.body.projects[0].sessions[0].machine, "host-a");
    assert.equal(api.body.projects[0].sessions[0].remote, false);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const eventCount = (db.prepare("SELECT COUNT(*) AS n FROM usage_events").get() as { n: number }).n;
      assert.equal(eventCount, 2, "duplicate (sessionId, entryId) must be ignored");
    } finally {
      db.close();
    }

    // Reopen the DB to prove persistence, not just in-memory aggregation.
    const reopened = createUsageHandler({ dbPath });
    try {
      const payload = reopened.queryUsage({ period: "all" }) as any;
      assert.equal(payload.totals.turns, 2);
      assert.equal(payload.totals.cost_usd, 0.75);
    } finally {
      reopened.close?.();
    }
  });

  it("counts the turns that a forked session copied only once", () => {
    const handler = createUsageHandler({ dbPath: null });
    try {
      const turn = (entryId: string, ts: string) => baseRecord({ entryId, ts, costUsd: 1, cacheResult: "tools" }) as any;
      const copied = turn("0a1b2c3d", "2026-05-01T10:00:00.000Z");
      handler.ingestRecords([copied], { sessionId: "sess-usage-1" });
      const fork = [copied, turn("1a1b2c3d", "2026-05-01T11:00:00.000Z")];
      handler.ingestRecords(fork, { sessionId: "sess-fork" });
      handler.ingestRecords(fork, { sessionId: "sess-fork" });
      // The same id at another time is another turn.
      handler.ingestRecords([turn("0a1b2c3d", "2026-05-02T10:00:00.000Z")], { sessionId: "sess-other" });

      const payload = handler.queryUsage({ period: "all" }) as any;
      assert.equal(payload.totals.turns, 3);
      assert.equal(payload.totals.cost_usd, 3);
      assert.equal(payload.cache_misses.judged, 3);
    } finally {
      handler.close?.();
    }
  });

  it("summarizes cache misses for the selected period", () => {
    const handler = createUsageHandler({ dbPath: path.join(makeTmpDir("usage-handler-cache-"), "usage.db") });
    try {
      const turn = (entryId: string, cacheResult: string | undefined, inputTokens: number) =>
        baseRecord({ entryId, cacheResult, inputTokens, cacheWriteTokens: 0 }) as any;
      handler.ingestRecords(
        [turn("a", undefined, 1), turn("b", "hit", 1), turn("c", "hit", 1), turn("d", "tools", 500), turn("e", "section:rules", 900), turn("f", "<script>", 1)],
        { sessionId: "sess-usage-1" },
      );
      const expected = {
        judged: 4,
        misses: 2,
        miss_pct: 50,
        uncached_tokens: 1400,
        causes: [
          { cause: "section:rules", misses: 1, uncached_tokens: 900 },
          { cause: "tools", misses: 1, uncached_tokens: 500 },
        ],
      };
      const payload = handler.queryUsage({ period: "all" }) as any;
      assert.deepEqual(payload.cache_misses, expected);
      assert.deepEqual(payload.projects[0].cache_misses, expected);
      assert.deepEqual(payload.projects[0].sessions[0].cache_misses, expected);
    } finally {
      handler.close?.();
    }
  });

  it("preserves historical indexed_files rows and appends new usage to the same session", () => {
    const tmp = makeTmpDir("usage-handler-history-");
    const dbPath = path.join(tmp, "usage.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE indexed_files (
        path TEXT PRIMARY KEY, inode INTEGER NOT NULL, mtime_ns INTEGER NOT NULL,
        size INTEGER NOT NULL, byte_offset INTEGER NOT NULL DEFAULT 0,
        prefix_hash TEXT NOT NULL DEFAULT '', project_key TEXT NOT NULL,
        project_name TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
        session_cwd TEXT NOT NULL DEFAULT '', session_name TEXT NOT NULL DEFAULT '',
        first_ts TEXT NOT NULL DEFAULT '', last_ts TEXT NOT NULL DEFAULT '',
        source_kind TEXT NOT NULL DEFAULT 'host', is_peer INTEGER NOT NULL DEFAULT 0,
        parent_session_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE usage_buckets (
        file_path TEXT NOT NULL, day TEXT NOT NULL, provider TEXT NOT NULL,
        model TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'assistant',
        turns INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0.0,
        PRIMARY KEY (file_path, day, provider, model, kind)
      );
      INSERT INTO indexed_files (
        path, inode, mtime_ns, size, project_key, project_name, session_id,
        session_cwd, session_name, first_ts, last_ts, source_kind, is_peer, parent_session_id
      ) VALUES (
        '/old/session.jsonl', 1, 1, 10, '/workspace/alpha', 'alpha', 'sess-usage-1',
        '/workspace/alpha', 'Old Name', '2026-04-01T00:00:00Z', '2026-04-02T00:00:00Z', 'host', 0, ''
      );
      INSERT INTO usage_buckets VALUES (
        '/old/session.jsonl', '2026-04-01', 'anthropic', 'claude-old', 'assistant',
        1, 10, 5, 0, 0, 0, 15, 0.1
      );
    `);
    db.close();

    const handler = createUsageHandler({ dbPath });
    try {
      handler.ingestRecords(
        [baseRecord({ entryId: "new-entry", ts: "2026-05-01T10:00:00Z" }) as any],
        { sessionId: "sess-usage-1", machine: "host-a", remote: false },
      );
      const payload = handler.queryUsage({ period: "all" }) as any;
      assert.equal(payload.totals.turns, 2, "historical row must remain and new turn must add");
      assert.equal(payload.totals.cost_usd, 0.35);
      assert.equal(payload.projects[0].sessions.length, 1, "must reuse the historical file path");
      assert.equal(payload.projects[0].sessions[0].first_ts, "2026-04-01T00:00:00Z");
      assert.equal(payload.projects[0].sessions[0].last_ts, "2026-05-01T10:00:00.000Z");
      assert.equal(payload.projects[0].sessions[0].machine, "host-a");
    } finally {
      handler.close?.();
    }
  });

  it("stamps hub-authenticated machine/remote on remote native and Podman usage rows", async () => {
    const server = await startRemoteAttributionServer("usage-handler-remote-attr-");
    await emitRemoteUsage(server);

    const payload = server.usageHandler.queryUsage({ period: "all" }) as any;
    const allSessions = payload.projects.flatMap((p: any) => p.sessions);
    const session = allSessions.find((s: any) => s.session_id === "remote-sess-1");
    assert.ok(session, "hub must ignore spoofed payload sessionId");
    assert.equal(session.machine, "build-host");
    assert.equal(session.remote, true);
    assert.equal(session.is_peer, true);
    assert.equal(session.parent_session_id, "parent-1");

    const native = allSessions.find((s: any) => s.session_id === "remote-native-1");
    assert.ok(native, "remote native session must be present");
    assert.equal(native.machine, "build-host");
    assert.equal(native.remote, true);
    assert.equal(native.is_peer, false);
    assert.equal(native.kinds.some((k: any) => k.kind === "assistant"), true);
  });

  it("redacts host paths for remote callers while keeping project filters round-trippable", async () => {
    const server = await startRemoteAttributionServer("usage-handler-remote-redact-");
    await emitRemoteUsage(server);

    const clientToken = server.tokenStore.mint({ role: "client" });
    const api = await httpJson(server.port, "/api/usage?period=all", {
      Authorization: `Bearer ${clientToken.token}`,
    });
    assert.equal(api.status, 200);
    const allSessions = api.body.projects.flatMap((p: any) => p.sessions);
    const session = allSessions.find((s: any) => s.session_id === "remote-sess-1");
    assert.ok(session);
    assert.equal(session.session_cwd, "remote-proj", "remote caller must not see host-absolute paths");
    const remoteProject = api.body.projects.find((p: any) =>
      p.sessions.some((s: any) => s.session_id === "remote-sess-1"),
    );
    const opaqueProjectKey = redactUsageProjectKeyForRemote("/home/user/remote-proj");
    assert.equal(remoteProject.project_key, opaqueProjectKey);
    assert.equal(remoteProject.project_key.includes("/"), false);

    const filtered = await httpJson(
      server.port,
      `/api/usage?period=all&project=${encodeURIComponent(opaqueProjectKey)}&active_days_project=${encodeURIComponent(opaqueProjectKey)}`,
      { Authorization: `Bearer ${clientToken.token}` },
    );
    assert.equal(filtered.status, 200);
    assert.equal(
      filtered.body.projects.some((p: any) => p.sessions.some((s: any) => s.session_id === "remote-sess-1")),
      true,
      "opaque project key must round-trip through hub filters",
    );
    assert.deepEqual(filtered.body.active_days, ["2026-05-01"]);
  });

  it("exposes GET /api/usage on pi-ws-server with period/model/project/session filters", async () => {
    const tmp = makeTmpDir("usage-handler-api-");
    const dbPath = path.join(tmp, "usage.db");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null, usageDbPath: dbPath });
    servers.push(server);
    const peer = await connectPeer(server.port, {
      sessionId: "sess-filter",
      project: "alpha",
      cwd: "/workspace/alpha",
      machine: "host-a",
      capabilities: ["session", "usage"],
    });
    peer.emitEvent("usage", "usage.sync_batch", {
      sessionId: "sess-filter",
      records: [
        baseRecord({ entryId: "a", model: "model-a", ts: "2026-05-01T10:00:00Z", costUsd: 0.1 }),
        baseRecord({ entryId: "b", model: "model-b", ts: "2026-05-02T10:00:00Z", costUsd: 0.2 }),
      ],
    });
    await new Promise((r) => setTimeout(r, 250));

    const byModel = await httpJson(server.port, "/api/usage?period=all&model=model-a");
    assert.equal(byModel.status, 200);
    assert.equal(byModel.body.totals.turns, 1);
    assert.equal(byModel.body.models[0].model, "model-a");

    const bySession = await httpJson(server.port, "/api/usage?period=all&session_id=sess-filter");
    assert.equal(bySession.body.totals.turns, 2);

    const byProject = await httpJson(server.port, "/api/usage?period=all&project=%2Fworkspace%2Falpha");
    assert.equal(byProject.body.totals.turns, 2);

    const bad = await httpJson(server.port, "/api/usage?period=nope");
    assert.equal(bad.status, 400);
  });
  /** A database in which the legacy scanner already counted turns up to 2026-05-01. */
  function legacyDb(): string {
    const tmp = makeTmpDir("usage-handler-legacy-replay-");
    const dbPath = path.join(tmp, "usage.db");
    const bootstrap = createUsageHandler({ dbPath });
    bootstrap.queryUsage({ period: "all" });
    bootstrap.close?.();

    const db = new DatabaseSync(dbPath);
    db.exec(`
      INSERT INTO indexed_files (
        path, inode, mtime_ns, size, byte_offset, prefix_hash,
        project_key, project_name, session_id, session_cwd, session_name,
        first_ts, last_ts, source_kind, is_peer, parent_session_id, machine, remote
      ) VALUES (
        '/old/session.jsonl', 1, 1, 10, 0, '',
        '/workspace/alpha', 'alpha', 'sess-legacy', '/workspace/alpha', 'Legacy',
        '2026-04-01T10:00:00.000Z', '2026-05-01T12:00:00.000Z', 'host', 0, '', 'host-a', 0
      );
      INSERT INTO usage_buckets (
        file_path, day, provider, model, kind, turns,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        reasoning_tokens, total_tokens, cost_usd
      ) VALUES (
        '/old/session.jsonl', '2026-04-01', 'anthropic', 'claude-old', 'assistant',
        1, 10, 5, 0, 0, 0, 15, 1.0
      );
    `);
    db.close();
    return dbPath;
  }

  it("does not re-count legacy scanner rows when a reconnect replays historical turns", () => {
    const dbPath = legacyDb();
    const handler = createUsageHandler({ dbPath });
    try {
      const replay = [
        baseRecord({
          sessionId: "sess-legacy",
          entryId: "old-turn",
          ts: "2026-05-01T10:00:00Z",
          costUsd: 0.5,
        }),
      ];
      const fresh = [
        baseRecord({
          sessionId: "sess-legacy",
          entryId: "new-turn",
          ts: "2026-05-02T10:00:00Z",
          costUsd: 0.25,
        }),
      ];
      handler.ingestRecords(replay as any, { sessionId: "sess-legacy", machine: "host-a", remote: false });
      handler.ingestRecords([...replay, ...fresh] as any, {
        sessionId: "sess-legacy",
        machine: "host-a",
        remote: false,
      });
      const payload = handler.queryUsage({ period: "all" }) as any;
      assert.equal(payload.totals.turns, 2, "legacy turn must not be counted twice");
      assert.equal(payload.totals.cost_usd, 1.25);
      assert.equal(payload.projects[0].sessions.length, 1);
      assert.equal(payload.projects[0].sessions[0].first_ts, "2026-04-01T10:00:00.000Z");
      assert.equal(payload.projects[0].sessions[0].last_ts, "2026-05-02T10:00:00.000Z");
    } finally {
      handler.close?.();
    }
  });

  it("does not count the cache result of a replayed legacy turn", () => {
    const handler = createUsageHandler({ dbPath: legacyDb() });
    try {
      const replay = baseRecord({ sessionId: "sess-legacy", entryId: "old-turn", ts: "2026-05-01T10:00:00Z", cacheResult: "tools" });
      handler.ingestRecords([replay] as any, { sessionId: "sess-legacy", machine: "host-a", remote: false });
      const payload = handler.queryUsage({ period: "all" }) as any;
      assert.equal(payload.cache_misses.judged, 0);
    } finally {
      handler.close?.();
    }
  });

  it("applies the days filter to the SQL day window", () => {
    const tmp = makeTmpDir("usage-handler-days-");
    const dbPath = path.join(tmp, "usage.db");
    const now = new Date();
    const todayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12).toISOString();
    const old = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 2, 12).toISOString();
    const handler = createUsageHandler({ dbPath, now: () => now.getTime() });
    try {
      handler.ingestRecords(
        [
          baseRecord({ entryId: "today", ts: todayNoon, costUsd: 0.5 }),
          baseRecord({ entryId: "old", ts: old, costUsd: 0.25 }),
        ] as any,
        { sessionId: "sess-usage-1", machine: "host-a", remote: false },
      );
      const payload = handler.queryUsage({ period: "all", days: "1" }) as any;
      assert.equal(payload.totals.turns, 1);
      assert.equal(payload.totals.cost_usd, 0.5);
    } finally {
      handler.close?.();
    }
  });

  it("does not trust a shared-token peer's self-reported machine", async () => {
    const tmp = makeTmpDir("usage-handler-spoof-");
    const dbPath = path.join(tmp, "usage.db");
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      usageDbPath: dbPath,
      hubToken: "hub-secret",
      isLocalClient: () => false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [],
        loadHubToken: () => "hub-secret",
        ensureHubToken: () => "hub-secret",
      },
    });
    servers.push(server);

    const peer = await connectPeer(
      server.port,
      {
        sessionId: "spoofed-machine-session",
        project: "spoofed",
        cwd: "/tmp/spoofed",
        machine: "spoofed-machine",
        hostname: "spoofed-host",
        backend: "native",
        capabilities: ["session", "usage"],
      },
      "hub-secret",
    );
    peer.emitEvent("usage", "usage.record", {
      ...baseRecord({ entryId: "spoof-entry", cwd: "/tmp/spoofed", project: "spoofed" }),
    });
    await new Promise((r) => setTimeout(r, 250));

    const payload = server.usageHandler.queryUsage({ period: "all" }) as any;
    const session = payload.projects[0].sessions[0];
    assert.equal(session.session_id, "spoofed-machine-session");
    assert.equal(session.remote, true);
    assert.equal(session.machine, null);
    assert.notEqual(session.machine, "spoofed-machine");
    assert.notEqual(session.machine, "spoofed-host");
  });

  it("acknowledges committed usage entries to the peer", async () => {
    const tmp = makeTmpDir("usage-handler-ack-");
    const dbPath = path.join(tmp, "usage.db");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null, usageDbPath: dbPath });
    servers.push(server);
    const peer = await connectPeer(server.port, {
      sessionId: "sess-usage-1",
      project: "alpha",
      cwd: "/workspace/alpha",
      machine: "host-a",
      capabilities: ["session", "usage"],
    });
    const acks: string[][] = [];
    peer.onEvent((ev) => {
      if (ev.domain === "usage" && ev.event === "usage.ack") {
        const ids = (ev.payload as any)?.entryIds;
        if (Array.isArray(ids)) acks.push(ids.map(String));
      }
    });
    peer.emitEvent("usage", "usage.record", baseRecord());
    await waitFor(() => acks.length > 0, 4000);
    assert.deepEqual(acks[0], ["entry-1"]);
  });

  it("does not broadcast private usage events when the database write fails", async () => {
    const tmp = makeTmpDir("usage-handler-write-fail-");
    const badDbPath = path.join(tmp, "usage-db-is-a-directory");
    fs.mkdirSync(badDbPath);
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      usageDbPath: badDbPath,
    });
    servers.push(server);

    const viewer = createWsHubClient({ url: `ws://127.0.0.1:${server.port}/ws/client`, reconnect: false });
    clients.push(viewer);
    const leaked: string[] = [];
    viewer.onEvent((ev) => {
      if (ev.domain === "usage") leaked.push(ev.event);
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("viewer welcome timeout")), 4000);
      viewer.onWelcome(() => {
        clearTimeout(timer);
        resolve();
      });
      viewer.connect();
    });

    const peer = await connectPeer(server.port, {
      sessionId: "sess-write-fail",
      project: "alpha",
      cwd: "/workspace/alpha",
      machine: "host-a",
      capabilities: ["session", "usage"],
    });
    peer.emitEvent("usage", "usage.record", baseRecord({ sessionId: "sess-write-fail" }));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(leaked, [], "failed usage writes must not fall through to broadcastEvent");
  });

});
