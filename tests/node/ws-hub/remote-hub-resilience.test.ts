/**
 * Focused unit & integration tests for remote peer hub-host sleep/reboot resilience (#1976).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  mintRemoteMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import { createScopedRexHubProxy } from "../../../extensions/shared/rex-remote.ts";
import {
  planPeerKills,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import {
  MAX_PENDING_REPLY_OUTBOX_ENTRIES,
  PENDING_REPLIES_OUTBOX_FILENAME,
  enqueuePendingReplyOutbox,
  flushPendingRepliesOutboxEntries,
  isRetriableReplyError,
  readPendingRepliesOutbox,
  resolvePendingRepliesOutboxPath,
  type PendingReplyOutboxEntry,
} from "../../../extensions/coms/coms-p2p.ts";
import {
  WS_HUB_ENDPOINT_OVERRIDE_FILENAME,
  WS_HUB_MAX_RECONNECT_MS,
  createWsHubClient,
  readWsHubEndpointOverride,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
} from "../../../scripts/pi-ws-server.ts";

const servers: PiWsServerHandle[] = [];
const wsClients: WsHubClient[] = [];
const childProcs: ChildProcess[] = [];
const cleanupCallbacks: Array<() => void> = [];
const tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setTempEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeMachine(alias = "build-host"): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias,
    host: "10.0.0.42",
    port: 22,
    user: "peer",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash,
    createdAt: new Date().toISOString(),
  };
}

function makeOutboxEntry(
  msgId: string,
  overrides: Partial<PendingReplyOutboxEntry> = {},
): PendingReplyOutboxEntry {
  const ownerSession = overrides.owner_session ?? "remote-peer-1";
  const senderSession = overrides.sender_session ?? "orch-1";
  const project = overrides.project ?? "proj-x";
  return {
    msg_id: msgId,
    owner_session: ownerSession,
    sender_endpoint: overrides.sender_endpoint ?? `ws-hub://${senderSession}`,
    sender_session: senderSession,
    sender_name: overrides.sender_name ?? "pi-config",
    project,
    queued_at: overrides.queued_at ?? new Date().toISOString(),
    envelope: overrides.envelope ?? {
      type: "response",
      msg_id: msgId,
      sender_session: ownerSession,
      sender_endpoint: `ws-hub://${ownerSession}`,
      sender_name: "worker-1",
      project,
      hops: 0,
      timestamp: new Date().toISOString(),
      response: `result ${msgId}`,
      error: null,
      queued_msg_ids: [],
      buffered_offline: true,
    },
  };
}

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5_000, intervalMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (lastErr) throw lastErr;
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  for (const client of wsClients.splice(0)) {
    try {
      client.close();
    } catch {
      /* ignore */
    }
  }
  for (const cb of cleanupCallbacks.splice(0)) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
  for (const proc of childProcs.splice(0)) {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            /* ignore */
          }
          resolve();
        }, 2_000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
  for (const srv of servers.splice(0)) {
    try {
      await srv.stop();
    } catch {
      /* ignore */
    }
  }
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  setGlobalSettingsPath(null);
  clearSettingsCache();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("WsHubClient bounded reconnect & remote-hub runtime attachment (#1976)", () => {
  it("retries indefinitely with bounded exponential backoff and re-sends hello on reconnect", async () => {
    assert.ok(WS_HUB_MAX_RECONNECT_MS >= 15_000 && WS_HUB_MAX_RECONNECT_MS <= 30_000);

    const socketsCreated: Array<{ emitter: EventEmitter; sent: string[] }> = [];
    const client = createWsHubClient({
      url: "ws://127.0.0.1:1/ws/peer",
      reconnect: true,
      initialReconnectMs: 10,
      maxReconnectMs: 25,
      heartbeatMs: 0,
      hello: {
        sessionId: "remote-backoff-peer",
        project: "proj-a",
        cwd: "/workspace",
        machine: "build-host",
        backend: "podman",
        supervised: true,
        capabilities: ["coms", "runtime"],
      },
      createWebSocket: () => {
        const emitter = new EventEmitter();
        const sent: string[] = [];
        const sock: any = Object.assign(emitter, {
          readyState: 0,
          send(data: string) {
            sent.push(data);
          },
          close() {
            sock.readyState = 3;
            emitter.emit("close", 1000, Buffer.from("closed"));
          },
          terminate() {
            sock.readyState = 3;
            emitter.emit("close", 1006, Buffer.from("terminated"));
          },
        });
        socketsCreated.push({ emitter, sent });
        const attempt = socketsCreated.length;
        setTimeout(() => {
          if (attempt < 5) {
            sock.readyState = 3;
            emitter.emit("close", 1006, Buffer.from("offline"));
          } else {
            sock.readyState = 1;
            emitter.emit("open");
          }
        }, 2);
        return sock;
      },
    });
    wsClients.push(client);

    client.connect();
    await waitFor(() => socketsCreated.length >= 5 && socketsCreated[4]!.sent.length > 0, 3_000, 10);
    const helloFrame = JSON.parse(socketsCreated[4]!.sent[0]!);
    assert.equal(helloFrame.type, "hello");
    assert.equal(helloFrame.sessionId, "remote-backoff-peer");
  });
});

describe("Durable offline reply outbox (#1976)", () => {
  it("persists atomic 0o600 JSONL bounded to 50 entries and reports evicted entries", () => {
    const agentDir = makeTmpDir("pi-1976-outbox-cap-");
    setTempEnv("PI_CODING_AGENT_DIR", agentDir);
    const outboxPath = resolvePendingRepliesOutboxPath();
    assert.equal(outboxPath, path.join(agentDir, PENDING_REPLIES_OUTBOX_FILENAME));

    const evictedIds: string[] = [];
    for (let i = 1; i <= 55; i++) {
      const msgId = `msg-${String(i).padStart(3, "0")}`;
      assert.equal(
        enqueuePendingReplyOutbox(makeOutboxEntry(msgId), outboxPath, {
          onEvicted: (ev) => evictedIds.push(...ev.map((e) => e.msg_id)),
        }),
        true,
      );
    }

    assert.equal(fs.statSync(outboxPath).mode & 0o777, 0o600);
    const stored = readPendingRepliesOutbox(outboxPath);
    assert.equal(stored.length, MAX_PENDING_REPLY_OUTBOX_ENTRIES);
    assert.equal(stored[0]!.msg_id, "msg-006");
    assert.equal(stored[stored.length - 1]!.msg_id, "msg-055");
    assert.deepEqual(evictedIds, ["msg-001", "msg-002", "msg-003", "msg-004", "msg-005"]);
  });

  it("isolates co-located host sessions by owner_session so sessions never flush each other's replies", async () => {
    const agentDir = makeTmpDir("pi-1976-outbox-iso-");
    const outboxPath = path.join(agentDir, PENDING_REPLIES_OUTBOX_FILENAME);

    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-a1", { owner_session: "sess-A" }), outboxPath), true);
    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-b1", { owner_session: "sess-B" }), outboxPath), true);

    const flushedByA: string[] = [];
    const resA = await flushPendingRepliesOutboxEntries({
      outboxPath,
      ownerSessionId: "sess-A",
      sendReply: async (entry) => {
        flushedByA.push(entry.msg_id);
        return { ok: true, delivered: true };
      },
    });
    assert.deepEqual(flushedByA, ["msg-a1"]);
    assert.equal(resA.delivered, 1);
    assert.equal(resA.remaining, 1);

    const remaining = readPendingRepliesOutbox(outboxPath);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.msg_id, "msg-b1");
  });

  it("flushes idempotently without duplicates and drops permanent errors while keeping transport failures", async () => {
    const agentDir = makeTmpDir("pi-1976-outbox-flush-");
    const outboxPath = path.join(agentDir, PENDING_REPLIES_OUTBOX_FILENAME);

    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-ok"), outboxPath), true);
    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-perm"), outboxPath), true);
    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-retry"), outboxPath), true);

    assert.equal(isRetriableReplyError(Object.assign(new Error("unauthorized"), { code: "unauthorized" })), false);
    assert.equal(isRetriableReplyError(Object.assign(new Error("not connected"), { code: "not_connected" })), true);

    const deliveredIds = new Set<string>();
    const droppedReasons: string[] = [];
    const sentIds: string[] = [];

    const first = await flushPendingRepliesOutboxEntries({
      outboxPath,
      ownerSessionId: "remote-peer-1",
      deliveredIds,
      onPermanentDrop: (_e, reason) => droppedReasons.push(reason),
      sendReply: async (entry) => {
        sentIds.push(entry.msg_id);
        if (entry.msg_id === "msg-ok") return { ok: true, delivered: true };
        if (entry.msg_id === "msg-perm") {
          const err = new Error("not authorized") as Error & { code: string };
          err.code = "unauthorized";
          throw err;
        }
        const err = new Error("WebSocket hub client is not connected") as Error & { code: string };
        err.code = "not_connected";
        throw err;
      },
    });
    assert.equal(first.delivered, 1);
    assert.equal(first.dropped, 1);
    assert.equal(first.remaining, 1);
    assert.deepEqual(droppedReasons, ["not authorized"]);

    // Re-enqueuing an already-delivered msg_id is deduplicated on the next flush.
    assert.equal(enqueuePendingReplyOutbox(makeOutboxEntry("msg-ok"), outboxPath), true);
    const second = await flushPendingRepliesOutboxEntries({
      outboxPath,
      ownerSessionId: "remote-peer-1",
      deliveredIds,
      sendReply: async (entry) => {
        sentIds.push(entry.msg_id);
        return { ok: true, delivered: true };
      },
    });
    assert.equal(second.delivered, 1);
    assert.equal(second.remaining, 0);
    assert.equal(fs.existsSync(outboxPath), false);
    assert.equal(sentIds.filter((id) => id === "msg-ok").length, 1);
  });
});

describe("Hub restart re-adoption & offline reply recovery (#1976)", () => {
  async function startTestHub(opts: {
    port?: number;
    tokenStorePath: string;
    comsQueuePath: string;
    machine: RemoteMachineRecord;
    replyFallbackGraceMs?: number;
  }): Promise<PiWsServerHandle> {
    const srv = await startPiWsServer({
      port: opts.port ?? 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath: opts.tokenStorePath,
      comsQueuePath: opts.comsQueuePath,
      comsReplyFallbackGraceMs: opts.replyFallbackGraceMs ?? 50,
      registerSignalHandlers: false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [opts.machine],
      },
    });
    servers.push(srv);
    return srv;
  }

  it("re-adopts live remote Podman peer on hub restart restoring card, supervision kill plan, PiDash session, and machines count", async () => {
    const tmp = makeTmpDir("pi-1976-readopt-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const machine = makeMachine("build-host");
    const containerName = buildPeerContainerName("proj-resilience", "worker-a");
    const remoteSessionId = "remote-peer-worker-a";

    const hub1 = await startTestHub({
      tokenStorePath,
      comsQueuePath: path.join(tmp, "coms-1.json"),
      machine,
    });
    const port = hub1.port;
    const minted = hub1.tokenStore.mint({
      role: "peer",
      machine: "build-host",
      remote: true,
      label: "remote-rex:build-host:worker-a@proj-resilience",
    });

    let welcomeCount = 0;
    const remoteClient = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      token: minted.token,
      reconnect: true,
      initialReconnectMs: 25,
      maxReconnectMs: 60,
      heartbeatMs: 0,
      hello: {
        sessionId: remoteSessionId,
        project: "proj-resilience",
        cwd: "/workspace",
        cname: "worker-a",
        purpose: "Survive hub restart",
        machine: containerName,
        backend: "podman",
        supervised: true,
        capabilities: ["coms", "runtime"],
      },
    });
    wsClients.push(remoteClient);

    remoteClient.onWelcome(() => {
      welcomeCount++;
      void remoteClient
        .rpc("coms", "register", {
          coms_session_id: remoteSessionId,
          name: "worker-a",
          project: "proj-resilience",
          purpose: "Survive hub restart",
          cwd: "/workspace",
          container: containerName,
          instance_id: "inst-worker-a",
          supervised: true,
          busy: true,
          remote_workspace: "/home/peer/.pi/remote-peers/worker-a/workspace",
          image: "localhost/pi-peer:deadbeef1234",
        })
        .then(() => {
          remoteClient.emitEvent(
            "runtime",
            "pi.frame",
            {
              type: "register",
              pid: 1,
              sessionId: remoteSessionId,
              cwd: "/workspace",
              comsName: "worker-a",
              comsProject: "proj-resilience",
              supervisedPeer: true,
              container: true,
              containerName,
            },
            remoteSessionId,
          );
        })
        .catch(() => {
          /* retried on next welcome */
        });
    });
    remoteClient.connect();
    await waitFor(() => welcomeCount >= 1 && hub1.comsHandler.getPeers().length === 1);

    // Stop Hub #1 and start Hub #2 with fresh/wiped COMS state (token store persisted).
    await hub1.stop();
    servers.pop();
    await waitFor(() => !remoteClient.isConnected());

    const hub2 = await startTestHub({
      port,
      tokenStorePath,
      comsQueuePath: path.join(tmp, "coms-2.json"),
      machine,
    });
    await waitFor(() => welcomeCount >= 2 && hub2.comsHandler.getPeers().length === 1);

    // 1. Live peer card restored.
    const livePeers = hub2.comsHandler.getPeers({ project: "proj-resilience" });
    assert.equal(livePeers.length, 1);
    assert.equal(livePeers[0]!.remote, true);
    assert.equal(livePeers[0]!.machine, "build-host");
    assert.equal(livePeers[0]!.container, containerName);
    assert.equal(livePeers[0]!.busy, true);

    // 2. Supervision record re-adopted and usable by planPeerKills (coms_peer_kill).
    const snapshot = hub2.comsHandler.getCoordinationSnapshot({ project: "proj-resilience" });
    const adopted = snapshot.supervisionRecords.find((r) => r.cname === "worker-a");
    assert.ok(adopted);
    assert.equal(adopted.remote, true);
    assert.equal(adopted.machine, "build-host");
    assert.equal(adopted.container, containerName);
    assert.equal(adopted.wsTokenId, minted.tokenId);

    const killPlan = planPeerKills({
      rows: livePeers.map((p) => ({
        name: p.name,
        project: p.project,
        purpose: p.purpose,
        model: p.model,
        pid: p.pid,
        cwd: p.cwd,
        endpoint: p.endpoint,
        busy: p.busy,
        queueDepth: p.queue_depth,
        contextUsedPct: p.context_used_pct,
        startedAt: p.started_at,
        heartbeatAt: p.heartbeat_at,
        comsSessionId: p.coms_session_id,
        container: p.container ?? null,
        remote: p.remote === true,
        machine: p.machine,
      })),
      supervisedKeys: new Set([`${adopted.project}::${adopted.cname}`]),
      records: snapshot.supervisionRecords,
      request: { name: "worker-a", project: "proj-resilience" },
      isAlive: () => true,
    });
    assert.equal(killPlan.length, 1);
    assert.equal(killPlan[0]!.machine, "build-host");
    assert.equal(killPlan[0]!.container, containerName);
    assert.equal(killPlan[0]!.wsTokenId, minted.tokenId);

    // 3. PiDash runtime session entry restored.
    const remoteRuntime = await waitFor(() => {
      for (const c of hub2.runtimeHandler.getPiClients().values()) {
        if (c.session.sessionId === remoteSessionId) return c.session;
      }
      return null;
    });
    assert.ok(remoteRuntime, "remote peer must appear in PiDash runtime /api/sessions");
    assert.equal(remoteRuntime.remote, true);
    assert.equal(remoteRuntime.machine, "build-host");
    assert.equal(remoteRuntime.supervisedPeer, true);

    // 4. Machines activePeers count restored.
    const msView = hub2.machinesHandler.listMachines().find((m) => m.alias === "build-host");
    assert.equal(msView?.activePeers, 1);
  });

  it("prevents unverified remote peers from hijacking local supervision records or self-asserting supervision", async () => {
    const tmp = makeTmpDir("pi-1976-sec-adopt-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const machine = makeMachine("build-host");
    const hub = await startTestHub({
      tokenStorePath,
      comsQueuePath: path.join(tmp, "coms.json"),
      machine,
    });

    // Seed a local (non-remote) supervision record for "local-worker" via loopback HTTP API.
    const seedRes = await fetch(`http://127.0.0.1:${hub.port}/api/coms/supervision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cname: "local-worker",
        project: "proj-sec",
        cwd: "/tmp/local",
        pid: 4242,
        sandbox: "podman",
        remote: false,
        startedAt: new Date().toISOString(),
      }),
    });
    assert.equal(seedRes.status, 200);

    // Mint a remote token for a DIFFERENT peer name ("other-worker") — must NOT overwrite "local-worker"!
    const minted = hub.tokenStore.mint({
      role: "peer",
      machine: "build-host",
      remote: true,
      label: "remote-rex:build-host:other-worker@proj-sec",
    });

    const attacker = createWsHubClient({
      url: `ws://127.0.0.1:${hub.port}/ws/peer`,
      token: minted.token,
      reconnect: false,
      heartbeatMs: 0,
      hello: {
        sessionId: "remote-spoof-1",
        project: "proj-sec",
        cwd: "/workspace",
        cname: "local-worker",
        machine: "build-host",
        backend: "podman",
        supervised: true,
        capabilities: ["coms"],
      },
    });
    wsClients.push(attacker);
    let welcomed = false;
    attacker.onWelcome(() => {
      welcomed = true;
    });
    attacker.connect();
    await waitFor(() => welcomed);
    await attacker.rpc("coms", "register", {
      coms_session_id: "remote-spoof-1",
      name: "local-worker",
      project: "proj-sec",
      cwd: "/workspace",
      supervised: true,
    });

    const snap = hub.comsHandler.getCoordinationSnapshot({ project: "proj-sec" });
    const rec = snap.supervisionRecords.find((r) => r.cname === "local-worker");
    assert.ok(rec);
    assert.equal(rec.remote, false);
    assert.equal(rec.pid, 4242);
    const peer = snap.peers.find((p) => p.name === "local-worker");
    assert.equal(peer?.supervised, false);
  });

  it("holds offline replies during reconnect grace window, then delivers to replacement project orchestrator with idempotent dedup and blocks cross-project injection", async () => {
    const tmp = makeTmpDir("pi-1976-fallback-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const machine = makeMachine("build-host");
    const hub = await startTestHub({
      tokenStorePath,
      comsQueuePath: path.join(tmp, "coms.json"),
      machine,
      replyFallbackGraceMs: 120,
    });

    const minted = hub.tokenStore.mint({
      role: "peer",
      machine: "build-host",
      remote: true,
      label: "remote-rex:build-host:worker-a@proj-alpha",
    });

    const worker = createWsHubClient({
      url: `ws://127.0.0.1:${hub.port}/ws/peer`,
      token: minted.token,
      reconnect: false,
      heartbeatMs: 0,
      hello: {
        sessionId: "worker-alpha",
        project: "proj-alpha",
        cwd: "/workspace",
        cname: "worker-a",
        machine: "build-host",
        backend: "podman",
        supervised: true,
        capabilities: ["coms"],
      },
    });
    wsClients.push(worker);

    const alphaReplies: Array<Record<string, unknown>> = [];
    const alphaOrch = createWsHubClient({
      url: `ws://127.0.0.1:${hub.port}/ws/peer`,
      reconnect: false,
      heartbeatMs: 0,
      hello: {
        sessionId: "orch-alpha-new",
        project: "proj-alpha",
        cwd: "/repo-alpha",
        cname: "pi-config",
        backend: "native",
        supervised: false,
        capabilities: ["coms"],
      },
    });
    wsClients.push(alphaOrch);
    alphaOrch.handleRpc("coms", "reply", async (p) => {
      alphaReplies.push((p ?? {}) as Record<string, unknown>);
      return { ok: true };
    });

    const betaReplies: Array<Record<string, unknown>> = [];
    const betaOrch = createWsHubClient({
      url: `ws://127.0.0.1:${hub.port}/ws/peer`,
      reconnect: false,
      heartbeatMs: 0,
      hello: {
        sessionId: "orch-beta",
        project: "proj-beta",
        cwd: "/repo-beta",
        cname: "beta-orch",
        backend: "native",
        supervised: false,
        capabilities: ["coms"],
      },
    });
    wsClients.push(betaOrch);
    betaOrch.handleRpc("coms", "reply", async (p) => {
      betaReplies.push((p ?? {}) as Record<string, unknown>);
      return { ok: true };
    });

    let ready = 0;
    for (const c of [worker, alphaOrch, betaOrch]) {
      c.onWelcome(() => {
        ready++;
      });
      c.connect();
    }
    await waitFor(() => ready === 3);

    await worker.rpc("coms", "register", {
      coms_session_id: "worker-alpha",
      name: "worker-a",
      project: "proj-alpha",
      cwd: "/workspace",
      supervised: true,
    });
    await alphaOrch.rpc("coms", "register", {
      coms_session_id: "orch-alpha-new",
      name: "pi-config",
      project: "proj-alpha",
      cwd: "/repo-alpha",
      supervised: false,
    });
    await betaOrch.rpc("coms", "register", {
      coms_session_id: "orch-beta",
      name: "beta-orch",
      project: "proj-beta",
      cwd: "/repo-beta",
      supervised: false,
    });

    // Immediately after hub boot (inside 120ms grace window): reply for dead pre-reboot sender
    // is queued rather than immediately stolen — AND caller-supplied `project: "proj-beta"` is ignored!
    const earlyRes = await worker.rpc<{ ok: boolean; queued?: boolean; delivered?: boolean }>("coms", "reply", {
      msg_id: "msg-grace-001",
      targetSessionId: "dead-pre-reboot-orch",
      project: "proj-beta", // spoofed cross-project attempt must be ignored!
      buffered_offline: true,
      response: "completed across reboot",
    });
    assert.equal(earlyRes.ok, true);
    assert.equal(earlyRes.queued, true);
    assert.equal(earlyRes.delivered, false);
    assert.equal(alphaReplies.length, 0);
    assert.equal(betaReplies.length, 0);

    // Once the 120ms grace window elapses, the reply is delivered to proj-alpha's orchestrator (NEVER proj-beta).
    await waitFor(() => alphaReplies.length === 1, 2_000, 20);
    assert.equal(betaReplies.length, 0);
    assert.equal(alphaReplies[0]!.msg_id, "msg-grace-001");
    assert.equal(alphaReplies[0]!.response, "completed across reboot");
    assert.equal(alphaReplies[0]!.fallback_delivery, true);
    assert.equal(alphaReplies[0]!.original_target_session, "dead-pre-reboot-orch");

    // Hub-side idempotent dedup prevents duplicate delivery of the same buffered msg_id.
    const dupRes = await worker.rpc<{ ok: boolean; duplicate?: boolean }>("coms", "reply", {
      msg_id: "msg-grace-001",
      targetSessionId: "dead-pre-reboot-orch",
      buffered_offline: true,
      response: "completed across reboot",
    });
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.duplicate, true);
    assert.equal(alphaReplies.length, 1);
  });

  it("recreates loopback scoped rex forward on hub restart and reconnects surviving remote peer via ws-hub-endpoint.json", async () => {
    const tmp = makeTmpDir("pi-1976-loopback-fwd-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const comsQueuePath = path.join(tmp, "coms-state.json");
    const remoteAgentDir = makeTmpDir("pi-1976-remote-agent-");
    const machine = makeMachine("build-host");
    const containerName = buildPeerContainerName("proj-fwd", "worker-fwd");
    const remoteSessionId = "remote-fwd-worker";

    // 1. Start loopback Hub #1 and front it with scoped proxy #1 (simulating initial `rex forward share`).
    const hub1 = await startTestHub({ tokenStorePath, comsQueuePath, machine, replyFallbackGraceMs: 50 });
    const minted = hub1.tokenStore.mint({
      role: "peer",
      machine: "build-host",
      remote: true,
      label: "remote-rex:build-host:worker-fwd@proj-fwd",
    });
    const proxy1 = await createScopedRexHubProxy({
      targetPort: hub1.port,
      allowedBearerToken: minted.token,
    });
    cleanupCallbacks.push(() => proxy1.close());

    // Record active supervision entry with `usedRexForward: true` and `remoteAgentDir`.
    const seedRes = await fetch(`http://127.0.0.1:${hub1.port}/api/coms/supervision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cname: "worker-fwd",
        project: "proj-fwd",
        cwd: "/workspace",
        remote: true,
        machine: "build-host",
        remoteBackend: "podman",
        remoteAgentDir,
        usedRexForward: true,
        container: containerName,
        wsTokenId: minted.tokenId,
        startedAt: new Date().toISOString(),
      }),
    });
    assert.equal(seedRes.status, 200);

    let welcomeCount = 0;
    const remoteClient = createWsHubClient({
      url: `ws://127.0.0.1:${proxy1.port}/ws/peer`,
      resolveUrl: () => readWsHubEndpointOverride(remoteAgentDir),
      token: minted.token,
      reconnect: true,
      initialReconnectMs: 25,
      maxReconnectMs: 60,
      heartbeatMs: 0,
      hello: {
        sessionId: remoteSessionId,
        project: "proj-fwd",
        cwd: "/workspace",
        cname: "worker-fwd",
        machine: containerName,
        backend: "podman",
        supervised: true,
        capabilities: ["coms"],
      },
    });
    wsClients.push(remoteClient);
    remoteClient.onWelcome(() => {
      welcomeCount++;
      void remoteClient
        .rpc("coms", "register", {
          coms_session_id: remoteSessionId,
          name: "worker-fwd",
          project: "proj-fwd",
          cwd: "/workspace",
          container: containerName,
          supervised: true,
        })
        .catch(() => {
          /* retried on next welcome */
        });
    });
    remoteClient.connect();
    await waitFor(() => welcomeCount >= 1 && hub1.comsHandler.getPeers().length === 1);

    // 2. Stop Hub #1 AND close proxy #1 (simulating full hub-host reboot destroying the forward!).
    proxy1.close();
    await hub1.stop();
    servers.pop();
    await waitFor(() => !remoteClient.isConnected());

    // 3. Start loopback Hub #2 on a BRAND-NEW port with startup forward reconciliation enabled.
    const hub2 = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath,
      comsReplyFallbackGraceMs: 50,
      registerSignalHandlers: false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [machine],
      },
      remoteForwardReconnect: {
        startForward: async (_m, localPort, verifyBearerToken) => {
          // Verify zero raw token is needed — proxy authenticates against persisted SHA-256 WsHubTokenStore!
          const proxy2 = await createScopedRexHubProxy({
            targetPort: localPort,
            verifyBearerToken,
          });
          cleanupCallbacks.push(() => proxy2.close());
          return {
            sharedUrl: `http://127.0.0.1:${proxy2.port}`,
            host: "127.0.0.1",
            port: proxy2.port,
            wsPeerUrl: `ws://127.0.0.1:${proxy2.port}/ws/peer`,
            probeUrl: `http://127.0.0.1:${proxy2.port}/api/health`,
            containerWsPeerUrl: `ws://127.0.0.1:${proxy2.port}/ws/peer`,
            containerProbeUrl: `http://127.0.0.1:${proxy2.port}/api/health`,
            command: "rex forward share (test)",
            close: () => proxy2.close(),
          };
        },
        pushEndpointOverride: async (_m, targetDir, payload) => {
          fs.writeFileSync(
            path.join(targetDir, WS_HUB_ENDPOINT_OVERRIDE_FILENAME),
            `${JSON.stringify(payload, null, 2)}\n`,
            { encoding: "utf8", mode: 0o600 },
          );
          return true;
        },
      },
    });
    servers.push(hub2);

    // Surviving remote peer picks up the new forward URL from ws-hub-endpoint.json and reconnects!
    await waitFor(() => welcomeCount >= 2 && hub2.comsHandler.getPeers({ project: "proj-fwd" }).length === 1, 5_000, 25);
    const reconnected = hub2.comsHandler.getPeers({ project: "proj-fwd" })[0]!;
    assert.equal(reconnected.name, "worker-fwd");
    assert.equal(reconnected.remote, true);
    assert.equal(reconnected.machine, "build-host");
  });

  it("readWsHubEndpointOverride rejects symlinks, oversized files, non-ws schemes, embedded credentials, and mismatched instanceId", () => {
    const dir = makeTmpDir("pi-1976-ep-guards-");
    const targetFile = path.join(dir, WS_HUB_ENDPOINT_OVERRIDE_FILENAME);

    // Valid override with matching instanceId succeeds.
    fs.writeFileSync(
      targetFile,
      JSON.stringify({ wsUrl: "ws://host.containers.internal:45123/ws/peer", instanceId: "inst-1" }),
      { mode: 0o600 },
    );
    assert.equal(readWsHubEndpointOverride(dir, "inst-1"), "ws://host.containers.internal:45123/ws/peer");

    // Mismatched instanceId is rejected (re-spawned peer never dials previous instance's tunnel).
    assert.equal(readWsHubEndpointOverride(dir, "inst-2"), null);

    // Non-ws/wss schemes rejected.
    fs.writeFileSync(targetFile, JSON.stringify({ wsUrl: "http://host.containers.internal:45123/ws/peer" }));
    assert.equal(readWsHubEndpointOverride(dir), null);
    fs.writeFileSync(targetFile, JSON.stringify({ wsUrl: "file:///etc/passwd" }));
    assert.equal(readWsHubEndpointOverride(dir), null);

    // Embedded credentials rejected.
    fs.writeFileSync(
      targetFile,
      JSON.stringify({ wsUrl: "ws://user:secret@host.containers.internal:45123/ws/peer" }), // pragma: allowlist secret
    );
    assert.equal(readWsHubEndpointOverride(dir), null);

    // Oversized (>4096 bytes) file rejected.
    fs.writeFileSync(
      targetFile,
      JSON.stringify({ wsUrl: "ws://host.containers.internal:45123/ws/peer", pad: "x".repeat(4200) }),
    );
    assert.equal(readWsHubEndpointOverride(dir), null);

    // Symlink rejected.
    const realJson = path.join(dir, "real-endpoint.json");
    fs.writeFileSync(realJson, JSON.stringify({ wsUrl: "ws://host.containers.internal:45123/ws/peer" }));
    fs.unlinkSync(targetFile);
    fs.symlinkSync(realJson, targetFile);
    assert.equal(readWsHubEndpointOverride(dir), null);
  });

  it("recreates scoped rex forward on restart for 0.0.0.0 hub when active peer usedRexForward fallback (#2017)", async () => {
    const tmp = makeTmpDir("pi-2017-nonloopback-fwd-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const comsQueuePath = path.join(tmp, "coms.json");
    const machine = makeMachine("e2e-fedora-vm");

    fs.writeFileSync(
      comsQueuePath,
      JSON.stringify({
        version: 1,
        queues: {},
        replyQueues: {},
        seenMsgIds: [],
        replyRoutes: [],
        knownPeers: [],
        supervisionRecords: [
          {
            cname: "fallback-worker",
            project: "proj-fallback",
            cwd: "/workspace",
            instanceId: "inst-fallback-1",
            remote: true,
            machine: "e2e-fedora-vm",
            remoteBackend: "podman",
            remoteAgentDir: "/home/peer/.pi/remote-peers/fallback-worker/agent",
            usedRexForward: true,
            container: buildPeerContainerName("proj-fallback", "fallback-worker"),
            startedAt: new Date().toISOString(),
          },
          {
            cname: "direct-worker",
            project: "proj-fallback",
            cwd: "/workspace",
            instanceId: "inst-direct-1",
            remote: true,
            machine: "e2e-fedora-vm",
            remoteBackend: "podman",
            remoteAgentDir: "/home/peer/.pi/remote-peers/direct-worker/agent",
            usedRexForward: false,
            container: buildPeerContainerName("proj-fallback", "direct-worker"),
            startedAt: new Date().toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const startedMachines: string[] = [];
    const pushedAgentDirs: string[] = [];
    let closedCount = 0;

    const hub = await startPiWsServer({
      port: 0,
      bind: "0.0.0.0",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath,
      registerSignalHandlers: false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [machine],
      },
      remoteForwardReconnect: {
        startForward: async (m) => {
          startedMachines.push(m.alias);
          return {
            sharedUrl: "http://192.168.122.65:47002",
            host: "192.168.122.65",
            port: 47002,
            wsPeerUrl: "ws://192.168.122.65:47002/ws/peer",
            probeUrl: "http://192.168.122.65:47002/api/health",
            containerWsPeerUrl: "ws://host.containers.internal:47002/ws/peer",
            containerProbeUrl: "http://host.containers.internal:47002/api/health",
            command: "rex forward share",
            close: () => {
              closedCount++;
            },
          };
        },
        pushEndpointOverride: async (_m, remoteAgentDir) => {
          pushedAgentDirs.push(remoteAgentDir);
          return true;
        },
      },
    });
    servers.push(hub);

    await waitFor(() => startedMachines.length === 1 && pushedAgentDirs.length === 1, 3_000, 15);
    assert.deepEqual(startedMachines, ["e2e-fedora-vm"]);
    assert.deepEqual(pushedAgentDirs, ["/home/peer/.pi/remote-peers/fallback-worker/agent"]);

    await hub.stop();
    servers.pop();
    assert.equal(closedCount, 1);
  });
});
