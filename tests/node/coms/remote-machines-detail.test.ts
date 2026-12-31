/**
 * Unit & integration tests for Issue #2044:
 * 1. Authenticated hub supervision stop cleanup in `runRemotePeerKill` and `killRemoteSupervisedPeer`.
 * 2. `inspectRexPeersForMachine` hub SoT preference, live-peer prioritization, gone-block reconciliation,
 *    and concise error summarization via `summarizeRexPeerError`.
 * 3. `buildMachineDetailRows`, `formatMachineDetailRows`, and live `createComsMachinesComponent`
 *    detail view (`OverlayScrollDetail`) wrapping with 13-space hanging indent at 80 and 100 columns.
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  buildMachineDetailRows,
  createComsMachinesComponent,
  formatMachineDetailRows,
  type ComsMachinesOverlayDeps,
  type MachineRexPeerInspectView,
  type RemoteMachineView,
} from "../../../extensions/coms/coms-machines-ui.js";
import { killRemoteSupervisedPeer, type KillPlanEntry } from "../../../extensions/coms/coms-peers.js";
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
import {
  formatRexFailureMessage,
  summarizeRexPeerError,
} from "../../../extensions/shared/rex-remote.js";
import { createComsHandler } from "../../../scripts/ws-hub/coms-handler.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*m/g;
const HANGING_INDENT = " ".repeat(13);

function stripAnsi(line: string): string {
  return line.replace(ANSI_ESCAPE_RE, "");
}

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

function makeMachineView(overrides: Partial<RemoteMachineView> = {}): RemoteMachineView {
  return {
    alias: "build-host",
    host: "build-host-compute-node-01.tailnet-west.example.ts.net",
    port: 2222,
    user: "remote-peer-runner",
    identityFile: "/home/peer/.ssh/id_ed25519_build-host_production_cluster_key",
    backend: "podman",
    maxPeers: 6,
    enabled: true,
    hasToken: true,
    verifySourceIp: false,
    createdAt: "2026-04-01T00:00:00.000Z",
    activePeers: 2,
    imageStatus: {
      targetImage: "localhost/pi-config-remote-peer:sha256-1111222233334444",
      imagePresent: true,
      syncState: "ready",
      syncMethod: "remote_build",
      remoteImages: [
        "localhost/pi-config-remote-peer:sha256-aaaa1111bbbb2222cccc3333dddd4444",
        "localhost/pi-config-remote-peer:sha256-eeee5555ffff66660000777788889999",
        "registry.internal.example.net/platform/pi-config-remote-peer:release-2026.04.19-amd64",
      ],
    },
    ...overrides,
  };
}

function makeOverlayDeps(
  machines: RemoteMachineView[],
  inspectRexPeers: (alias: string) => Promise<MachineRexPeerInspectView[]>,
): ComsMachinesOverlayDeps {
  return {
    listMachines: () => machines,
    inspectRexPeers,
    addMachine: async () => ({ ok: false, error: "unused" }),
    probeMachine: async (alias) => ({
      alias,
      backend: "podman",
      ok: true,
      rexOk: true,
      backendOk: true,
      reverseHubOk: true,
      hubProbeUrl: "http://127.0.0.1:19192/health",
      latencyMs: 5,
      versions: { podman: "5.2.0" },
      errors: [],
    }),
    setMachineEnabled: async () => ({ ok: false, error: "unused" }),
    rotateMachineToken: async () => ({ ok: false, error: "unused" }),
    removeMachine: async () => ({ ok: false, error: "unused" }),
  };
}

function collectRowLines(plainLines: readonly string[], labelPrefix: string): string[] {
  const startIdx = plainLines.findIndex((line) => line.startsWith(labelPrefix));
  assert.notEqual(startIdx, -1, `Expected row starting with ${JSON.stringify(labelPrefix)}`);
  const out = [plainLines[startIdx]!];
  for (let i = startIdx + 1; i < plainLines.length; i++) {
    const line = plainLines[i]!;
    if (!line.startsWith(HANGING_INDENT)) break;
    out.push(line);
  }
  return out;
}

describe("runRemotePeerKill & killRemoteSupervisedPeer hub supervision stop cleanup (#2044)", () => {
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

  it("calls onSupervisionStopped with the hub stoppedAt timestamp after RPC succeeds", async () => {
    const entry = makeKillEntry();
    const stoppedCallbacks: Array<{ name: string; project: string; stoppedAt: string }> = [];
    let rpcStoppedAt = "";

    await runRemotePeerKill({
      entry,
      machineRec: makeTeardownTarget(),
      activeHub: {
        isConnected: () => true,
        rpc: async (_domain, _action, params) => {
          rpcStoppedAt = String(params.stoppedAt ?? "");
          return { ok: true, updated: true };
        },
      },
      localHubHttpBaseUrl: "http://127.0.0.1:1",
      wsHubToken: "tok_should_not_need_http",
      onSupervisionStopped: (params) => {
        stoppedCallbacks.push(params);
      },
      killRemote: async (calledEntry, _machine, opts) => {
        const ok = await opts!.markStoppedFn!({
          name: calledEntry.name,
          project: calledEntry.project,
        });
        assert.equal(ok, true);
        return true;
      },
    });

    assert.deepEqual(stoppedCallbacks, [
      {
        name: entry.name,
        project: entry.project,
        stoppedAt: rpcStoppedAt,
      },
    ]);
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

  it("logs coms_peer_kill_remote_mark_stopped_failed via logger.warn when HTTP fallback returns 401 or 500", async () => {
    for (const status of [401, 500] as const) {
      const { server, baseUrl, requests } = await startStubStopServer(() => ({
        status,
        body: { ok: false, error: `http ${status}` },
      }));
      try {
        const entry = makeKillEntry({ name: `peer-http-${status}` });
        const warnEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
        let stoppedCalled = false;

        await runRemotePeerKill({
          entry,
          machineRec: makeTeardownTarget(),
          activeHub: {
            isConnected: () => false,
            rpc: async () => {
              throw new Error("should not call rpc when disconnected");
            },
          },
          localHubHttpBaseUrl: baseUrl,
          wsHubToken: "hub_token_fail_case",
          logger: {
            warn: (event, data) => {
              warnEvents.push({ event, data });
            },
          },
          onSupervisionStopped: () => {
            stoppedCalled = true;
          },
          killRemote: async (calledEntry, _machine, opts) => {
            const ok = await opts!.markStoppedFn!({
              name: calledEntry.name,
              project: calledEntry.project,
            });
            assert.equal(ok, false, `HTTP ${status}`);
            return true;
          },
        });

        assert.equal(requests.length, 1, `HTTP ${status}`);
        assert.equal(requests[0]!.authorization, "Bearer hub_token_fail_case", `HTTP ${status}`);
        assert.equal(stoppedCalled, false, `HTTP ${status}`);
        assert.deepEqual(warnEvents, [
          {
            event: "coms_peer_kill_remote_mark_stopped_failed",
            data: {
              name: entry.name,
              project: entry.project,
              machine: entry.machine,
            },
          },
        ]);
      } finally {
        await closeServer(server);
      }
    }
  });

  it("killRemoteSupervisedPeer sends wsHubToken as Authorization: Bearer on POST /api/coms/supervision/stop", async () => {
    const { server, baseUrl, requests } = await startStubStopServer(() => ({
      status: 200,
      body: { ok: true, updated: true },
    }));
    try {
      const entry = makeKillEntry({ name: "direct-kill-peer", project: "alpha", wsTokenId: null });
      const token = "direct_kill_bearer_tok_2044";

      await killRemoteSupervisedPeer(entry, undefined, {
        localHubHttpBaseUrl: baseUrl,
        wsHubToken: token,
      });

      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.method, "POST");
      assert.equal(requests[0]!.pathname, "/api/coms/supervision/stop");
      assert.equal(requests[0]!.authorization, `Bearer ${token}`);
      assert.deepEqual(requests[0]!.body, {
        name: "direct-kill-peer",
        project: "alpha",
      });
    } finally {
      await closeServer(server);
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

  it("preserves an existing stoppedAt timestamp without overwriting it", () => {
    const records: InspectRexPeerSupervisionRecord[] = [
      {
        cname: "peer-stopped",
        project: "demo",
        rexBlockId: "block:01STOP",
        stoppedAt: "2026-04-18T09:00:00.000Z",
      },
    ];

    const updated = markSupervisionRecordStoppedInList(records, {
      name: "peer-stopped",
      project: "demo",
      stoppedAt: "2026-04-19T12:00:00.000Z",
    });

    assert.strictEqual(updated, records);
    assert.equal(updated[0]!.stoppedAt, "2026-04-18T09:00:00.000Z");
  });

  it("updates the matching record when expectedRexBlockId matches rec.rexBlockId", () => {
    const records: InspectRexPeerSupervisionRecord[] = [
      { cname: "peer-a", project: "demo", rexBlockId: "block:01MATCH" },
      { cname: "peer-b", project: "demo", rexBlockId: "block:01OTHER" },
    ];

    const updated = markSupervisionRecordStoppedInList(records, {
      name: "peer-a",
      project: "demo",
      stoppedAt: "2026-04-19T11:00:00.000Z",
      expectedRexBlockId: "block:01MATCH",
    });

    assert.notStrictEqual(updated, records);
    assert.equal(updated[0]!.stoppedAt, "2026-04-19T11:00:00.000Z");
    assert.strictEqual(updated[1], records[1]);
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
  function okPeerLogsRpc(inspectedBlocks?: string[]) {
    return async <T>(_domain: "machines", action: string, params: Record<string, unknown>) => {
      assert.equal(action, "peer_logs");
      inspectedBlocks?.push(String(params.blockId));
      return {
        ok: true,
        capture: { ok: true, text: `tail for ${String(params.blockId)}` },
        process: { ok: true, running: true, lastExit: null },
      } as T;
    };
  }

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

  it("prefers authoritative fetchRecords over stale records", async () => {
    const staleRecords: InspectRexPeerSupervisionRecord[] = [
      {
        cname: "stale-cached-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01STALE",
      },
    ];
    const authoritativeRecords: InspectRexPeerSupervisionRecord[] = [
      {
        cname: "fresh-hub-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01FRESH",
      },
    ];

    const inspectedBlocks: string[] = [];
    const results = await inspectRexPeersForMachine({
      alias: "build-host",
      records: staleRecords,
      fetchRecords: async () => authoritativeRecords,
      findMachine: () => makeMachineRecord(),
      hubRpc: okPeerLogsRpc(inspectedBlocks),
    });

    assert.deepEqual(inspectedBlocks, ["block:01FRESH"]);
    assert.deepEqual(
      results.map((r) => ({ name: r.name, rexBlockId: r.rexBlockId, running: r.running })),
      [{ name: "fresh-hub-peer", rexBlockId: "block:01FRESH", running: true }],
    );
  });

  it("excludes retired supervision records (stopped, exited, failed) from inspection", async () => {
    const records: InspectRexPeerSupervisionRecord[] = [
      {
        cname: "active-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01ACTIVE",
      },
      {
        cname: "stopped-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01STOPPED",
        stoppedAt: "2026-04-18T10:00:00.000Z",
      },
      {
        cname: "exited-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01EXITED",
        exitedAt: "2026-04-18T10:01:00.000Z",
      },
      {
        cname: "failed-peer",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01FAILED",
        failedAt: "2026-04-18T10:02:00.000Z",
      },
    ];

    const inspectedBlocks: string[] = [];
    const results = await inspectRexPeersForMachine({
      alias: "build-host",
      fetchRecords: async () => records,
      findMachine: () => makeMachineRecord(),
      hubRpc: okPeerLogsRpc(inspectedBlocks),
    });

    assert.deepEqual(inspectedBlocks, ["block:01ACTIVE"]);
    assert.deepEqual(
      results.map((r) => r.name),
      ["active-peer"],
    );
  });

  it("prioritizes livePeerKeys ahead of non-live active peers", async () => {
    const records: InspectRexPeerSupervisionRecord[] = [
      {
        cname: "nonlive-active",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01NONLIVE",
      },
      {
        cname: "live-connected",
        project: "demo",
        remote: true,
        machine: "build-host",
        rexBlockId: "block:01LIVE",
      },
    ];

    const inspectedBlocks: string[] = [];
    const results = await inspectRexPeersForMachine({
      alias: "build-host",
      fetchRecords: async () => records,
      livePeerKeys: new Set(["demo::live-connected"]),
      findMachine: () => makeMachineRecord(),
      hubRpc: okPeerLogsRpc(inspectedBlocks),
    });

    assert.deepEqual(inspectedBlocks, ["block:01LIVE", "block:01NONLIVE"]);
    assert.deepEqual(
      results.map((r) => ({ name: r.name, rexBlockId: r.rexBlockId, running: r.running })),
      [
        { name: "live-connected", rexBlockId: "block:01LIVE", running: true },
        { name: "nonlive-active", rexBlockId: "block:01NONLIVE", running: true },
      ],
    );
  });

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

  it("omits reconciled non-live gone-block peer from inspection results", async () => {
    const { run } = makeGoneBlockInspection({
      cname: "dead-peer",
      blockId: "block:01DEAD",
      livePeerKeys: new Set(),
    });

    const results = await run();

    assert.deepEqual(results, []);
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

  it("returns concise 'Rex block exited or not found' error for a live peer with a gone Rex block", async () => {
    const { run } = makeGoneBlockInspection({
      cname: "live-peer",
      blockId: "block:01LIVE",
      livePeerKeys: new Set(["demo::live-peer"]),
    });

    const results = await run();

    assert.equal(results.length, 1);
    assert.equal(results[0]!.error, "Rex block exited or not found");
    assert.equal(results[0]!.error!.includes("Command:"), false);
    assert.equal(results[0]!.error!.includes("Stderr:"), false);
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

  it("returns concise 'Rex block exited or not found' error for a gone Rex block when livePeerKeys is undefined", async () => {
    const { run } = makeGoneBlockInspection({
      cname: "unknown-liveness-peer",
      blockId: "block:01UNK",
      livePeerKeys: undefined,
    });

    const results = await run();

    assert.equal(results.length, 1);
    assert.equal(results[0]!.error, "Rex block exited or not found");
    assert.equal(results[0]!.error!.includes("Command:"), false);
    assert.equal(results[0]!.error!.includes("Stderr:"), false);
  });

  it("summarizes verbose formatRexFailureMessage errors via summarizeRexPeerError", () => {
    const cases = [
      {
        label: "timeout",
        stderr: "ETIMEDOUT waiting for remote rex server",
        expected: "Rex inspection timed out",
      },
      {
        label: "ssh connection refused",
        stderr: "ssh: connect to host 10.0.0.5 port 22: Connection refused",
        expected: "SSH/Rex unreachable (connection refused)",
      },
      {
        label: "generic stderr",
        stderr: "Error: podman socket temporarily busy on build-host",
        expected: "podman socket temporarily busy on build-host",
      },
    ] as const;

    for (const tc of cases) {
      const verbose = formatRexFailureMessage({
        action: "capture",
        target: "build-host",
        command: "rex -S build-host capture block:01ERR --tail 20",
        exitCode: 1,
        stderr: tc.stderr,
      });

      const directSummary = summarizeRexPeerError(verbose);
      assert.equal(directSummary, tc.expected, `direct summarize (${tc.label})`);
      assert.equal(directSummary.includes("Command:"), false, tc.label);
      assert.equal(directSummary.includes("Stderr:"), false, tc.label);
      assert.equal(directSummary.includes("https://"), false, tc.label);
    }
  });

  it("surfaces summarized Rex errors from inspectRexPeersForMachine without verbose CLI framing", async () => {
    const cases = [
      {
        label: "timeout",
        stderr: "ETIMEDOUT waiting for remote rex server",
        expected: "Rex inspection timed out",
      },
      {
        label: "ssh connection refused",
        stderr: "ssh: connect to host 10.0.0.5 port 22: Connection refused",
        expected: "SSH/Rex unreachable (connection refused)",
      },
      {
        label: "generic stderr",
        stderr: "Error: podman socket temporarily busy on build-host",
        expected: "podman socket temporarily busy on build-host",
      },
    ] as const;

    for (const tc of cases) {
      const verbose = formatRexFailureMessage({
        action: "capture",
        target: "build-host",
        command: "rex -S build-host capture block:01ERR --tail 20",
        exitCode: 1,
        stderr: tc.stderr,
      });

      const inspected = await inspectRexPeersForMachine({
        alias: "build-host",
        fetchRecords: async () => [
          {
            cname: "err-peer",
            project: "demo",
            remote: true,
            machine: "build-host",
            rexBlockId: "block:01ERR",
          },
        ],
        findMachine: () => makeMachineRecord(),
        hubRpc: async <T>() =>
          ({
            ok: true,
            capture: { ok: false, error: verbose },
            process: { ok: false, error: verbose },
          }) as T,
      });

      assert.equal(inspected.length, 1, tc.label);
      assert.equal(inspected[0]!.error, tc.expected, `inspectRexPeersForMachine (${tc.label})`);
      assert.equal(inspected[0]!.error!.includes("Command:"), false, tc.label);
      assert.equal(inspected[0]!.error!.includes("https://"), false, tc.label);
    }
  });

  it("surfaces filesystem permission denied stderr without misclassifying as SSH auth failure", () => {
    const verbose = formatRexFailureMessage({
      action: "capture",
      target: "build-host",
      command: "rex -S build-host capture block:01PERM --tail 20",
      exitCode: 1,
      stderr: "Error: open /var/lib/foo: permission denied",
    });

    const summary = summarizeRexPeerError(verbose);
    assert.notEqual(summary, "SSH/Rex unreachable (authentication failed)");
    assert.equal(summary, "open /var/lib/foo: permission denied");
  });

  it("maps genuine SSH authentication failure to 'SSH/Rex unreachable (authentication failed)'", () => {
    const verbose = formatRexFailureMessage({
      action: "capture",
      target: "build-host",
      command: "rex -S build-host capture block:01AUTH --tail 20",
      exitCode: 255,
      stderr: "Permission denied (publickey,password).",
    });

    assert.equal(summarizeRexPeerError(verbose), "SSH/Rex unreachable (authentication failed)");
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
    const { handler, hostCtx } = await seedActivePeerWithSlot();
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
    } finally {
      handler.close?.();
    }
  });

  it("preserves matching spawn slot when supervision.mark_stopped has mismatched expectedRexBlockId", async () => {
    const { handler, hostCtx, slotToken } = await seedActivePeerWithSlot();
    try {
      await handler.onRpc!(hostCtx, {
        type: "rpc.request",
        msgId: "m2",
        domain: "coms",
        method: "supervision.mark_stopped",
        params: {
          name: "peer-revived",
          project: "demo",
          expectedRexBlockId: "block:01OLD",
        },
      });

      const snapshot = handler.getCoordinationSnapshot({ project: "demo" });
      assert.equal(
        snapshot.spawnSlots.some((slot) => slot.token === slotToken),
        true,
      );
    } finally {
      handler.close?.();
    }
  });

  it("sets stoppedAt on supervision.mark_stopped when expectedRexBlockId matches", async () => {
    const { handler, hostCtx } = await seedActivePeerWithSlot();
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
    } finally {
      handler.close?.();
    }
  });

  it("retains in-flight replacement spawn slot when supervision.mark_stopped matches expectedRexBlockId", async () => {
    const { handler, hostCtx, slotToken } = await seedActivePeerWithSlot();
    try {
      await handler.onRpc!(hostCtx, {
        type: "rpc.request",
        msgId: "m4",
        domain: "coms",
        method: "supervision.mark_stopped",
        params: {
          name: "peer-revived",
          project: "demo",
          expectedRexBlockId: "block:01NEW",
          stoppedAt: "2026-04-19T12:00:00.000Z",
        },
      });

      const snapshot = handler.getCoordinationSnapshot({ project: "demo" });
      assert.equal(
        snapshot.spawnSlots.some((slot) => slot.token === slotToken),
        true,
      );
    } finally {
      handler.close?.();
    }
  });
});

describe("Machine detail rows formatting and OverlayScrollDetail wrapping (#2044)", () => {
  const verboseConnRefused = formatRexFailureMessage({
    action: "capture",
    target: "build-host",
    command: "rex -S build-host capture block:01CONN --tail 20",
    exitCode: 1,
    stderr: "Error: connection refused",
  });

  const verboseLongGeneric = formatRexFailureMessage({
    action: "capture",
    target: "build-host",
    command: "rex -S build-host capture block:01LONG --tail 20",
    exitCode: 1,
    stderr:
      "Error: remote container daemon inspection failed because podman socket on build-host-west-01 did not answer before deadline",
  });

  const fixturePeers: MachineRexPeerInspectView[] = [
    {
      name: "peer-conn-err",
      project: "demo",
      rexBlockId: "block:01CONN",
      running: false,
      lastExit: 1,
      scrollbackTail: null,
      error: verboseConnRefused,
    },
    {
      name: "peer-long-err",
      project: "demo",
      rexBlockId: "block:01LONG",
      running: false,
      lastExit: 1,
      scrollbackTail: null,
      error: verboseLongGeneric,
    },
  ];

  function assertDetailLinesAtWidth(lines: readonly string[], width: number, context: string): void {
    for (const line of lines) {
      assert.ok(
        visibleWidth(line) <= width,
        `${context} (width=${width}): line overflows (${visibleWidth(line)} > ${width}): ${JSON.stringify(line)}`,
      );
    }

    const plain = lines.map((line) => stripAnsi(line).replace(/^│ | *│$/g, ""));
    const fullText = plain.join("\n");
    assert.equal(fullText.includes("Command:"), false, `${context}: must not dump raw Command:`);
    assert.equal(fullText.includes("Stderr:"), false, `${context}: must not dump raw Stderr:`);

    // Remote imgs wraps across multiple lines with 13-space hanging indent and never to column 0
    const remoteImgsLines = collectRowLines(plain, "Remote imgs  ");
    assert.ok(
      remoteImgsLines.length >= 3,
      `${context} (width=${width}): expected Remote imgs to wrap across >=3 lines, got ${remoteImgsLines.length}`,
    );
    for (let i = 1; i < remoteImgsLines.length; i++) {
      const cont = remoteImgsLines[i]!;
      assert.ok(
        cont.startsWith(HANGING_INDENT) && cont.slice(13).trim().length > 0,
        `${context} (width=${width}): Remote imgs continuation ${i} missing 13-space indent: ${JSON.stringify(cont)}`,
      );
    }
    const remoteImgsStart = plain.findIndex((l) => l.startsWith("Remote imgs  "));
    const lineAfterRemoteImgs = plain[remoteImgsStart + remoteImgsLines.length] ?? "";
    assert.equal(
      lineAfterRemoteImgs.startsWith("localhost/") || lineAfterRemoteImgs.startsWith("registry."),
      false,
      `${context} (width=${width}): Remote imgs fragment wrapped to column 0: ${JSON.stringify(lineAfterRemoteImgs)}`,
    );

    // Rex base wraps cleanly with 13-space hanging indent when > valueWidth
    const rexBaseLines = collectRowLines(plain, "Rex base     ");
    assert.ok(
      rexBaseLines.length >= 2,
      `${context} (width=${width}): expected long Rex base to wrap across >=2 lines`,
    );
    for (let i = 1; i < rexBaseLines.length; i++) {
      assert.ok(
        rexBaseLines[i]!.startsWith(HANGING_INDENT),
        `${context} (width=${width}): Rex base continuation ${i} missing 13-space indent`,
      );
    }

    // Peer err rows render concise summary and wrap with 13-space hanging indent when multi-line
    const peerErrIndices = plain
      .map((line, idx) => (line.startsWith("Peer err     ") ? idx : -1))
      .filter((idx) => idx >= 0);
    assert.equal(peerErrIndices.length, 2, `${context} (width=${width}): expected 2 Peer err rows`);

    const firstErrBlock = collectRowLines(plain.slice(peerErrIndices[0]!), "Peer err     ");
    const firstErrText = firstErrBlock.map((l, idx) => (idx === 0 ? l.slice(13) : l.trim())).join(" ");
    assert.ok(
      firstErrText.includes("SSH/Rex unreachable") && firstErrText.includes("connection refused"),
      `${context} (width=${width}): unexpected first Peer err summary: ${JSON.stringify(firstErrText)}`,
    );

    const secondErrBlock = collectRowLines(plain.slice(peerErrIndices[1]!), "Peer err     ");
    assert.ok(
      secondErrBlock.length >= 2,
      `${context} (width=${width}): expected long Peer err to wrap across >=2 lines`,
    );
    for (let i = 1; i < secondErrBlock.length; i++) {
      assert.ok(
        secondErrBlock[i]!.startsWith(HANGING_INDENT) && secondErrBlock[i]!.slice(13).trim().length > 0,
        `${context} (width=${width}): Peer err continuation ${i} missing 13-space indent: ${JSON.stringify(secondErrBlock[i])}`,
      );
    }
  }

  it("wraps formatMachineDetailRows(buildMachineDetailRows(...)) cleanly at 80/100 columns", () => {
    const machine = makeMachineView();
    const rows = buildMachineDetailRows(
      machine,
      "hub-token-example-12345",
      "ws://100.64.0.10:19192",
      undefined,
      fixturePeers,
      false,
    );

    const theme = fakeTheme({
      fg: (_color, value) => `\x1b[2m${value}\x1b[0m`,
    });

    for (const width of [80, 100] as const) {
      const rendered = formatMachineDetailRows(rows, theme, width);
      assertDetailLinesAtWidth(rendered, width, "formatMachineDetailRows");
    }
  });

  it("wraps createComsMachinesComponent detail view (Enter -> OverlayScrollDetail) cleanly at 80/100 columns", async () => {
    const machine = makeMachineView();
    const comp = createComsMachinesComponent(
      fakeTui({ rows: 80 }),
      fakeTheme({
        fg: (_color, value) => `\x1b[2m${value}\x1b[0m`,
      }),
      fakeKeybindings(),
      makeOverlayDeps([machine], async () => fixturePeers),
      {
        onClose: () => {},
        initialMachines: [machine],
        initialHubToken: "hub-token-example-12345",
        initialHubWsUrl: "ws://100.64.0.10:19192",
      },
    );

    try {
      // Open detail view for the selected machine row
      comp.handleInput!("\r");
      // Flush microtasks so inspectRexPeers resolves and invalidates OverlayScrollDetail
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));

      for (const width of [80, 100] as const) {
        const frame = comp.render(width);
        assertDetailLinesAtWidth(frame, width, "createComsMachinesComponent detail view");
      }
    } finally {
      comp.dispose?.();
    }
  });
});
