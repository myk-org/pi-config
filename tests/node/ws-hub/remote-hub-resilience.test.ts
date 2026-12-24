/**
 * Focused unit & integration tests for remote peer hub-host sleep/reboot resilience (#1976).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_REMOTE_HUB_LEASE_MS,
  mintRemoteMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import { createScopedRexHubProxy } from "../../../extensions/shared/rex-remote.ts";
import {
  buildRemotePodmanLaunchScript,
  planPeerKills,
  spawnRemoteSupervisedPeer,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPeerContainerName } from "../../../extensions/coms/podman-peer-helpers.ts";
import {
  CONTAINER_PEER_BUSY_MARKER_FILENAME,
  MAX_PENDING_REPLY_OUTBOX_ENTRIES,
  PENDING_REPLIES_OUTBOX_FILENAME,
  enqueuePendingReplyOutbox,
  flushPendingRepliesOutboxEntries,
  isRetriableReplyError,
  readPendingRepliesOutbox,
  resolvePendingRepliesOutboxPath,
  syncContainerBusyMarker,
  type PendingReplyOutboxEntry,
} from "../../../extensions/coms/coms-p2p.ts";
import {
  WS_HUB_ENDPOINT_OVERRIDE_FILENAME,
  WS_HUB_MAX_RECONNECT_MS,
  createWsHubClient,
  readWsHubEndpointOverride,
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
import { isolatedChildEnv } from "../helpers/isolated-env.ts";

const servers: PiWsServerHandle[] = [];
const wsClients: WsHubClient[] = [];
const childProcs: ChildProcess[] = [];
const cleanupCallbacks: Array<() => void> = [];
const tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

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

function makeMachine(alias = "mediaserver"): RemoteMachineRecord {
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

describe("remote_peer_hub_lease_seconds setting & parity (#1976)", () => {
  it("defaults remote_peer_hub_lease_seconds to 0 and enforces global-only min 0 validation", () => {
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
  });

  it("exposes remote_peer_hub_lease_seconds in TUI categories, PiDash SettingsPanel, and example settings", () => {
    const tmp = makeTmpDir("pi-1976-parity-");
    const projectDir = path.join(tmp, "repo");
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(path.join(tmp, "global.json"));
    clearSettingsCache();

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
});

describe("Remote Podman launch script hub-lease watchdog (#1976)", () => {
  const baseOpts = {
    containerName: "pi-peer-proj-worker-deadbeef",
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

  it("omits hub-disconnect watchdog when hubLeaseMs is 0 while cleaning up exited containers and signals", () => {
    const script = buildRemotePodmanLaunchScript({ ...baseOpts, hubLeaseMs: 0 });
    assert.equal(script.includes("probe_hub"), false);
    assert.equal(script.includes("WATCH_URL"), false);
    assert.equal(script.includes("WATCH_PID"), false);
    assert.equal(script.includes("LEASE_SEC"), false);
    assert.match(script, /cleanup_rex_podman\(\)/);
    assert.match(script, /trap 'cleanup_rex_podman; exit 130' INT TERM HUP/);
    // Normal exit path after `podman wait` also removes the exited container.
    assert.match(script, /RC=\$\(podman wait "\$CID"[\s\S]*podman rm -f -- 'pi-peer-proj-worker-deadbeef'/);
  });

  it("arms busy-aware hub-lease watchdog when hubLeaseMs is positive", () => {
    const script = buildRemotePodmanLaunchScript({ ...baseOpts, hubLeaseMs: 600_000 });
    assert.match(script, /probe_hub/);
    assert.match(script, /WATCH_URL=/);
    assert.match(script, /LEASE_SEC=\$\(\( \(600000 \+ 999\) \/ 1000 \)\)/);
    assert.match(script, /WATCH_PID=\$!/);
    assert.match(script, /\.coms-peer-busy/);
  });

  it("writes and clears container busy marker file cleanly", () => {
    const agentDir = makeTmpDir("pi-1976-busy-");
    const marker = path.join(agentDir, CONTAINER_PEER_BUSY_MARKER_FILENAME);
    syncContainerBusyMarker(true, agentDir);
    assert.equal(fs.existsSync(marker), true);
    syncContainerBusyMarker(false, agentDir);
    assert.equal(fs.existsSync(marker), false);
  });

  it("honors short positive leases (1-9s) in spawnRemoteSupervisedPeer without clamping to 10s", async () => {
    const tmp = makeTmpDir("pi-1976-short-lease-");
    const machine = makeMachine("build-box");
    const launchScripts: string[] = [];
    const res = await spawnRemoteSupervisedPeer({
      cname: "short-lease",
      project: "demo",
      cwd: tmp,
      machineAlias: machine.alias,
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir: tmp,
      podmanImage: "localhost/pi-peer:deadbeef1234",
      hubLeaseMs: 5_000,
      remoteMachinesEnabled: true,
      deps: {
        probeRemoteMachine: async () => ({
          ok: true,
          alias: machine.alias,
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl: "http://10.0.0.1:19192/api/health",
          versions: { podman: "5.4.0" },
          errors: [],
          latencyMs: 5,
        }),
        resolveGitSpec: () => ({
          ok: true,
          spec: { httpsUrl: "https://github.com/myk-org/pi-config.git", branch: "dev", headSha: "abcdef123456" }, // pragma: allowlist secret
        }),
        resolveGithubToken: () => "",
        mintToken: async () => ({ tokenId: "tok-short", token: "pirm_short_tok" }),
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
        syncPiConfig: async () => ({
          ok: true,
          remoteDir: "/home/peer/.pi/remote-pi-config/abc",
          entrypointPath: "/home/peer/.pi/remote-pi-config/abc/scripts/podman-peer-entrypoint.sh",
          hash: "abc",
          cached: true,
          fileCount: 1,
        }),
        upsertSupervision: async () => true,
        rexDeps: {
          runRex: async (_bin, args) => {
            if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
            if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
            if (args.includes("cp")) return { exitCode: 0, stdout: "", stderr: "" };
            if (args.includes("session.list")) {
              return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
            }
            if (args.includes("session.new_block")) {
              const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
              const s = payload.options?.command?.[2] ?? "";
              launchScripts.push(s);
              return { exitCode: 0, stdout: JSON.stringify({ block_id: s.includes("REMOTE_HOME") ? "blk-h" : "blk-p", revision: 0 }), stderr: "" };
            }
            if (args.includes("wait")) {
              return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
            }
            if (args.includes("block.method")) {
              const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
              if (payload.method === "process") {
                return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
              }
              if (payload.method === "format") {
                return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-h" ? "REMOTE_HOME=/home/peer" : "" }), stderr: "" };
              }
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          env: {},
        },
      },
    });
    assert.equal(res.ok, true);
    assert.match(res.message, /lease 5s/);
    const launch = launchScripts.find((s) => s.includes("LEASE_SEC=")) ?? "";
    assert.match(launch, /LEASE_SEC=\$\(\( \(5000 \+ 999\) \/ 1000 \)\)/);
  });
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
        machine: "mediaserver",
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
      allowRemoteHubConnect: true,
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
    const machine = makeMachine("mediaserver");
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
      machine: "mediaserver",
      remote: true,
      label: "remote-rex:mediaserver:worker-a@proj-resilience",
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
    assert.equal(livePeers[0]!.machine, "mediaserver");
    assert.equal(livePeers[0]!.container, containerName);
    assert.equal(livePeers[0]!.busy, true);

    // 2. Supervision record re-adopted and usable by planPeerKills (coms_peer_kill).
    const snapshot = hub2.comsHandler.getCoordinationSnapshot({ project: "proj-resilience" });
    const adopted = snapshot.supervisionRecords.find((r) => r.cname === "worker-a");
    assert.ok(adopted);
    assert.equal(adopted.remote, true);
    assert.equal(adopted.machine, "mediaserver");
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
    assert.equal(killPlan[0]!.machine, "mediaserver");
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
    assert.equal(remoteRuntime.machine, "mediaserver");
    assert.equal(remoteRuntime.supervisedPeer, true);

    // 4. Machines activePeers count restored.
    const msView = hub2.machinesHandler.listMachines().find((m) => m.alias === "mediaserver");
    assert.equal(msView?.activePeers, 1);
  });

  it("prevents unverified remote peers from hijacking local supervision records or self-asserting supervision", async () => {
    const tmp = makeTmpDir("pi-1976-sec-adopt-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const machine = makeMachine("mediaserver");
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
      machine: "mediaserver",
      remote: true,
      label: "remote-rex:mediaserver:other-worker@proj-sec",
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
        machine: "mediaserver",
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
    const machine = makeMachine("mediaserver");
    const hub = await startTestHub({
      tokenStorePath,
      comsQueuePath: path.join(tmp, "coms.json"),
      machine,
      replyFallbackGraceMs: 120,
    });

    const minted = hub.tokenStore.mint({
      role: "peer",
      machine: "mediaserver",
      remote: true,
      label: "remote-rex:mediaserver:worker-a@proj-alpha",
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
        machine: "mediaserver",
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
    const machine = makeMachine("mediaserver");
    const containerName = buildPeerContainerName("proj-fwd", "worker-fwd");
    const remoteSessionId = "remote-fwd-worker";

    // 1. Start loopback Hub #1 and front it with scoped proxy #1 (simulating initial `rex forward share`).
    const hub1 = await startTestHub({ tokenStorePath, comsQueuePath, machine, replyFallbackGraceMs: 50 });
    const minted = hub1.tokenStore.mint({
      role: "peer",
      machine: "mediaserver",
      remote: true,
      label: "remote-rex:mediaserver:worker-fwd@proj-fwd",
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
        machine: "mediaserver",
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
    assert.equal(reconnected.machine, "mediaserver");
  });

  it("survives a real multi-process pi-ws-server SIGTERM stop and fresh process restart with exactly-once offline reply delivery", async () => {
    const tmp = makeTmpDir("pi-1976-multiproc-");
    const homeDir = path.join(tmp, "home");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    const machine = makeMachine("mediaserver");
    fs.writeFileSync(
      path.join(piDir, "pi-config-settings.json"),
      `${JSON.stringify({ remote_machines_enabled: true, remote_machines: [machine] }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );

    const port = await findFreePort();
    const lockfilePath = path.join(piDir, "pi-ws-server.lock");
    const serverScript = path.resolve(import.meta.dirname, "../../../scripts/pi-ws-server.ts");
    const childEnv = isolatedChildEnv(homeDir, {
      PI_WS_PORT: String(port),
      PI_WS_BIND: "127.0.0.1",
      PI_WS_LOCKFILE: lockfilePath,
      PI_REMOTE_MACHINES_ENABLED: "1",
    });

    const spawnHubProc = async (): Promise<ChildProcess> => {
      const proc = spawn(process.execPath, ["--import", "tsx", serverScript, "--port", String(port), "--bind", "127.0.0.1"], {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      childProcs.push(proc);
      await waitFor(async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          return r.status === 200;
        } catch {
          return false;
        }
      }, 15_000, 100);
      return proc;
    };

    // 1. Spawn real OS process #1 (`pi-ws-server.ts`) and mint persistent remote peer token.
    const proc1 = await spawnHubProc();
    const mintRes = await fetch(`http://127.0.0.1:${port}/api/tokens`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        role: "peer",
        machine: "mediaserver",
        remote: true,
        label: "remote-rex:mediaserver:live-worker@proj-live",
      }),
    });
    assert.equal(mintRes.status, 201);
    const minted = (await mintRes.json()) as { tokenId: string; token: string };

    const containerName = buildPeerContainerName("proj-live", "live-worker");
    const remoteSessionId = "live-remote-peer-1";
    const outboxPath = path.join(tmp, PENDING_REPLIES_OUTBOX_FILENAME);
    let welcomes = 0;

    const remoteClient = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      token: minted.token,
      reconnect: true,
      initialReconnectMs: 50,
      maxReconnectMs: 150,
      heartbeatMs: 0,
      hello: {
        sessionId: remoteSessionId,
        project: "proj-live",
        cwd: "/workspace",
        cname: "live-worker",
        purpose: "Multi-process hub restart E2E",
        machine: containerName,
        backend: "podman",
        supervised: true,
        capabilities: ["coms", "runtime"],
      },
    });
    wsClients.push(remoteClient);

    remoteClient.onWelcome(() => {
      welcomes++;
      void remoteClient
        .rpc("coms", "register", {
          coms_session_id: remoteSessionId,
          name: "live-worker",
          project: "proj-live",
          purpose: "Multi-process hub restart E2E",
          cwd: "/workspace",
          container: containerName,
          supervised: true,
          busy: true,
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
              comsName: "live-worker",
              comsProject: "proj-live",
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
    await waitFor(() => welcomes >= 1);

    // Connect original orchestrator session #1 on Hub #1.
    const orchReplies: Array<Record<string, unknown>> = [];
    const orchClient = createWsHubClient({
      url: `ws://127.0.0.1:${port}/ws/peer`,
      reconnect: true,
      initialReconnectMs: 50,
      maxReconnectMs: 150,
      heartbeatMs: 0,
      hello: {
        sessionId: "live-orch-1",
        project: "proj-live",
        cwd: "/repo",
        cname: "pi-config",
        backend: "native",
        supervised: false,
        capabilities: ["coms"],
      },
    });
    wsClients.push(orchClient);
    orchClient.handleRpc("coms", "reply", async (p) => {
      orchReplies.push((p ?? {}) as Record<string, unknown>);
      return { ok: true };
    });
    let orchWelcomes = 0;
    orchClient.onWelcome(() => {
      orchWelcomes++;
      void orchClient
        .rpc("coms", "register", {
          coms_session_id: "live-orch-1",
          name: "pi-config",
          project: "proj-live",
          cwd: "/repo",
          supervised: false,
        })
        .catch(() => {
          /* retried */
        });
    });
    orchClient.connect();
    await waitFor(() => orchWelcomes >= 1);

    // 2. Kill OS process #1 (`SIGTERM`) while remote peer finishes work and buffers reply offline.
    proc1.kill("SIGTERM");
    await new Promise<void>((resolve) => proc1.once("exit", () => resolve()));
    await waitFor(() => !remoteClient.isConnected());

    const bufferedEntry = makeOutboxEntry("msg-live-multiproc-1", {
      owner_session: remoteSessionId,
      sender_session: "live-orch-1",
      sender_endpoint: "ws-hub://live-orch-1",
      project: "proj-live",
      envelope: {
        type: "response",
        msg_id: "msg-live-multiproc-1",
        sender_session: remoteSessionId,
        sender_endpoint: `ws-hub://${remoteSessionId}`,
        sender_name: "live-worker",
        project: "proj-live",
        hops: 0,
        timestamp: new Date().toISOString(),
        response: "live multi-process result delivered",
        error: null,
        queued_msg_ids: [],
        buffered_offline: true,
      },
    });
    assert.equal(enqueuePendingReplyOutbox(bufferedEntry, outboxPath), true);

    // 3. Spawn fresh OS process #2 (`pi-ws-server.ts`) on the same port and wait for automatic reconnect.
    await spawnHubProc();
    await waitFor(() => welcomes >= 2 && orchWelcomes >= 2, 10_000, 50);

    // Flush remote peer outbox and verify exactly-once delivery to reconnected orchestrator!
    const flushRes = await flushPendingRepliesOutboxEntries({
      outboxPath,
      ownerSessionId: remoteSessionId,
      sendReply: async (entry) =>
        await remoteClient.rpc("coms", "reply", {
          ...entry.envelope,
          targetSessionId: entry.sender_session,
        }),
    });
    assert.equal(flushRes.delivered, 1);
    assert.equal(flushRes.remaining, 0);
    await waitFor(() => orchReplies.length === 1, 5_000, 50);
    assert.equal(orchReplies[0]!.response, "live multi-process result delivered");

    // Verify live HTTP surfaces on fresh process #2 restored peer card, supervision, /api/sessions, and /api/machines!
    const peersJson = (await (await fetch(`http://127.0.0.1:${port}/api/coms/peers?project=proj-live`)).json()) as {
      peers: Array<{ name: string; remote?: boolean; machine?: string; container?: string }>;
      supervisionRecords: Array<{ cname: string; remote?: boolean; machine?: string; container?: string }>;
    };
    const liveCard = peersJson.peers.find((p) => p.name === "live-worker");
    assert.equal(liveCard?.remote, true);
    assert.equal(liveCard?.machine, "mediaserver");
    assert.equal(liveCard?.container, containerName);
    const adoptedSup = peersJson.supervisionRecords.find((r) => r.cname === "live-worker");
    assert.equal(adoptedSup?.remote, true);
    assert.equal(adoptedSup?.container, containerName);

    const sessionsJson = (await (await fetch(`http://127.0.0.1:${port}/api/sessions`)).json()) as {
      sessions: Array<{ sessionId: string; remote?: boolean; machine?: string }>;
    };
    const liveSession = sessionsJson.sessions.find((s) => s.sessionId === remoteSessionId);
    assert.equal(liveSession?.remote, true);
    assert.equal(liveSession?.machine, "mediaserver");

    const machinesJson = (await (await fetch(`http://127.0.0.1:${port}/api/machines`)).json()) as {
      machines: Array<{ alias: string; activePeers: number }>;
    };
    const msEntry = machinesJson.machines.find((m) => m.alias === "mediaserver");
    assert.equal(msEntry?.activePeers, 1);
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

  it("createScopedRexHubProxy with verifyBearerToken rejects invalid and missing bearer tokens while admitting valid tokens", async () => {
    const tmp = makeTmpDir("pi-1976-proxy-auth-");
    const hub = await startTestHub({
      tokenStorePath: path.join(tmp, "tokens.json"),
      comsQueuePath: path.join(tmp, "coms.json"),
      machine: makeMachine("mediaserver"),
    });
    const validMint = hub.tokenStore.mint({
      role: "peer",
      machine: "mediaserver",
      remote: true,
      label: "remote-rex:mediaserver:w1@proj-a",
    });
    const otherMachineMint = hub.tokenStore.mint({
      role: "peer",
      machine: "other-box",
      remote: true,
      label: "remote-rex:other-box:w2@proj-a",
    });

    const proxy = await createScopedRexHubProxy({
      targetPort: hub.port,
      verifyBearerToken: (raw) => {
        const verified = hub.tokenStore.verify(raw, "peer");
        return Boolean(verified && verified.remote === true && verified.machine === "mediaserver");
      },
    });
    cleanupCallbacks.push(() => proxy.close());

    const attemptUpgrade = (authHeader?: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const sock = net.connect({ host: "127.0.0.1", port: proxy.port }, () => {
          const lines = [
            "GET /ws/peer HTTP/1.1",
            `Host: 127.0.0.1:${proxy.port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            ...(authHeader ? [`Authorization: ${authHeader}`] : []),
            "",
            "",
          ];
          sock.write(lines.join("\r\n"));
        });
        let raw = "";
        sock.on("data", (chunk) => {
          raw += chunk.toString("utf8");
          const match = /^HTTP\/1\.1\s+(\d{3})/.exec(raw);
          if (match) {
            sock.destroy();
            resolve(Number(match[1]));
          }
        });
        sock.on("error", reject);
      });

    assert.equal(await attemptUpgrade(undefined), 403);
    assert.equal(await attemptUpgrade("Bearer invalid-token-value"), 403);
    assert.equal(await attemptUpgrade(`Bearer ${otherMachineMint.token}`), 403);
    assert.equal(await attemptUpgrade(`Bearer ${validMint.token}`), 101);
  });

  it("exercises default production startForwardFn and pushEndpointFn, recovers on tunnel exit, and closes tunnel when last peer stops", async () => {
    const tmp = makeTmpDir("pi-1976-prod-fwd-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const comsQueuePath = path.join(tmp, "coms.json");
    const machine = makeMachine("mediaserver");

    // Pre-seed persisted COMS supervision state for a rex-forwarded peer.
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
            cname: "prod-worker",
            project: "proj-prod",
            cwd: "/workspace",
            instanceId: "inst-prod-1",
            remote: true,
            machine: "mediaserver",
            remoteBackend: "podman",
            remoteAgentDir: "/home/peer/.pi/remote-peers/prod-worker/agent",
            usedRexForward: true,
            container: buildPeerContainerName("proj-prod", "prod-worker"),
            startedAt: new Date().toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );

    const spawnedForwards: Array<{
      args: readonly string[];
      emitter: EventEmitter;
      stdout: EventEmitter;
      killed: boolean;
    }> = [];
    const copiedOverrides: Array<{ remoteDest: string; mode: number; payload: Record<string, unknown> }> = [];

    const hub = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath,
      registerSignalHandlers: false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [machine],
      },
      remoteForwardReconnect: {
        retryDelayMs: 25,
        maxRetries: 3,
        spawnForward: (_bin, args) => {
          const emitter = new EventEmitter();
          const stdout = new EventEmitter();
          const stderr = new EventEmitter();
          const record = { args, emitter, stdout, killed: false };
          spawnedForwards.push(record);
          const fwdPort = 46000 + spawnedForwards.length;
          setTimeout(() => {
            stdout.emit("data", Buffer.from(`Forwarding: http://10.0.0.42:${fwdPort}\n`));
          }, 5);
          return Object.assign(emitter, {
            stdout: stdout as any,
            stderr: stderr as any,
            kill: () => {
              record.killed = true;
              emitter.emit("close", 0);
              return true;
            },
          }) as any;
        },
        rexDeps: {
          runRex: async (_bin, args) => {
            const cpIdx = args.indexOf("cp");
            if (cpIdx !== -1) {
              const localSrc = args[args.length - 2]!;
              const remoteDest = args[args.length - 1]!;
              const mode = fs.statSync(localSrc).mode & 0o777;
              const payload = JSON.parse(fs.readFileSync(localSrc, "utf8")) as Record<string, unknown>;
              copiedOverrides.push({ remoteDest, mode, payload });
            }
            if (args.includes("session.list")) {
              return { exitCode: 0, stdout: '{"sessions":[{"session_id":"session:peers","label":"pi-peers"}]}', stderr: "" };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          env: {},
        },
      },
    });
    servers.push(hub);

    // Production default startForwardFn + pushEndpointFn execute and write 0o600 ws-hub-endpoint.json with instanceId.
    await waitFor(() => copiedOverrides.length === 1, 3_000, 15);
    assert.ok(spawnedForwards[0]!.args.includes("--bind"));
    assert.ok(spawnedForwards[0]!.args.includes("*"));
    assert.equal(copiedOverrides[0]!.mode, 0o600);
    assert.equal(copiedOverrides[0]!.remoteDest, ":/home/peer/.pi/remote-peers/prod-worker/agent/ws-hub-endpoint.json");
    assert.equal(copiedOverrides[0]!.payload.wsUrl, "ws://host.containers.internal:46001/ws/peer");
    assert.equal(copiedOverrides[0]!.payload.instanceId, "inst-prod-1");

    // Simulate unexpected Rex tunnel process exit -> hub automatically spawns a replacement forward and re-pushes override!
    spawnedForwards[0]!.emitter.emit("close", 1);
    await waitFor(() => spawnedForwards.length === 2 && copiedOverrides.length === 2, 3_000, 15);
    assert.equal(copiedOverrides[1]!.payload.wsUrl, "ws://host.containers.internal:46002/ws/peer");

    // Mark the last peer on mediaserver stopped -> hub immediately tears down the recreated forward!
    const stopRes = await fetch(`http://127.0.0.1:${hub.port}/api/coms/supervision/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "prod-worker", project: "proj-prod" }),
    });
    assert.equal(stopRes.status, 200);
    await waitFor(() => spawnedForwards[1]!.killed === true, 2_000, 15);
  });

  it("retries loopback forward creation and endpoint push after transient post-reboot failures", async () => {
    const tmp = makeTmpDir("pi-1976-fwd-retry-");
    const tokenStorePath = path.join(tmp, "tokens.json");
    const comsQueuePath = path.join(tmp, "coms.json");
    const machine = makeMachine("mediaserver");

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
            cname: "retry-worker",
            project: "proj-retry",
            cwd: "/workspace",
            instanceId: "inst-retry-1",
            remote: true,
            machine: "mediaserver",
            remoteBackend: "podman",
            remoteAgentDir: "/home/peer/.pi/remote-peers/retry-worker/agent",
            usedRexForward: true,
            container: buildPeerContainerName("proj-retry", "retry-worker"),
            startedAt: new Date().toISOString(),
          },
        ],
      }),
      { mode: 0o600 },
    );

    let startAttempts = 0;
    let pushAttempts = 0;
    let closedCount = 0;
    const hub = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath,
      comsQueuePath,
      registerSignalHandlers: false,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [machine],
      },
      remoteForwardReconnect: {
        retryDelayMs: 25,
        maxRetries: 4,
        startForward: async () => {
          startAttempts++;
          if (startAttempts === 1) throw new Error("rex server not ready yet");
          return {
            sharedUrl: "http://10.0.0.42:47001",
            host: "10.0.0.42",
            port: 47001,
            wsPeerUrl: "ws://10.0.0.42:47001/ws/peer",
            probeUrl: "http://10.0.0.42:47001/api/health",
            containerWsPeerUrl: "ws://host.containers.internal:47001/ws/peer",
            containerProbeUrl: "http://host.containers.internal:47001/api/health",
            command: "rex forward share",
            close: () => {
              closedCount++;
            },
          };
        },
        pushEndpointOverride: async () => {
          pushAttempts++;
          return pushAttempts >= 2;
        },
      },
    });
    servers.push(hub);

    await waitFor(() => startAttempts === 2 && pushAttempts === 2, 3_000, 15);
    await hub.stop();
    servers.pop();
    assert.equal(closedCount, 1);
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
