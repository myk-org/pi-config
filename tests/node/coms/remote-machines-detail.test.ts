/** Remote peer stop records: authenticated stop, and no stop of a revived peer (#2044). */
import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import type { KillPlanEntry } from "../../../extensions/coms/coms-peers.js";
import {
  inspectRexPeersForMachine,
  markSupervisionRecordStoppedInList,
  runRemotePeerKill,
  type InspectRexPeerSupervisionRecord,
} from "../../../extensions/coms/coms-wrapper.js";
import type {
  RemoteMachineRecord,
  RemoteMachineTeardownTarget,
} from "../../../extensions/shared/remote-machines.js";
import { formatRexFailureMessage } from "../../../extensions/shared/rex-remote.js";
import { createComsHandler } from "../../../scripts/ws-hub/coms-handler.js";

interface CapturedRequest {
  method: string;
  pathname: string;
  authorization: string | undefined;
  body: Record<string, unknown> | null;
}

async function startStubStopServer(
  handler: (req: CapturedRequest) => { status: number; body: Record<string, unknown> },
): Promise<{ server: http.Server; baseUrl: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> | null = null;
      if (raw.trim()) {
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      const captured: CapturedRequest = {
        method: req.method ?? "",
        pathname: new URL(req.url ?? "/", "http://127.0.0.1").pathname,
        authorization: req.headers.authorization,
        body: parsed,
      };
      requests.push(captured);
      const reply = handler(captured);
      res.writeHead(reply.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral TCP address for stub HTTP server");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, requests };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

function makeKillEntry(overrides: Partial<KillPlanEntry> = {}): KillPlanEntry {
  return {
    name: "peer-remote-1",
    project: "demo",
    signalPid: null,
    remote: true,
    machine: "build-host",
    rexBlockId: "block:01KILL1",
    remotePid: null,
    wsTokenId: null,
    reason: "remote",
    ...overrides,
  };
}

function makeTeardownTarget(
  overrides: Partial<RemoteMachineTeardownTarget> = {},
): RemoteMachineTeardownTarget {
  return {
    alias: "build-host",
    host: "build-host.internal.example.ts.net",
    port: 22,
    user: "peer",
    ...overrides,
  };
}

function makeMachineRecord(overrides: Partial<RemoteMachineRecord> = {}): RemoteMachineRecord {
  return {
    alias: "build-host",
    host: "build-host.internal.example.ts.net",
    port: 22,
    user: "peer",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash: "sha256:fake",
    createdAt: "2026-04-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("runRemotePeerKill hub supervision stop cleanup (#2044)", () => {
  it("invokes activeHub.rpc('coms', 'supervision.mark_stopped', ...) when hub is connected", async () => {
    const entry = makeKillEntry();
    const machineRec = makeTeardownTarget();
    const rpcCalls: Array<{ domain: string; action: string; params: Record<string, unknown> }> = [];

    await runRemotePeerKill({
      entry,
      machineRec,
      activeHub: {
        isConnected: () => true,
        rpc: async (domain, action, params) => {
          rpcCalls.push({ domain, action, params });
          return { ok: true, updated: true };
        },
      },
      localHubHttpBaseUrl: "http://127.0.0.1:1",
      wsHubToken: "tok_should_not_need_http",
      killRemote: async (calledEntry, _machine, opts) => {
        assert.equal(typeof opts?.markStoppedFn, "function");
        const ok = await opts!.markStoppedFn!({
          name: calledEntry.name,
          project: calledEntry.project,
        });
        assert.equal(ok, true);
        return true;
      },
    });

    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]!.domain, "coms");
    assert.equal(rpcCalls[0]!.action, "supervision.mark_stopped");
    assert.equal(rpcCalls[0]!.params.name, entry.name);
    assert.equal(rpcCalls[0]!.params.project, entry.project);
    assert.equal(typeof rpcCalls[0]!.params.stoppedAt, "string");
    assert.equal(Number.isNaN(Date.parse(String(rpcCalls[0]!.params.stoppedAt))), false);
  });

  it("falls back to authenticated HTTP POST /api/coms/supervision/stop when RPC rejects or hub is disconnected", async () => {
    const cases = [
      {
        label: "RPC rejects",
        connected: true,
        expectRpcWarn: true,
      },
      {
        label: "hub disconnected",
        connected: false,
        expectRpcWarn: false,
      },
    ] as const;

    for (const tc of cases) {
      const { server, baseUrl, requests } = await startStubStopServer(() => ({
        status: 200,
        body: { ok: true, updated: true },
      }));
      try {
        const entry = makeKillEntry({ name: `peer-${tc.connected ? "rpc-err" : "offline"}` });
        const token = "hub_secret_token_2044";
        const warnEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
        const stoppedCallbacks: Array<{ name: string; project: string; stoppedAt: string }> = [];

        await runRemotePeerKill({
          entry,
          machineRec: makeTeardownTarget(),
          activeHub: {
            isConnected: () => tc.connected,
            rpc: async () => {
              throw new Error("ws rpc disconnected");
            },
          },
          localHubHttpBaseUrl: baseUrl,
          wsHubToken: token,
          logger: {
            warn: (event, data) => {
              warnEvents.push({ event, data });
            },
          },
          onSupervisionStopped: (params) => {
            stoppedCallbacks.push(params);
          },
          killRemote: async (calledEntry, _machine, opts) => {
            const ok = await opts!.markStoppedFn!({
              name: calledEntry.name,
              project: calledEntry.project,
            });
            assert.equal(ok, true, tc.label);
            return true;
          },
        });

        assert.equal(requests.length, 1, tc.label);
        assert.equal(requests[0]!.method, "POST", tc.label);
        assert.equal(requests[0]!.pathname, "/api/coms/supervision/stop", tc.label);
        assert.equal(requests[0]!.authorization, `Bearer ${token}`, tc.label);
        assert.equal(requests[0]!.body?.name, entry.name, tc.label);
        assert.equal(requests[0]!.body?.project, entry.project, tc.label);
        assert.equal(typeof requests[0]!.body?.stoppedAt, "string", tc.label);

        assert.deepEqual(
          stoppedCallbacks,
          [
            {
              name: entry.name,
              project: entry.project,
              stoppedAt: String(requests[0]!.body!.stoppedAt),
            },
          ],
          tc.label,
        );

        const rpcWarns = warnEvents.filter(
          (w) => w.event === "coms_peer_kill_remote_mark_stopped_rpc_failed",
        );
        assert.equal(rpcWarns.length, tc.expectRpcWarn ? 1 : 0, tc.label);
        assert.equal(
          warnEvents.some((w) => w.event === "coms_peer_kill_remote_mark_stopped_failed"),
          false,
          tc.label,
        );
      } finally {
        await closeServer(server);
      }
    }
  });
});

describe("markSupervisionRecordStoppedInList (#2044)", () => {
  it("sets stoppedAt on the matching active (project, cname) record while normalizing missing project to 'default'", () => {
    const cases: Array<{
      label: string;
      records: InspectRexPeerSupervisionRecord[];
      params: { name: string; project: string; stoppedAt: string };
      matchIndex: number;
    }> = [
      {
        label: "explicit project",
        records: [
          { cname: "peer-a", project: "demo", rexBlockId: "block:01A" },
          { cname: "peer-b", project: "demo", rexBlockId: "block:01B" },
          { cname: "peer-a", project: "other", rexBlockId: "block:01C" },
        ],
        params: { name: "peer-a", project: "demo", stoppedAt: "2026-04-19T10:00:00.000Z" },
        matchIndex: 0,
      },
      {
        label: "missing project normalized to default",
        records: [
          { cname: "peer-default", rexBlockId: "block:01DEF" },
          { cname: "peer-other", project: "demo", rexBlockId: "block:01OTH" },
        ],
        params: { name: "peer-default", project: "", stoppedAt: "2026-04-19T10:05:00.000Z" },
        matchIndex: 0,
      },
    ];

    for (const tc of cases) {
      const updated = markSupervisionRecordStoppedInList(tc.records, tc.params);
      assert.notStrictEqual(updated, tc.records, tc.label);
      assert.equal(updated[tc.matchIndex]!.stoppedAt, tc.params.stoppedAt, tc.label);
      for (let i = 0; i < tc.records.length; i++) {
        if (i === tc.matchIndex) continue;
        assert.strictEqual(updated[i], tc.records[i], `${tc.label}: untouched index ${i}`);
      }
    }
  });

  it("leaves a revived peer record untouched when expectedRexBlockId mismatches rec.rexBlockId", () => {
    const records: InspectRexPeerSupervisionRecord[] = [
      { cname: "peer-revived", project: "demo", rexBlockId: "block:01NEW" },
    ];

    const updated = markSupervisionRecordStoppedInList(records, {
      name: "peer-revived",
      project: "demo",
      stoppedAt: "2026-04-19T11:30:00.000Z",
      expectedRexBlockId: "block:01OLD",
    });

    assert.strictEqual(updated, records);
    assert.equal(updated[0]!.stoppedAt, undefined);
  });
});

describe("inspectRexPeersForMachine hub SoT, live priority, reconciliation & error summaries (#2044)", () => {
  function makeGoneBlockInspection(opts: {
    cname: string;
    blockId: string;
    livePeerKeys?: ReadonlySet<string>;
  }) {
    const rawNotFound = formatRexFailureMessage({
      action: "capture",
      target: "build-host",
      command: `rex -S build-host capture ${opts.blockId} --tail 20`,
      exitCode: 1,
      stderr: `Error: block target "${opts.blockId}" not found`,
    });
    const markedCalls: Array<{ name: string; project: string; expectedRexBlockId: string }> = [];

    const run = () =>
      inspectRexPeersForMachine({
        alias: "build-host",
        fetchRecords: async () => [
          {
            cname: opts.cname,
            project: "demo",
            remote: true,
            machine: "build-host",
            rexBlockId: opts.blockId,
          },
        ],
        ...(opts.livePeerKeys !== undefined ? { livePeerKeys: opts.livePeerKeys } : {}),
        markStopped: async (params) => {
          markedCalls.push(params);
          return true;
        },
        findMachine: () => makeMachineRecord(),
        hubRpc: async <T>() =>
          ({
            ok: true,
            capture: { ok: false, error: rawNotFound },
            process: { ok: false, error: rawNotFound },
          }) as T,
      });

    return { markedCalls, run };
  }

  it("reconciles gone block for non-live peer via markStopped with expectedRexBlockId", async () => {
    const { markedCalls, run } = makeGoneBlockInspection({
      cname: "dead-peer",
      blockId: "block:01DEAD",
      livePeerKeys: new Set(),
    });

    await run();

    assert.deepEqual(markedCalls, [
      { name: "dead-peer", project: "demo", expectedRexBlockId: "block:01DEAD" },
    ]);
  });

  it("does not invoke markStopped when a live peer has a gone Rex block", async () => {
    const { markedCalls, run } = makeGoneBlockInspection({
      cname: "live-peer",
      blockId: "block:01LIVE",
      livePeerKeys: new Set(["demo::live-peer"]),
    });

    await run();

    assert.deepEqual(markedCalls, []);
  });

  it("skips markStopped for a gone Rex block when livePeerKeys is undefined", async () => {
    const { markedCalls, run } = makeGoneBlockInspection({
      cname: "unknown-liveness-peer",
      blockId: "block:01UNK",
      livePeerKeys: undefined,
    });

    await run();

    assert.deepEqual(markedCalls, []);
  });
});

describe("createComsHandler supervision.mark_stopped expectedRexBlockId guard (#2044)", () => {
  async function seedActivePeerWithSlot() {
    const fakeHub: any = {
      getSessions: () => [],
      isPeerConnected: () => false,
      invokePeerRpc: async () => ({ ok: true }),
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null });
    const hostCtx: any = {
      callerRole: "client",
      callerSessionId: "host-session",
      isLoopback: true,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };

    await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "u1",
      domain: "coms",
      method: "supervision.upsert",
      params: {
        record: {
          cname: "peer-revived",
          project: "demo",
          remote: true,
          machine: "build-host",
          rexBlockId: "block:01NEW",
        },
      },
    });

    const slotRes: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "s1",
      domain: "coms",
      method: "slot.reserve",
      params: {
        name: "peer-revived",
        project: "demo",
        machine: "build-host",
        maxConcurrentPeers: 4,
      },
    });
    assert.equal(slotRes.allowed, true);
    const slotToken = String(slotRes.slot.token);
    return { handler, hostCtx, slotToken };
  }

  it("keeps revived supervision record active when supervision.mark_stopped has mismatched expectedRexBlockId", async () => {
    const { handler, hostCtx, slotToken } = await seedActivePeerWithSlot();
    try {
      const res: any = await handler.onRpc!(hostCtx, {
        type: "rpc.request",
        msgId: "m1",
        domain: "coms",
        method: "supervision.mark_stopped",
        params: {
          name: "peer-revived",
          project: "demo",
          expectedRexBlockId: "block:01OLD",
        },
      });

      assert.deepEqual(res, { ok: true, updated: false });
      const records = handler.getSupervisionRecords({ project: "demo" });
      assert.equal(records.length, 1);
      assert.equal(records[0]!.rexBlockId, "block:01NEW");
      assert.equal(records[0]!.stoppedAt, undefined);
      assert.equal(
        handler.getCoordinationSnapshot({ project: "demo" }).spawnSlots.some((slot) => slot.token === slotToken),
        true,
      );
    } finally {
      handler.close?.();
    }
  });

  it("sets stoppedAt on supervision.mark_stopped when expectedRexBlockId matches", async () => {
    const { handler, hostCtx, slotToken } = await seedActivePeerWithSlot();
    try {
      const stoppedAt = "2026-04-19T12:00:00.000Z";
      const res: any = await handler.onRpc!(hostCtx, {
        type: "rpc.request",
        msgId: "m3",
        domain: "coms",
        method: "supervision.mark_stopped",
        params: {
          name: "peer-revived",
          project: "demo",
          expectedRexBlockId: "block:01NEW",
          stoppedAt,
        },
      });

      assert.deepEqual(res, { ok: true, updated: true });
      const records = handler.getSupervisionRecords({ project: "demo" });
      assert.equal(records.length, 1);
      assert.equal(records[0]!.stoppedAt, stoppedAt);
      assert.equal(
        handler.getCoordinationSnapshot({ project: "demo" }).spawnSlots.some((slot) => slot.token === slotToken),
        true,
      );
    } finally {
      handler.close?.();
    }
  });
});
