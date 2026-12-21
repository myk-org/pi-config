/**
 * Focused unit & integration tests for remote peer hub-host sleep/reboot resilience (#1976):
 * - Configurable `remote_peer_hub_lease_seconds` (default 0 = never kill on hub disconnect)
 * - Resilient `WsHubClient` bounded backoff reconnect & PiDash remote-hub runtime attachment
 * - Durable offline reply outbox (`coms-pending-replies.jsonl`, 0o600, max 50) & idempotent reconnect flush
 * - Clean hub restart re-adoption (peer card, supervision record for `coms_peer_kill`, PiDash `/api/sessions`, `machines` counts)
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_REMOTE_HUB_LEASE_MS,
  mintRemoteMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  buildRemotePodmanLaunchScript,
  planPeerKills,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import {
  MAX_PENDING_REPLY_OUTBOX_ENTRIES,
  PENDING_REPLIES_OUTBOX_FILENAME,
  enqueuePendingReplyOutbox,
  flushPendingRepliesOutboxEntries,
  readPendingRepliesOutbox,
  resolvePendingRepliesOutboxPath,
  type PendingReplyOutboxEntry,
} from "../../../extensions/coms/coms-p2p.ts";
import {
  WS_HUB_MAX_RECONNECT_MS,
  createWsHubClient,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import { createDaemonClient } from "../../../extensions/shared/daemon-manager.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import { CATEGORIES } from "../../../extensions/orchestrator/settings-tui-helpers.ts";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
} from "../../../scripts/pi-ws-server.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";

const servers: PiWsServerHandle[] = [];
const wsClients: WsHubClient[] = [];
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

function makeMachine(alias = "build-box"): RemoteMachineRecord {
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

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5_000, intervalMs = 25): Promise<T> {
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

describe("remote_peer_hub_lease_seconds setting & launch script watchdog (#1976)", () => {
  it("defaults remote_peer_hub_lease_seconds to 0, enforces global-only + min 0, and exposes TUI/PiDash/example parity", () => {
    const tmp = makeTmpDir("pi-1976-settings-");
    const globalPath = path.join(tmp, "global-settings.json");
    const projectDir = path.join(tmp, "repo");
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    assert.equal(DEFAULT_REMOTE_HUB_LEASE_MS, 0);
    assert.equal(SETTINGS_KEYS.remote_peer_hub_lease_seconds?.default, 0);
    assert.equal(SETTINGS_KEYS.remote_peer_hub_lease_seconds?.min, 0);
    assert.equal(SETTINGS_KEYS.remote_peer_hub_lease_seconds?.global_only, true);
    assert.equal(SETTINGS_KEYS.remote_peer_hub_lease_seconds?.env, "PI_REMOTE_PEER_HUB_LEASE_SECONDS");
    assert.equal(SETTINGS_KEYS.remote_peer_hub_lease_seconds?.group, "Remote Machines");

    assert.equal(getSetting(projectDir, "remote_peer_hub_lease_seconds"), 0);
    assert.equal(updateSetting(projectDir, "project", "remote_peer_hub_lease_seconds", 600).ok, false);
    assert.equal(updateSetting(projectDir, "global", "remote_peer_hub_lease_seconds", -1).ok, false);
    assert.equal(updateSetting(projectDir, "global", "remote_peer_hub_lease_seconds", 900).ok, true);
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "remote_peer_hub_lease_seconds"), 900);

    setTempEnv("PI_REMOTE_PEER_HUB_LEASE_SECONDS", "120");
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "remote_peer_hub_lease_seconds"), 120);

    const remoteCat = CATEGORIES.find((c) => c.label === "Remote Machines");
    assert.ok(remoteCat?.keys.includes("remote_peer_hub_lease_seconds"));

    const payload = buildSettingsPayload(projectDir, "global");
    const pidashKey = payload.keys.find((k) => k.key === "remote_peer_hub_lease_seconds");
    assert.ok(pidashKey);
    assert.equal(pidashKey.group, "Remote Machines");
    assert.equal(pidashKey.globalOnly, true);

    const examplePath = path.join(import.meta.dirname, "../../../pi-config-settings.example.json");
    const example = JSON.parse(fs.readFileSync(examplePath, "utf8")) as Record<string, unknown>;
    assert.equal(example.remote_peer_hub_lease_seconds, 0);
  });

  it("emits zero hub-disconnect podman rm -f watchdog when hubLeaseMs <= 0 and arms watchdog when > 0", () => {
    const baseOpts = {
      containerName: "pi-peer-proj-worker",
      podmanImage: "localhost/pi-peer:abc123456789",
      cpus: 4,
      memory: "4g",
      pidsLimit: 512,
      envFile: "/tmp/peer.env",
      workspaceDir: "/tmp/ws",
      agentDir: "/tmp/agent",
      piArgs: ["--mode", "rpc", "--coms", "--cname", "worker", "--project", "proj"],
      probeUrl: "http://10.0.0.1:19192/api/health",
      foregroundForRex: true,
    };

    const noLeaseScript = buildRemotePodmanLaunchScript({ ...baseOpts, hubLeaseMs: 0 });
    assert.equal(noLeaseScript.includes("probe_hub"), false);
    assert.equal(noLeaseScript.includes("WATCH_URL"), false);
    assert.equal(noLeaseScript.includes("WATCH_PID"), false);
    assert.equal(noLeaseScript.includes("LEASE_SEC"), false);
    // Explicit signal teardown trap must remain intact for coms_peer_kill.
    assert.match(noLeaseScript, /cleanup_rex_podman\(\)/);
    assert.match(noLeaseScript, /trap 'cleanup_rex_podman; exit 130' INT TERM HUP/);

    const armedScript = buildRemotePodmanLaunchScript({ ...baseOpts, hubLeaseMs: 600_000 });
    assert.match(armedScript, /probe_hub/);
    assert.match(armedScript, /WATCH_URL=/);
    assert.match(armedScript, /LEASE_SEC=\$\(\( \(600000 \+ 999\) \/ 1000 \)\)/);
    assert.match(armedScript, /WATCH_PID=\$!/);
  });
});

describe("WsHubClient bounded reconnect & remote-hub runtime attachment (#1976)", () => {
  it("retries indefinitely with bounded exponential backoff and re-sends hello on reconnect", async () => {
    assert.ok(WS_HUB_MAX_RECONNECT_MS >= 15_000 && WS_HUB_MAX_RECONNECT_MS <= 30_000);

    const socketsCreated: Array<{ emitter: EventEmitter; sent: string[]; readyState: number }> = [];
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
        machine: "build-box",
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
        socketsCreated.push({ emitter, sent, readyState: 0 });
        const attempt = socketsCreated.length;
        // First 4 attempts fail (simulating hub host asleep/offline); 5th attempt succeeds.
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

  it("allows remote-hub daemon client to connect over shared WsHubClient without spawning local daemons", async () => {
    const tmp = makeTmpDir("pi-1976-remote-connect-");
    let spawned = false;
    let opened = false;
    const fakePi = {
      on() {},
      registerCommand() {},
      events: { on() {}, emit() {} },
    } as any;

    const daemon = createDaemonClient(fakePi, {
      name: "pidash",
      settingKey: "pidash_enable",
      statusKey: "9-pidash",
      port: 19192,
      isRemoteHubMode: () => true,
      allowConnectInRemoteHubMode: true,
      shouldAutoSpawn: () => false,
      findRunningPort: async () => 19192,
      createWebSocket: () => {
        const emitter = new EventEmitter();
        const sock: any = Object.assign(emitter, {
          readyState: 1,
          send() {},
          ping() {
            queueMicrotask(() => emitter.emit("pong"));
          },
          close() {
            sock.readyState = 3;
            emitter.emit("close", 1000, Buffer.from("closed"));
          },
        });
        queueMicrotask(() => emitter.emit("open"));
        return sock;
      },
      spawn: () => {
        spawned = true;
        return 19190;
      },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {},
      onOpen: () => {
        opened = true;
      },
      onMessage: () => {},
      log: createLogger("test-remote-pidash"),
    });

    await daemon.connect({ cwd: tmp });
    await waitFor(() => opened, 1_000, 10);
    assert.equal(opened, true);
    assert.equal(spawned, false);
    daemon.disconnect();
  });
});

describe("Durable offline reply outbox & idempotent reconnect flush (#1976)", () => {
  it("persists atomic 0o600 JSONL bounded to 50 entries and flushes idempotently without duplicates", async () => {
    const agentDir = makeTmpDir("pi-1976-outbox-");
    setTempEnv("PI_CODING_AGENT_DIR", agentDir);
    const outboxPath = resolvePendingRepliesOutboxPath();
    assert.equal(outboxPath, path.join(agentDir, PENDING_REPLIES_OUTBOX_FILENAME));

    // Enqueue 55 entries — verify cap at MAX_PENDING_REPLY_OUTBOX_ENTRIES (50) keeping newest.
    for (let i = 1; i <= 55; i++) {
      const msgId = `msg-${String(i).padStart(3, "0")}`;
      const entry: PendingReplyOutboxEntry = {
        msg_id: msgId,
        sender_endpoint: "ws-hub://orch-1",
        sender_session: "orch-1",
        sender_name: "pi-config",
        project: "proj-x",
        queued_at: new Date().toISOString(),
        envelope: {
          type: "response",
          msg_id: msgId,
          sender_session: "remote-peer-1",
          sender_endpoint: "ws-hub://remote-peer-1",
          sender_name: "worker-1",
          project: "proj-x",
          hops: 0,
          timestamp: new Date().toISOString(),
          response: `result ${i}`,
          error: null,
          queued_msg_ids: [],
        },
      };
      assert.equal(enqueuePendingReplyOutbox(entry, outboxPath), true);
    }

    const mode = fs.statSync(outboxPath).mode & 0o777;
    assert.equal(mode, 0o600);

    const stored = readPendingRepliesOutbox(outboxPath);
    assert.equal(stored.length, MAX_PENDING_REPLY_OUTBOX_ENTRIES);
    assert.equal(stored[0]!.msg_id, "msg-006");
    assert.equal(stored[stored.length - 1]!.msg_id, "msg-055");

    // Flush first 2 entries, then fail with disconnect on the 3rd — remaining 48 stay persisted.
    const deliveredIds = new Set<string>();
    const sentIds: string[] = [];
    const partial = await flushPendingRepliesOutboxEntries({
      outboxPath,
      deliveredIds,
      sendReply: async (entry) => {
        if (sentIds.length >= 2) {
          const err = new Error("WebSocket hub client is not connected") as Error & { code: string };
          err.code = "not_connected";
          throw err;
        }
        sentIds.push(entry.msg_id);
        return { ok: true, delivered: true };
      },
    });
    assert.equal(partial.delivered, 2);
    assert.equal(partial.remaining, 48);

    // Re-enqueuing an already-delivered msg_id is deduplicated by deliveredIds on flush.
    assert.equal(enqueuePendingReplyOutbox(stored[0]!, outboxPath), true);
    const secondPass = await flushPendingRepliesOutboxEntries({
      outboxPath,
      deliveredIds,
      sendReply: async (entry) => {
        sentIds.push(entry.msg_id);
        return { ok: true, delivered: true };
      },
    });
    assert.equal(secondPass.remaining, 0);
    assert.equal(fs.existsSync(outboxPath), false);
    // Every msg_id sent at most once (zero duplicates!).
    assert.equal(new Set(sentIds).size, sentIds.length);
    assert.equal(sentIds.length, 50);
  });

  it("hub restart re-adopts live remote Podman peer (peer card, supervision for coms_peer_kill, PiDash /api/sessions, machines count) and delivers offline reply to replacement orchestrator without duplicates", async () => {
    const tmp = makeTmpDir("pi-1976-hub-restart-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const comsQueuePath1 = path.join(tmp, "coms-state-1.json");
    const comsQueuePath2 = path.join(tmp, "coms-state-2.json"); // fresh state simulating wiped/rebooted state
    const machine = makeMachine("mediaserver");

    const startHub = async (port: number, comsQueuePath: string) => {
      const srv = await startPiWsServer({
        port,
        bind: "127.0.0.1",
        lockfilePath: null,
        tokenStorePath,
        comsQueuePath,
        registerSignalHandlers: false,
        machinesOptions: {
          isEnabled: () => true,
          loadMachines: () => [machine],
        },
      });
      servers.push(srv);
      return srv;
    };

    // 1. Start Hub #1 and mint a persistent remote peer token.
    const hub1 = await startHub(0, comsQueuePath1);
    const port = hub1.port;
    const minted = hub1.tokenStore.mint({
      role: "peer",
      machine: "mediaserver",
      remote: true,
      label: "remote-peer:mediaserver:proj-resilience:worker-a",
    });

    const remoteSessionId = "remote-peer-worker-a";
    const containerName = buildPeerContainerName("proj-resilience", "worker-a");
    const outboxPath = path.join(tmp, PENDING_REPLIES_OUTBOX_FILENAME);
    let welcomeCount = 0;

    const remoteClient = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      token: minted.token,
      reconnect: true,
      initialReconnectMs: 30,
      maxReconnectMs: 80,
      heartbeatMs: 0,
      hello: {
        sessionId: remoteSessionId,
        project: "proj-resilience",
        cwd: "/workspace",
        cname: "worker-a",
        purpose: "Finish task across hub reboot",
        machine: containerName,
        backend: "podman",
        supervised: true,
        capabilities: ["coms", "runtime"],
      },
    });
    wsClients.push(remoteClient);

    const registerOnHub = async () => {
      await remoteClient.rpc("coms", "register", {
        coms_session_id: remoteSessionId,
        name: "worker-a",
        project: "proj-resilience",
        purpose: "Finish task across hub reboot",
        cwd: "/workspace",
        container: containerName,
        instance_id: "inst-worker-a",
        supervised: true,
        busy: true,
        remote_workspace: "/home/peer/.pi/remote-peers/worker-a/workspace",
        source_cwd: "/home/hub/git/pi-config",
        image: "localhost/pi-peer:deadbeef1234",
      });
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
    };

    remoteClient.onWelcome(() => {
      welcomeCount++;
      void registerOnHub().catch(() => {
        /* retried on next welcome if hub is stopping */
      });
    });
    remoteClient.connect();
    await waitFor(() => welcomeCount >= 1 && hub1.comsHandler.getPeers().length === 1);

    // 2. Stop Hub #1 (simulating hub-host reboot / sleep).
    await hub1.stop();
    servers.pop();
    await waitFor(() => !remoteClient.isConnected());

    // 3. While hub is offline, remote peer finishes its turn and buffers the reply in its local outbox.
    const offlineReply: PendingReplyOutboxEntry = {
      msg_id: "msg-reboot-001",
      sender_endpoint: "ws-hub://dead-pre-reboot-orch",
      sender_session: "dead-pre-reboot-orch",
      sender_name: "pi-config",
      project: "proj-resilience",
      queued_at: new Date().toISOString(),
      envelope: {
        type: "response",
        msg_id: "msg-reboot-001",
        sender_session: remoteSessionId,
        sender_endpoint: `ws-hub://${remoteSessionId}`,
        sender_name: "worker-a",
        project: "proj-resilience",
        hops: 0,
        timestamp: new Date().toISOString(),
        response: "PR #1976 ready with green CI",
        error: null,
        queued_msg_ids: [],
        buffered_offline: true,
      },
    };
    assert.equal(enqueuePendingReplyOutbox(offlineReply, outboxPath), true);

    // 4. Start Hub #2 on the same port (persisted tokenStore, fresh comsQueuePath2 = no prior supervision records!).
    const hub2 = await startHub(port, comsQueuePath2);

    // Wait for remote peer to reconnect automatically, re-register coms + runtime, and get re-adopted!
    await waitFor(() => welcomeCount >= 2 && hub2.comsHandler.getPeers().length === 1);

    // Verify 4a: live peer card restored with authoritative remote/machine/container/busy state.
    const livePeers = hub2.comsHandler.getPeers({ project: "proj-resilience" });
    assert.equal(livePeers.length, 1);
    assert.equal(livePeers[0]!.name, "worker-a");
    assert.equal(livePeers[0]!.remote, true);
    assert.equal(livePeers[0]!.machine, "mediaserver");
    assert.equal(livePeers[0]!.container, containerName);
    assert.equal(livePeers[0]!.busy, true);

    // Verify 4b: supervision record automatically re-adopted so coms_peer_kill works post-restart!
    const snapshot = hub2.comsHandler.getCoordinationSnapshot({ project: "proj-resilience" });
    const adopted = snapshot.supervisionRecords.find((r) => r.cname === "worker-a");
    assert.ok(adopted, "re-adopted supervision record must exist");
    assert.equal(adopted.remote, true);
    assert.equal(adopted.machine, "mediaserver");
    assert.equal(adopted.container, containerName);
    assert.equal(adopted.wsTokenId, minted.tokenId);
    assert.equal(adopted.remoteBackend, "podman");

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
    assert.equal(killPlan[0]!.remote, true);
    assert.equal(killPlan[0]!.machine, "mediaserver");
    assert.equal(killPlan[0]!.container, containerName);
    assert.equal(killPlan[0]!.wsTokenId, minted.tokenId);

    // Verify 4c: PiDash runtime session entry restored with remote: true & machine: "mediaserver".
    const remoteRuntime = await waitFor(() => {
      for (const client of hub2.runtimeHandler.getPiClients().values()) {
        if (client.session.sessionId === remoteSessionId) return client.session;
      }
      return null;
    });
    assert.ok(remoteRuntime, "remote peer must appear in PiDash runtime /api/sessions");
    assert.equal(remoteRuntime.remote, true);
    assert.equal(remoteRuntime.machine, "mediaserver");
    assert.equal(remoteRuntime.supervisedPeer, true);

    // Verify 4d: machines handler activePeers count restored.
    const machineViews = hub2.machinesHandler.listMachines();
    const msView = machineViews.find((m) => m.alias === "mediaserver");
    assert.ok(msView);
    assert.equal(msView.activePeers, 1);

    // 5. Connect a brand-new local orchestrator session on the same project (original pre-reboot session is gone).
    const receivedReplies: Array<Record<string, unknown>> = [];
    const newOrch = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      reconnect: false,
      heartbeatMs: 0,
      hello: {
        sessionId: "new-post-reboot-orch",
        project: "proj-resilience",
        cwd: "/home/hub/git/pi-config",
        cname: "pi-config",
        backend: "native",
        supervised: false,
        capabilities: ["coms"],
      },
    });
    wsClients.push(newOrch);
    newOrch.handleRpc("coms", "reply", async (params) => {
      receivedReplies.push((params ?? {}) as Record<string, unknown>);
      return { ok: true };
    });
    let orchWelcomed = false;
    newOrch.onWelcome(() => {
      orchWelcomed = true;
    });
    newOrch.connect();
    await waitFor(() => orchWelcomed);
    await newOrch.rpc("coms", "register", {
      coms_session_id: "new-post-reboot-orch",
      name: "pi-config",
      project: "proj-resilience",
      cwd: "/home/hub/git/pi-config",
      supervised: false,
    });

    // 6. Flush remote peer's outbox (and verify a second identical flush is idempotently deduplicated on hub!).
    const deliveredIds = new Set<string>();
    const flushRes = await flushPendingRepliesOutboxEntries({
      outboxPath,
      deliveredIds,
      sendReply: async (entry) =>
        await remoteClient.rpc("coms", "reply", {
          ...entry.envelope,
          targetSessionId: entry.sender_session,
        }),
    });
    assert.equal(flushRes.delivered, 1);
    assert.equal(flushRes.remaining, 0);
    assert.equal(receivedReplies.length, 1);
    assert.equal(receivedReplies[0]!.msg_id, "msg-reboot-001");
    assert.equal(receivedReplies[0]!.response, "PR #1976 ready with green CI");
    assert.equal(receivedReplies[0]!.fallback_delivery, true);
    assert.equal(receivedReplies[0]!.original_target_session, "dead-pre-reboot-orch");

    // Hub-side idempotent dedup: sending the exact same msg_id a second time must not re-deliver!
    const dupRes = await remoteClient.rpc<{ ok: boolean; duplicate?: boolean }>("coms", "reply", {
      ...offlineReply.envelope,
      targetSessionId: offlineReply.sender_session,
    });
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.duplicate, true);
    assert.equal(receivedReplies.length, 1);
  });
});
