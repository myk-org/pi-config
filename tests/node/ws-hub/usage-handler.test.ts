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

  it("stamps machine/remote from the hub connection and redacts paths for remote callers", async () => {
    const tmp = makeTmpDir("usage-handler-remote-");
    const dbPath = path.join(tmp, "usage.db");
    const machine = {
      alias: "mediaserver",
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

    const clientToken = server.tokenStore.mint({ role: "client" });
    const api = await httpJson(server.port, "/api/usage?period=all", {
      Authorization: `Bearer ${clientToken.token}`,
    });
    assert.equal(api.status, 200);
    const allSessions = api.body.projects.flatMap((p: any) => p.sessions);
    const session = allSessions.find((s: any) => s.session_id === "remote-sess-1");
    assert.ok(session, "hub must ignore spoofed payload sessionId");
    assert.equal(session.machine, "mediaserver");
    assert.equal(session.remote, true);
    assert.equal(session.is_peer, true);
    assert.equal(session.session_cwd, "remote-proj", "remote caller must not see host-absolute paths");
    const remoteProject = api.body.projects.find((p: any) => p.sessions.some((s: any) => s.session_id === "remote-sess-1"));
    assert.equal(remoteProject.project_key, "remote-proj");

    const native = allSessions.find((s: any) => s.session_id === "remote-native-1");
    assert.ok(native, "remote native session must be present");
    assert.equal(native.machine, "mediaserver");
    assert.equal(native.remote, true);
    assert.equal(native.is_peer, false);
    assert.equal(native.kinds.some((k: any) => k.kind === "assistant"), true);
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
});
