/**
 * Focused runtime, protocol, and security-contract tests for remote machines (#1895).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import {
  findRemoteMachineForTeardown,
  mintRemoteMachineToken,
  normalizeRemoteMachineEntry,
  normalizeRemoteMachinesList,
  parseRemoteWsUrl,
  validateRemoteMachineAlias,
  verifyMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  REX_HOST_MANAGED_BY,
  buildRexMachineConnectCommand,
  clearRexHostsCache,
  provisionRemoteHubConfigViaRex,
  type RexDeps,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  formatPodmanEnvFile,
  spawnRemoteSupervisedPeer,
} from "../../../extensions/coms/coms-peers.ts";
import {
  createHubLeaseWatchdog,
} from "../../../scripts/coms-peer-supervisor.mjs";
import {
  clearSettingsCache,
  ensurePiWsHubToken,
  getSetting,
  isRemoteMachinesEnabled,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  mintSettingsRpcAuth,
} from "../../../extensions/orchestrator/settings-authority.ts";
import {
  testMutateSetting as updateSetting,
  testPidashBrowserProof,
  testTuiSettingsProof,
} from "../helpers/settings-auth.js";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { createWsHub } from "../../../scripts/ws-hub/hub.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import {
  authorizeBrowserMachinesAction,
  redactMachinesUpdateDataForRemote,
  startPidashServer,
  type PidashServerHandle,
} from "../../../scripts/pidash-server.ts";
import { type PidiffServerHandle } from "../../../scripts/pidiff-server.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import { parseWsHubMessage } from "../../../extensions/shared/ws-hub-protocol.ts";
import { createMachinesHandler, type MachinesHandlerOptions } from "../../../scripts/ws-hub/machines-handler.ts";

const servers: PiWsServerHandle[] = [];
const pidiffServers: PidiffServerHandle[] = [];
const wsClients: WsHubClient[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];
const cleanupCallbacks: Array<() => void> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): {
  machine: RemoteMachineRecord;
  plaintextToken: string;
} {
  const { plaintextToken, tokenHash } = mintRemoteMachineToken();
  return {
    plaintextToken,
    machine: {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      backend: "podman",
      maxPeers: 4,
      enabled: true,
      tokenHash,
      createdAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    },
  };
}

function invokeRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  opts: { urlPath: string; remoteAddress?: string; host?: string },
): Promise<{ statusCode: number; json: () => any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let bodyText = "";
    let ended = false;
    const req = {
      method: "GET",
      url: opts.urlPath,
      headers: { host: opts.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() { return ended; },
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
        ended = true;
        resolve({ statusCode, json: () => JSON.parse(bodyText) });
      },
    } as unknown as ServerResponse;
    const url = new URL(opts.urlPath, `http://${opts.host ?? "127.0.0.1:19190"}`);
    router(url, req, res);
  });
}

function connectWsPeer(
  port: number,
  bearerToken: string,
): Promise<{ ok: true; ws: WebSocket } | { ok: false; status: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/peer`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    sockets.push(ws);
    let settled = false;
    const finish = (v: { ok: true; ws: WebSocket } | { ok: false; status: number }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    ws.on("unexpected-response", (_req, res) => {
      finish({ ok: false, status: res.statusCode ?? 0 });
    });
    ws.on("error", (err) => {
      if (!settled) reject(err);
    });
    ws.on("open", () => {
      finish({ ok: true, ws });
    });
  });
}

async function startServer(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    ...opts,
    machinesOptions: {
      isEnabled: () => true,
      rexHostRegistrySync: false,
      ...opts.machinesOptions,
    },
  });
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0)) {
    try { fn(); } catch {}
  }
  for (const client of wsClients.splice(0)) {
    try { client.close(); } catch {}
  }
  for (const ws of sockets.splice(0)) {
    try { ws.terminate(); } catch {}
  }
  for (const p of pidiffServers.splice(0)) {
    try { await p.stop(); } catch {}
  }
  for (const s of servers.splice(0)) {
    try { await s.stop(); } catch {}
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  delete process.env.PI_WS_REMOTE_URL;
  delete process.env.PI_WS_REMOTE_TOKEN;
  delete process.env.PI_WS_HUB_TOKEN;
  delete process.env.PI_WS_DISABLE;
  delete process.env.PI_REMOTE_MACHINES_ENABLED;
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("remote-machines settings isolation & API redaction", () => {
  it("rejects remote-hub settings in project scope", () => {
    const tmp = makeTmpDir("pi-rm-settings-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { machine, plaintextToken } = makeMachine({ identityFile: "/home/user/.ssh/id_ed25519" });

    assert.equal(updateSetting(repoDir, "project", "pi_ws_remote_url", "ws://10.0.0.5:19192").ok, false);
    assert.equal(updateSetting(repoDir, "project", "pi_ws_remote_token", plaintextToken).ok, false);
    assert.equal(updateSetting(repoDir, "project", "remote_machines", [machine]).ok, false);

    // Even if written manually to project file, global-only resolution ignores project layer
    fs.writeFileSync(
      path.join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        pi_ws_remote_url: "ws://evil.example:19192",
        pi_ws_remote_token: "pirm_project_injected",
        remote_machines: [machine],
      }),
    );
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "pi_ws_remote_url"), "");
    assert.equal(getSetting(repoDir, "pi_ws_remote_token"), "");
    assert.deepEqual(getSetting(repoDir, "remote_machines"), []);
  });

  it("masks pi_ws_remote_token in /api/settings once persisted in global scope", async () => {
    const tmp = makeTmpDir("pi-rm-settings-mask-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { machine, plaintextToken } = makeMachine({ identityFile: "/home/user/.ssh/id_ed25519" });
    assert.equal(updateSetting(repoDir, "global", "pi_ws_remote_token", plaintextToken).ok, true);
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [machine]).ok, true);
    clearSettingsCache();

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    });

    const settingsRes = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(settingsRes.statusCode, 200);
    const settingsJson = settingsRes.json();
    const tokenEntry = settingsJson.settings.find((s: any) => s.key === "pi_ws_remote_token");
    const machinesEntry = settingsJson.settings.find((s: any) => s.key === "remote_machines");
    assert.ok(tokenEntry);
    assert.ok(!JSON.stringify(tokenEntry).includes(plaintextToken));
    assert.ok(String(tokenEntry.effective).includes("••••"));
    assert.ok(machinesEntry);
    assert.equal(machinesEntry.effective[0].tokenHash, "sha256:••••");
    assert.ok(!JSON.stringify(machinesEntry).includes(machine.tokenHash));
  });

  it("omits tokenHash for all callers while redacting identityFile for remote callers in /api/machines", async () => {
    const tmp = makeTmpDir("pi-rm-machines-redact-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { machine } = makeMachine({ identityFile: "/home/user/.ssh/id_ed25519" });
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [machine]).ok, true);
    clearSettingsCache();

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [
        {
          project: "repo",
          name: "worker-1",
          pid: 123,
          cwd: "/workspace/repo",
          purpose: "remote build",
          endpoint: "ws-hub://sess-1",
          busy: false,
          queueDepth: 0,
          contextUsedPct: 12,
          startedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
          remote: true,
          machine: "gpu-box",
          container: "pi-peer-repo-worker-1",
        },
      ],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    });

    const localMachinesRes = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(localMachinesRes.statusCode, 200);
    const localBody = localMachinesRes.json();
    assert.equal(localBody.count, 1);
    assert.equal(localBody.machines[0].alias, "gpu-box");
    assert.equal(localBody.machines[0].activePeers, 1);
    assert.equal(localBody.machines[0].hasToken, true);
    assert.equal(localBody.machines[0].identityFile, "/home/user/.ssh/id_ed25519");
    assert.ok(String(localBody.machines[0].rexCommand).startsWith("rex -S ssh://"));
    assert.equal("tokenHash" in localBody.machines[0], false);

    const remoteMachinesRes = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "10.0.0.99",
      host: "10.0.0.1:19190",
    });
    assert.equal(remoteMachinesRes.statusCode, 200);
    const remoteBody = remoteMachinesRes.json();
    assert.equal("tokenHash" in remoteBody.machines[0], false);
    assert.equal("identityFile" in remoteBody.machines[0], false);
    assert.ok(!String(remoteBody.machines[0].rexCommand).includes("-i"));
    assert.ok(!String(remoteBody.machines[0].rexCommand).includes("id_ed25519"));
  });

  it("redacts pi_ws_hub_token in /api/status for non-loopback callers", async () => {
    const tmp = makeTmpDir("pi-rm-status-redact-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const hubToken = "pihub_status_secret_token_9999";
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    assert.equal(updateSetting(repoDir, "global", "pi_ws_hub_token", hubToken).ok, true);
    clearSettingsCache();

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    });

    const remoteStatus = await invokeRouter(router, {
      urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "10.0.0.55",
      host: "10.0.0.1:19190",
    });
    assert.equal(remoteStatus.statusCode, 200);
    const remoteBody = remoteStatus.json();
    assert.equal(JSON.stringify(remoteBody.settings?.overrides).includes(hubToken), false);
    assert.equal(JSON.stringify(remoteBody).includes(hubToken), false);

    const localStatus = await invokeRouter(router, {
      urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(localStatus.statusCode, 200);
    const localBody = localStatus.json();
    const localOverride = localBody.settings?.overrides?.find((s: any) => s.key === "pi_ws_hub_token");
    assert.equal(localOverride?.effective, hubToken);
    assert.equal(localBody.machines?.hubToken, hubToken);
  });
});

describe("pi-ws-server SHA-256 remote machine token auth & authoritative stamping", () => {
  it("accepts valid machine token, stamps authoritative machine & remote:true ignoring spoofed fields, and rejects unknown/revoked/disabled/IP-mismatched tokens", async () => {
    const enabledRec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    const disabledRec = makeMachine({ alias: "paused-box", host: "127.0.0.1", enabled: false });
    const ipMismatchRec = makeMachine({ alias: "strict-box", host: "10.99.88.77", enabled: true, verifySourceIp: true });

    let machines: RemoteMachineRecord[] = [enabledRec.machine, disabledRec.machine, ipMismatchRec.machine];

    assert.equal(verifyMachineToken(enabledRec.plaintextToken, enabledRec.machine.tokenHash), true);
    assert.equal(verifyMachineToken("pirm_wrong", enabledRec.machine.tokenHash), false);

    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: {
        loadMachines: () => machines,
        saveMachines: (next) => {
          machines = next;
          return { ok: true };
        },
      },
    });

    // Valid token connects and authoritatively stamps machine & remote:true
    const conn = await connectWsPeer(server.port, enabledRec.plaintextToken);
    assert.equal(conn.ok, true);
    if (!conn.ok) return;

    const welcomePromise = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for welcome")), 3_000);
      conn.ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "welcome") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    conn.ws.send(
      JSON.stringify({
        type: "hello",
        role: "peer",
        protocolVersion: 1,
        sessionId: "remote-sess-1",
        project: "demo",
        cwd: "/remote/demo",
        // Deliberately spoofed machine/remote flags — server must overwrite them
        machine: "spoofed-host",
        remote: false,
      }),
    );

    const welcome = await welcomePromise;
    assert.equal(welcome.type, "welcome");
    const sess = server.sessionsHandler.getSession("remote-sess-1", { remoteCaller: false });
    assert.ok(sess);
    assert.equal(sess.remote, true);
    assert.equal(sess.machine, "gpu-box");

    // Unknown token -> 401
    const unknownRes = await connectWsPeer(server.port, "pirm_unknown_token_value");
    assert.deepEqual(unknownRes, { ok: false, status: 401 });

    // Disabled machine -> 403
    const disabledRes = await connectWsPeer(server.port, disabledRec.plaintextToken);
    assert.deepEqual(disabledRes, { ok: false, status: 403 });

    // Source-IP mismatch -> 403
    const ipMismatchRes = await connectWsPeer(server.port, ipMismatchRec.plaintextToken);
    assert.deepEqual(ipMismatchRes, { ok: false, status: 403 });

    // Revoked (removed from machines pool) -> 401
    machines = machines.filter((m) => m.alias !== "gpu-box");
    const revokedRes = await connectWsPeer(server.port, enabledRec.plaintextToken);
    assert.deepEqual(revokedRes, { ok: false, status: 401 });
  });
});

describe("remote-machines security & lifecycle regressions (#1895)", () => {
  it("machines.rotate_token and machines.set_enabled(false) revoke previously minted peer tokens for that machine", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    let machines = [rec.machine];
    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: {
        loadMachines: () => machines,
        saveMachines: (next) => {
          machines = next;
          return { ok: true };
        },
      },
    });

    const peerToken1 = server.tokenStore.mint({ role: "peer", machine: "gpu-box", remote: true });
    const firstConn = await connectWsPeer(server.port, peerToken1.token);
    assert.equal(firstConn.ok, true);

    const nowIso = new Date().toISOString();
    server.sessionsHandler.onPeerHello?.({
      sessionId: "tui-admin-1",
      project: "proj",
      cwd: process.cwd(),
      machine: "local",
      backend: "native",
      status: "idle",
      capabilities: [],
      supervised: false,
      connectedAt: nowIso,
      lastSeenAt: nowIso,
    });
    const tuiAdminCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-admin-1",
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const rotateRes: any = await server.machinesHandler.onRpc!(
      tuiAdminCtx,
      {
        type: "rpc.request",
        msgId: "rot-1",
        domain: "machines",
        method: "rotate_token",
        params: {
          alias: "gpu-box",
          _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
            action: "machines.rotate_token",
            binding: buildSettingsRpcSessionBinding("tui-admin-1"),
          }),
        },
      },
    );
    assert.equal(rotateRes.ok, true);
    assert.equal(rotateRes.revokedTokens, 1);

    const reconnectAfterRotate = await connectWsPeer(server.port, peerToken1.token);
    assert.deepEqual(reconnectAfterRotate, { ok: false, status: 401 });

    // Also verify set_enabled(false) revokes minted peer tokens
    const peerToken2 = server.tokenStore.mint({ role: "peer", machine: "gpu-box", remote: true });
    const disableRes: any = await server.machinesHandler.onRpc!(
      tuiAdminCtx,
      {
        type: "rpc.request",
        msgId: "dis-1",
        domain: "machines",
        method: "set_enabled",
        params: {
          alias: "gpu-box",
          enabled: false,
          _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
            action: "machines.set_enabled",
            binding: buildSettingsRpcSessionBinding("tui-admin-1"),
          }),
        },
      },
    );
    assert.equal(disableRes.ok, true);
    assert.equal(disableRes.revokedTokens, 1);
    assert.equal(server.tokenStore.verify(peerToken2.token, "peer"), null);
  });

  it("createHubLeaseWatchdog resets unreachable timer when hub recovers before leaseMs", async () => {
    let clock = 1_000;
    let reachable = false;
    let expiredCalls = 0;
    const wd = createHubLeaseWatchdog({
      leaseMs: 10_000,
      probeHub: async () => reachable,
      onLeaseExpired: () => { expiredCalls++; },
      healthyIntervalMs: 50,
      initialBackoffMs: 50,
      now: () => clock,
    });

    await wd.tick(); // fail_since = 1000
    clock = 6_000;
    await wd.tick(); // 5s unreachable < 10s
    reachable = true;
    clock = 7_000;
    await wd.tick(); // recovery resets fail_since
    reachable = false;
    clock = 8_000;
    await wd.tick(); // new fail_since = 8000
    clock = 17_999;
    await wd.tick(); // 9.999s since new outage < 10s
    assert.equal(expiredCalls, 0);
  });

  it("createHubLeaseWatchdog fires onLeaseExpired when hub remains unreachable past leaseMs", async () => {
    let clock = 1_000;
    let expiredCalls = 0;
    const wd = createHubLeaseWatchdog({
      leaseMs: 10_000,
      probeHub: async () => false,
      onLeaseExpired: () => { expiredCalls++; },
      healthyIntervalMs: 50,
      initialBackoffMs: 50,
      now: () => clock,
    });

    await wd.tick(); // fail_since = 1000
    clock = 11_000;
    await wd.tick(); // 10s >= 10s -> expires
    assert.equal(expiredCalls, 1);
  });

  it("formatPodmanEnvFile emits unquoted KEY=VALUE lines and rejects newlines or invalid keys", () => {
    const out = formatPodmanEnvFile([
      ["PI_WS_URL", "ws://10.0.0.1:19192/ws/peer"],
      ["PI_WS_TOKEN", "tok_abc123"],
      ["PI_PEER_PURPOSE", "fix auth & tests"],
    ]);
    assert.equal(
      out,
      "PI_WS_URL=ws://10.0.0.1:19192/ws/peer\nPI_WS_TOKEN=tok_abc123\nPI_PEER_PURPOSE=fix auth & tests\n",
    );
    assert.ok(!out.includes("'"));
    assert.ok(!out.includes('"'));
    assert.throws(() => formatPodmanEnvFile([["PI_WS_TOKEN", "bad\nline"]]), /newline/i);
    assert.throws(() => formatPodmanEnvFile([["BAD-KEY", "v"]]), /Invalid remote peer env key/);
  });

  it("parseRemoteWsUrl accepts root or /ws/peer paths and rejects arbitrary paths, queries, or fragments", () => {
    assert.equal(parseRemoteWsUrl("ws://10.0.0.5:19192"), "ws://10.0.0.5:19192");
    assert.equal(parseRemoteWsUrl("wss://hub.example/"), "wss://hub.example/");
    assert.equal(parseRemoteWsUrl("wss://hub.example:8443/ws/peer"), "wss://hub.example:8443/ws/peer");
    assert.equal(parseRemoteWsUrl("wss://hub.example/base"), null);
    assert.equal(parseRemoteWsUrl("wss://hub.example/ws/peer?foo=1"), null);
    assert.equal(parseRemoteWsUrl("wss://hub.example/ws/peer#frag"), null);
  });

  it("spawnRemoteSupervisedPeer enforces maxPeers under concurrent spawns, writes unquoted container env, deletes peer.env, updates git checkout, and cleans up on post-launch failure", async () => {
    const tmp = makeTmpDir("pi-rm-spawn-");
    const { machine } = makeMachine({ alias: "gpu-box", backend: "podman", maxPeers: 1 });

    let releaseFirstProbe!: () => void;
    const probeGate = new Promise<void>((r) => { releaseFirstProbe = r; });
    const rexCalls: Array<{ cmd: string; stdin: string }> = [];

    const makeMockRex = (onCall?: (args: readonly string[]) => void): RexRunner => async (_bin, args) => {
      onCall?.(args);
      if (args.includes("cp")) {
        const dest = args[args.length - 1] ?? "";
        const src = args[args.length - 2] ?? "";
        const content = dest.includes("peer.env") && src && fs.existsSync(src) ? fs.readFileSync(src, "utf8") : "";
        rexCalls.push({ cmd: args.join(" "), stdin: content });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        rexCalls.push({ cmd: args.join(" "), stdin: script });
        return { exitCode: 0, stdout: JSON.stringify({ block_id: script.includes("REMOTE_HOME") ? "blk-h" : "blk-p", revision: 0 }), stderr: "" };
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
          return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-h" ? "REMOTE_HOME=/home/worker" : "" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const baseArgs = {
      project: "demo",
      cwd: tmp,
      machineAlias: "gpu-box",
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 19192,
      localHubHttpBaseUrl: "http://127.0.0.1:19192",
      agentDir: tmp,
      podmanImage: "localhost/pi-peer:8f00d03ffecf",
      hubLeaseMs: 60_000,
      remoteMachinesEnabled: true,
    };

    const p1 = spawnRemoteSupervisedPeer({
      ...baseArgs,
      cname: "worker-1",
      deps: {
        probeRemoteMachine: async () => {
          await probeGate;
          return {
            ok: true,
            alias: "gpu-box",
            backend: "podman",
            rexOk: true,
            backendOk: true,
            reverseHubOk: true,
            hubProbeUrl: "http://10.0.0.1:19192/api/health",
            versions: { podman: "5.2.0" },
            errors: [],
            latencyMs: 5,
          };
        },
        resolveGitSpec: () => ({ ok: true, spec: { httpsUrl: "https://github.com/org/repo.git", branch: "main", headSha: "abc" } }),
        resolveGithubToken: () => "ghp_secret",
        syncPiConfig: async (_m, remoteHome) => ({
          ok: true,
          remoteDir: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef`,
          entrypointPath: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh`,
          hash: "0123456789abcdef",
          cached: true,
          fileCount: 42,
        }),
        mintToken: async () => ({ tokenId: "tok-1", token: "raw-peer-token" }),
        revokeToken: async () => true,
        packHost: async () => [],
        upsertSupervision: async () => true,
        rexDeps: { runRex: makeMockRex() },
      },
    });

    // Second concurrent spawn against maxPeers=1 must fail atomically before probe resolves!
    const r2 = await spawnRemoteSupervisedPeer({
      ...baseArgs,
      cname: "worker-2",
    });
    assert.equal(r2.ok, false);
    assert.match(r2.message, /maxPeers/i);

    releaseFirstProbe();
    const r1 = await p1;
    assert.equal(r1.ok, true, r1.message);

    const envWrite = rexCalls.find((c) => c.cmd.includes("peer.env"));
    assert.ok(envWrite);
    assert.ok(envWrite.stdin.includes("PI_WS_TOKEN=raw-peer-token\n"));
    assert.ok(envWrite.stdin.includes("PI_CODING_AGENT_DIR=/home/peer/.pi/agent\n"));
    assert.ok(!envWrite.stdin.includes("'raw-peer-token'"));

    const cloneCall = rexCalls.find((c) => c.stdin.includes("git -C"));
    assert.ok(cloneCall);
    assert.ok(cloneCall.stdin.includes("checkout -B 'main' FETCH_HEAD"));
    assert.ok(cloneCall.stdin.includes("reset --hard FETCH_HEAD"));

    const launchCall = rexCalls.find((c) => c.stdin.includes("podman run"));
    assert.ok(launchCall);
    assert.ok(launchCall.stdin.includes("trap 'rm -f -- \"$ENV_FILE\"' EXIT"));
    assert.ok(launchCall.stdin.includes(":/home/peer/.pi/agent:rw"));
    assert.ok(launchCall.stdin.includes("command -v wget"));

    // Verify legacy native remote machines are rejected fail-closed without calling Rex or minting a token
    const legacyNativeMachine = {
      ...makeMachine({ alias: "cpu-box", maxPeers: 2 }).machine,
      backend: "native" as unknown as "podman",
    };
    let nativeProbeCalled = false;
    let nativeMintCalled = false;
    let nativeRexCalled = false;
    const nativeRes = await spawnRemoteSupervisedPeer({
      ...baseArgs,
      cname: "native-1",
      machineAlias: "cpu-box",
      machines: [legacyNativeMachine],
      deps: {
        probeRemoteMachine: async () => {
          nativeProbeCalled = true;
          throw new Error("should not probe native backend");
        },
        resolveGitSpec: () => ({ ok: true, spec: { httpsUrl: "https://github.com/org/repo.git", branch: "main", headSha: "abc" } }),
        resolveGithubToken: () => "",
        mintToken: async () => {
          nativeMintCalled = true;
          return { tokenId: "tok-2", token: "raw-native-token" };
        },
        revokeToken: async () => true,
        packHost: async () => [],
        upsertSupervision: async () => true,
        rexDeps: {
          runRex: async () => {
            nativeRexCalled = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      },
    });
    assert.equal(nativeRes.ok, false);
    assert.match(nativeRes.message, /unsandboxed remote backend "native" is disabled.*podman/i);
    assert.equal(nativeProbeCalled, false);
    assert.equal(nativeMintCalled, false);
    assert.equal(nativeRexCalled, false);

    // Verify post-launch failure cleans up remote container and revokes token
    let revokedOnFail = false;
    let removedContainerOnFail = false;
    const failRes = await spawnRemoteSupervisedPeer({
      ...baseArgs,
      cname: "worker-fail",
      deps: {
        probeRemoteMachine: async () => ({
          ok: true,
          alias: "gpu-box",
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl: "http://10.0.0.1:19192/api/health",
          versions: { podman: "5.2.0" },
          errors: [],
          latencyMs: 1,
        }),
        resolveGitSpec: () => ({ ok: true, spec: { httpsUrl: "https://github.com/org/repo.git", branch: "main", headSha: "abc" } }),
        resolveGithubToken: () => "",
        syncPiConfig: async (_m, remoteHome) => ({
          ok: true,
          remoteDir: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef`,
          entrypointPath: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh`,
          hash: "0123456789abcdef",
          cached: true,
          fileCount: 42,
        }),
        mintToken: async () => ({ tokenId: "tok-fail", token: "raw-fail" }),
        revokeToken: async (_url, id) => {
          if (id === "tok-fail") revokedOnFail = true;
          return true;
        },
        packHost: async () => [],
        upsertSupervision: async () => false,
        rexDeps: {
          runRex: makeMockRex((args) => {
            if (args.join(" ").includes("podman rm -f --")) removedContainerOnFail = true;
          }),
        },
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(revokedOnFail, true);
    assert.equal(removedContainerOnFail, true);
    assert.ok(buildRexMachineConnectCommand(machine).startsWith("rex -S ssh://"));
  });
});

describe("static pi_ws_hub_token & automatic SSH remote provisioning (#1895)", () => {
  function connectWsPath(
    port: number,
    wsPath: "/ws/peer" | "/ws/client",
    bearerToken: string,
  ): Promise<{ ok: true; ws: WebSocket } | { ok: false; status: number }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, {
        headers: { Authorization: `Bearer ${bearerToken}` },
      });
      sockets.push(ws);
      let settled = false;
      const finish = (v: { ok: true; ws: WebSocket } | { ok: false; status: number }) => {
        if (settled) return;
        settled = true;
        resolve(v);
      };
      ws.on("unexpected-response", (_req, res) => finish({ ok: false, status: res.statusCode ?? 0 }));
      ws.on("error", (err) => { if (!settled) reject(err); });
      ws.on("open", () => finish({ ok: true, ws }));
    });
  }

  it("pi_ws_hub_token is global-only and authenticates /ws/peer without remote_machines, stamping remote:true and sanitized hostname", async () => {
    const tmp = makeTmpDir("pi-hub-tok-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    // Global-only enforcement
    assert.equal(updateSetting(repoDir, "project", "pi_ws_hub_token", "proj-injected").ok, false);
    fs.writeFileSync(path.join(repoDir, ".pi", "pi-config-settings.json"), JSON.stringify({ pi_ws_hub_token: "proj-injected" }));
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "pi_ws_hub_token"), "");

    // Auto-generated once on first use and persisted with 0o600
    const hubToken = ensurePiWsHubToken(repoDir);
    assert.ok(hubToken.length >= 16);
    assert.equal(ensurePiWsHubToken(repoDir), hubToken);
    assert.equal(fs.statSync(globalPath).mode & 0o777, 0o600);

    // Zero-registration /ws/peer connection with empty remote_machines pool
    const server = await startServer({
      isLocalClient: () => false,
      hubToken,
      machinesOptions: { loadMachines: () => [] },
    });

    const conn = await connectWsPath(server.port, "/ws/peer", hubToken);
    assert.equal(conn.ok, true);
    if (!conn.ok) return;

    const welcomePromise = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for welcome")), 3_000);
      conn.ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "welcome") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    conn.ws.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        sessionId: "zero-reg-sess-1",
        project: "demo",
        cwd: "/remote/demo",
        hostname: "My GPU Box!!01",
      }),
    );

    const welcome = await welcomePromise;
    assert.equal(welcome.type, "welcome");
    const sess = server.sessionsHandler.getSession("zero-reg-sess-1", { remoteCaller: false });
    assert.ok(sess);
    assert.equal(sess.remote, true);
    assert.equal(sess.machine, "my-gpu-box-01");
  });

  it("redacts/omits pi_ws_hub_token from non-loopback HTTP /api/machines and /api/settings while exposing it to loopback", async () => {
    const tmp = makeTmpDir("pi-hub-redact-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const customHubToken = "pihub_visible_local_only_9876";
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    assert.equal(updateSetting(repoDir, "global", "pi_ws_hub_token", customHubToken).ok, true);
    clearSettingsCache();

    const deps: PidashApiDeps = {
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    };
    const router = createPidashApiRouter(deps);

    // Loopback sees plaintext token in /api/machines and /api/settings
    const localMachines = await invokeRouter(router, { urlPath: "/api/machines", remoteAddress: "127.0.0.1", host: "127.0.0.1:19190" });
    assert.equal(localMachines.statusCode, 200);
    assert.equal(localMachines.json().hubToken, customHubToken);

    const localSettings = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(localSettings.statusCode, 200);
    const localHubEntry = localSettings.json().settings.find((s: any) => s.key === "pi_ws_hub_token");
    assert.equal(localHubEntry.effective, customHubToken);

    // Non-loopback omits hubToken in /api/machines and masks pi_ws_hub_token in /api/settings
    const remoteMachines = await invokeRouter(router, { urlPath: "/api/machines", remoteAddress: "10.0.0.55", host: "10.0.0.1:19190" });
    assert.equal(remoteMachines.statusCode, 200);
    assert.equal("hubToken" in remoteMachines.json(), false);
    assert.equal(JSON.stringify(remoteMachines.json()).includes(customHubToken), false);

    const remoteSettings = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "10.0.0.55",
      host: "10.0.0.1:19190",
    });
    assert.equal(remoteSettings.statusCode, 200);
    const remoteHubEntry = remoteSettings.json().settings.find((s: any) => s.key === "pi_ws_hub_token");
    assert.ok(String(remoteHubEntry.effective).includes("••••"));
    assert.equal(JSON.stringify(remoteHubEntry).includes(customHubToken), false);
  });

  it("provisionRemoteHubConfigViaRex transfers token via 0o600 rex cp (not argv) and atomically merges 0o600 settings preserving existing keys", async () => {
    const tmp = makeTmpDir("pi-provision-rex-");
    const fakeHome = path.join(tmp, "remote-home");
    const piDir = path.join(fakeHome, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    const existingSettingsPath = path.join(piDir, "pi-config-settings.json");
    fs.writeFileSync(
      existingSettingsPath,
      JSON.stringify({ dco: true, custom_keep: "preserve-me" }, null, 2) + "\n",
      "utf8",
    );

    const recordedArgv: string[] = [];
    let lastScriptOut = "";
    const runRex: RexRunner = async (_bin, args) => {
      recordedArgv.push(args.join(" "));
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("cp")) {
        const src = args[args.length - 2]!;
        const dest = args[args.length - 1]!.replace(/^:/, "");
        fs.copyFileSync(src, path.join(fakeHome, dest));
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        lastScriptOut = execFileSync("/bin/sh", ["-c", script], {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: fakeHome,
            XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });
        return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-prov-1", revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") return { exitCode: 0, stdout: JSON.stringify({ content: lastScriptOut }), stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const { machine } = makeMachine({ alias: "gpu-box", host: "10.0.0.42", port: 2222, user: "worker" });
    const hubToken = "pihub_stdin_only_secret_4242";
    const hubWsUrl = "ws://10.0.0.1:19192";

    const res = await provisionRemoteHubConfigViaRex(machine, hubWsUrl, hubToken, { runRex });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.remoteSettingsPath, existingSettingsPath);
    assert.equal(res.hubWsUrl, hubWsUrl);

    // Token MUST NOT appear anywhere in Rex CLI argv
    assert.equal(recordedArgv.join("\n").includes(hubToken), false);

    // Resulting settings file is 0o600 and preserves existing keys alongside merged remote hub keys
    assert.equal(fs.statSync(existingSettingsPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(piDir).mode & 0o777, 0o700);
    const merged = JSON.parse(fs.readFileSync(existingSettingsPath, "utf8"));
    assert.equal(merged.dco, true);
    assert.equal(merged.custom_keep, "preserve-me");
    assert.equal(merged.pi_ws_remote_url, hubWsUrl);
    assert.equal(merged.pi_ws_remote_token, hubToken);
  });

  it("parseWsHubMessage ignores unknown future capability strings in welcome while rejecting non-string or empty entries", () => {
    const parsed = parseWsHubMessage(
      JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "hub-1",
        role: "peer",
        sessionId: "sess-1",
        capabilities: ["session", "coms", "future-domain", "coms"],
      }),
    );
    assert.ok(parsed);
    assert.equal(parsed.type, "welcome");
    assert.deepEqual(parsed.capabilities, ["session", "coms"]);

    assert.equal(
      parseWsHubMessage(
        JSON.stringify({
          type: "welcome",
          protocolVersion: 1,
          serverId: "hub-1",
          role: "peer",
          capabilities: ["session", 123],
        }),
      ),
      null,
    );
    assert.equal(
      parseWsHubMessage(
        JSON.stringify({
          type: "welcome",
          protocolVersion: 1,
          serverId: "hub-1",
          role: "peer",
          capabilities: ["session", "   "],
        }),
      ),
      null,
    );
  });
});

describe("per-machine provisioning, auth revocation, remote-hub guard, and remote attach surfaces", () => {
  const localRpcCtx = {
    callerRole: "peer" as const,
    callerSessionId: "tui-local-1",
    remoteCaller: false,
    isLoopback: true,
    broadcastEvent: () => {},
    callPeerRpc: async () => { throw new Error("unused"); },
    forwardToPeer: async () => { throw new Error("unused"); },
  };
  const localSessionBinding = buildSettingsRpcSessionBinding("tui-local-1");

  it("machines.add provisions the machine's unique plaintextToken rather than pi_ws_hub_token", async () => {
    let machines: RemoteMachineRecord[] = [];
    const provisionedTokens: string[] = [];
    const sharedHubToken = "pihub_shared_static_secret_1111";

    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadMachines: () => machines,
      saveMachines: (next) => {
        machines = next;
        return { ok: true };
      },
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      ensureHubToken: () => sharedHubToken,
      provisionMachineFn: async (_machine, hubWsUrl, token) => {
        provisionedTokens.push(token);
        return { ok: true, remoteSettingsPath: "/home/worker/.pi/pi-config-settings.json", hubWsUrl };
      },
    });

    const addRes: any = await handler.onRpc!(localRpcCtx, {
      type: "rpc.request",
      msgId: "add-1",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "gpu-add",
        host: "10.0.0.42",
        user: "worker",
        backend: "podman",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.add",
          binding: localSessionBinding,
        }),
      },
    });

    assert.equal(addRes.ok, true);
    assert.equal(provisionedTokens.length, 1);
    assert.equal(provisionedTokens[0], addRes.plaintextToken);
    assert.notEqual(provisionedTokens[0], sharedHubToken);
    assert.equal(verifyMachineToken(provisionedTokens[0]!, machines[0]!.tokenHash), true);
  });

  it("machines.sync persists a newly minted tokenHash only when SSH provisioning succeeds", async () => {
    const initial = makeMachine({ alias: "gpu-sync", host: "10.0.0.42", user: "worker" });
    const originalHash = initial.machine.tokenHash;
    let machines: RemoteMachineRecord[] = [initial.machine];
    let shouldSucceed = false;
    let lastProvisionedToken = "";

    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadMachines: () => machines,
      saveMachines: (next) => {
        machines = next;
        return { ok: true };
      },
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      provisionMachineFn: async (_machine, hubWsUrl, token) => {
        lastProvisionedToken = token;
        if (!shouldSucceed) return { ok: false, error: "ssh unreachable" };
        return { ok: true, remoteSettingsPath: "/home/worker/.pi/pi-config-settings.json", hubWsUrl };
      },
    });

    const failRes: any = await handler.onRpc!(localRpcCtx, {
      type: "rpc.request",
      msgId: "sync-fail",
      domain: "machines",
      method: "machines.sync",
      params: {
        alias: "gpu-sync",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.sync",
          binding: localSessionBinding,
        }),
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(machines[0]!.tokenHash, originalHash);

    shouldSucceed = true;
    const okRes: any = await handler.onRpc!(localRpcCtx, {
      type: "rpc.request",
      msgId: "sync-ok",
      domain: "machines",
      method: "machines.sync",
      params: {
        alias: "gpu-sync",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.sync",
          binding: localSessionBinding,
        }),
      },
    });
    assert.equal(okRes.ok, true);
    assert.notEqual(machines[0]!.tokenHash, originalHash);
    assert.notEqual(lastProvisionedToken, initial.plaintextToken);
    assert.equal(verifyMachineToken(lastProvisionedToken, machines[0]!.tokenHash), true);
  });

  it("accepts the shared hub token from a disabled machine without identifying it as that machine", async () => {
    const disabled = makeMachine({ alias: "paused-gpu", host: "10.0.0.77", enabled: false });
    const hubToken = "pihub_static_disabled_check_3333";
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [disabled.machine],
      loadHubToken: () => hubToken,
    });

    assert.deepEqual(await handler.verifyStaticHubToken(hubToken, "10.0.0.77"), { ok: true, matchedMachine: null });
    assert.equal((await handler.verifyStaticHubToken("wrong", "10.0.0.77")).ok, false);
  });

  it("connects a shared-token peer that uses a configured machine's name, but labels it unverified", () => {
    const { machine } = makeMachine({ alias: "gpu-strict", host: "10.99.88.77", enabled: true });
    const { findMatchingMachine } = createMachinesHandler({ isEnabled: () => true, loadMachines: () => [machine] });
    const hub = createWsHub({ resolveStaticHubMachine: findMatchingMachine });
    let session: any;
    hub.registerHandler({ domain: "session", onPeerHello: (record: any) => { session = record; } } as any);

    const sent: any[] = [];
    let closed = false;
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (raw: string) => { sent.push(JSON.parse(raw)); },
      close: () => { closed = true; },
    });
    hub.attachPeerSocket(socket as any, {
      remoteCaller: true, isLoopback: false, token: null, remoteMachine: null, staticHubAuth: true,
    } as any);
    socket.emit("message", JSON.stringify({
      type: "hello", role: "peer", protocolVersion: 1, sessionId: "same-name", project: "demo", cwd: "/remote/demo", hostname: "GPU-Strict",
    }));

    assert.equal(closed, false);
    assert.equal(sent[0]?.type, "welcome");
    assert.equal(session?.remote, true);
    assert.equal(session?.machine, "gpu-strict (unverified)");
    assert.equal(validateRemoteMachineAlias(session.machine).ok, false);
  });

  it("createWsHubClient fires onAuthRevoked once without reconnecting on WS close 4003", async () => {
    const rec = makeMachine({ alias: "gpu-revoke", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: { loadMachines: () => [rec.machine] },
    });

    const revoked: Array<{ code?: number; statusCode?: number; reason?: string }> = [];
    let connectAttempts = 0;
    let welcomeResolve!: () => void;
    const welcomed = new Promise<void>((r) => { welcomeResolve = r; });
    let revokedResolve!: () => void;
    const revokedOnce = new Promise<void>((r) => { revokedResolve = r; });

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      reconnect: true,
      createWebSocket: (url, wsOpts) => {
        connectAttempts++;
        return new WebSocket(url, wsOpts as any);
      },
      hello: {
        sessionId: "revoke-close-sess",
        project: "demo",
        cwd: "/remote/demo",
      },
      onAuthRevoked: (info) => {
        revoked.push(info);
        revokedResolve();
      },
    });
    wsClients.push(client);
    client.onWelcome(() => welcomeResolve());
    client.connect();

    await welcomed;
    assert.equal(server.hub.disconnectPeersByMachine("gpu-revoke", "Remote machine revoked"), 1);
    await revokedOnce;
    await new Promise((r) => setTimeout(r, 600));

    assert.equal(revoked.length, 1);
    assert.equal(revoked[0]?.code, 4003);
    assert.equal(connectAttempts, 1);
    assert.equal(client.isConnected(), false);
  });

  it("createWsHubClient fires onAuthRevoked once without reconnecting on HTTP 401/403 upgrade rejection", async () => {
    const disabled = makeMachine({ alias: "gpu-http-reject", host: "127.0.0.1", enabled: false });
    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: { loadMachines: () => [disabled.machine] },
    });

    const revoked: Array<{ code?: number; statusCode?: number; reason?: string }> = [];
    let connectAttempts = 0;
    let revokedResolve!: () => void;
    const revokedOnce = new Promise<void>((r) => { revokedResolve = r; });

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: disabled.plaintextToken,
      reconnect: true,
      createWebSocket: (url, wsOpts) => {
        connectAttempts++;
        return new WebSocket(url, wsOpts as any);
      },
      hello: {
        sessionId: "revoke-http-sess",
        project: "demo",
        cwd: "/remote/demo",
      },
      onAuthRevoked: (info) => {
        revoked.push(info);
        revokedResolve();
      },
    });
    wsClients.push(client);
    client.connect();

    await revokedOnce;
    await new Promise((r) => setTimeout(r, 600));

    assert.equal(revoked.length, 1);
    assert.equal(revoked[0]?.statusCode, 403);
    assert.equal(connectAttempts, 1);
    assert.equal(client.isConnected(), false);
  });

  function registerPiWsExecutor(
    probeHealthFn: () => Promise<any>,
  ): (action: string, ctx: any, opts?: any) => Promise<any> {
    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    const prevOneshot = process.env.PI_ONESHOT;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_ONESHOT;

    const eventHandlers = new Map<string, Array<(...args: any[]) => any>>();
    const daemonExecutors = new Map<string, (action: string, ctx: any, opts?: any) => Promise<any>>();
    const fakePi = {
      on(event: string, fn: (...args: any[]) => any) {
        const list = eventHandlers.get(event) ?? [];
        list.push(fn);
        eventHandlers.set(event, list);
      },
      registerCommand() {},
      sendMessage() {},
      sendUserMessage() {},
      events: {
        on() {},
        emit(ev: string, payload: any) {
          if (ev === "daemon:register-handler" && payload?.name && typeof payload?.execute === "function") {
            daemonExecutors.set(payload.name, payload.execute);
          }
        },
      },
    } as any;

    registerWsHub(fakePi, {
      probeHealthFn,
      spawnDaemonFn: () => {},
      stopProcessFn: () => false,
    });
    cleanupCallbacks.push(() => {
      for (const fn of eventHandlers.get("session_shutdown") ?? []) fn();
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      if (prevOneshot === undefined) delete process.env.PI_ONESHOT;
      else process.env.PI_ONESHOT = prevOneshot;
    });

    const exec = daemonExecutors.get("pi-ws");
    assert.ok(exec);
    return exec;
  }

  it("pi-ws status omits plaintext pi_ws_hub_token for both stopped and running states", async () => {
    const tmp = makeTmpDir("pi-ws-status-redact-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    const secretToken = "pihub_status_plaintext_secret_9876"; // pragma: allowlist secret — synthetic test sentinel
    assert.equal(updateSetting(tmp, "global", "pi_ws_hub_token", secretToken).ok, true);
    clearSettingsCache();

    let running = false;
    const piWsExec = registerPiWsExecutor(async () =>
      running
        ? {
            ok: true,
            status: "ok",
            port: 19192,
            bind: "127.0.0.1",
            pid: 4242,
            sessions: 1,
            peers: 1,
            clients: 0,
            domains: ["coms"],
            protocolVersion: 1,
          }
        : null,
    );
    const fakeCtx = { cwd: tmp, hasUI: false };

    const stoppedRes = await piWsExec("status", fakeCtx, { notifyProgress: false });
    assert.equal(stoppedRes.ok, true);
    assert.equal(stoppedRes.running, false);
    assert.equal(stoppedRes.text.includes(secretToken), false);
    assert.ok(stoppedRes.text.includes("configured"));

    running = true;
    const runningRes = await piWsExec("status", fakeCtx, { notifyProgress: false });
    assert.equal(runningRes.ok, true);
    assert.equal(runningRes.running, true);
    assert.equal(runningRes.text.includes(secretToken), false);
    assert.ok(runningRes.text.includes("configured"));
  });
});

describe("remote_machines_enabled master toggle", () => {
  function setupIsolatedSettings(prefix: string): { repoDir: string; globalPath: string } {
    const tmp = makeTmpDir(prefix);
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    return { repoDir, globalPath };
  }

  it("ignores remote_machines_enabled written directly to project settings", () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-project-ignore-");

    fs.writeFileSync(
      path.join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ remote_machines_enabled: true }),
    );
    clearSettingsCache();

    assert.equal(getSetting(repoDir, "remote_machines_enabled"), false);
    assert.equal(isRemoteMachinesEnabled(repoDir), false);
  });

  it("rejects /ws/peer machine token auth with 403 when remote machines are disabled", async () => {
    const rec = makeMachine({ alias: "gpu-disabled", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: {
        isEnabled: () => false,
        loadMachines: () => [rec.machine],
      },
    });

    const conn = await connectWsPeer(server.port, rec.plaintextToken);
    assert.equal(conn.ok, false);
    if (!conn.ok) {
      assert.equal(conn.status, 403);
    }
  });

  it("rejects /ws/peer static hub token auth with 403 when remote machines are disabled", async () => {
    const hubToken = "pihub_disabled_gate_static_token";
    const server = await startServer({
      isLocalClient: () => false,
      hubToken,
      machinesOptions: {
        isEnabled: () => false,
        loadMachines: () => [],
      },
    });

    const conn = await connectWsPeer(server.port, hubToken);
    assert.equal(conn.ok, false);
    if (!conn.ok) {
      assert.equal(conn.status, 403);
    }
  });

  function sendHelloAndWaitWelcome(ws: WebSocket, sessionId: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for welcome (${sessionId})`)), 3_000);
      const onMsg = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "welcome") {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve();
        }
      };
      ws.on("message", onMsg);
      ws.send(
        JSON.stringify({
          type: "hello",
          role: "peer",
          protocolVersion: 1,
          sessionId,
          project: "demo",
          cwd: "/remote/demo",
        }),
      );
    });
  }

  it("machines.enforce_disabled disconnects already-connected remote peers with 4003 and revokes remote tokens while keeping local peers connected", async () => {
    let enabled = true;
    const rec = makeMachine({ alias: "gpu-enforce", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => enabled,
        loadMachines: () => [rec.machine],
      },
    });

    const remoteTok = server.tokenStore.mint({ role: "peer", remote: true, machine: rec.machine.alias });
    const localTok = server.tokenStore.mint({ role: "peer" });

    const remoteConn = await connectWsPeer(server.port, remoteTok.token);
    assert.equal(remoteConn.ok, true);
    if (!remoteConn.ok) return;
    await sendHelloAndWaitWelcome(remoteConn.ws, "remote-enforce-peer");

    const localPeer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      reconnect: false,
      hello: { sessionId: "local-enforce-peer", project: "demo", cwd: "/local/demo" },
    });
    wsClients.push(localPeer);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for local peer welcome")), 3_000);
      localPeer.onWelcome(() => {
        clearTimeout(timer);
        resolve();
      });
      localPeer.connect();
    });

    const remoteCloseCode = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for remote peer close 4003")), 3_000);
      remoteConn.ws.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    enabled = false;
    const enforceRes = await localPeer.rpc<{
      ok: boolean;
      enabled: boolean;
      revokedTokens: number;
      disconnectedPeers: number;
    }>("machines", "enforce_disabled", {});

    assert.equal(enforceRes.ok, true);
    assert.equal(enforceRes.enabled, false);
    assert.equal(enforceRes.disconnectedPeers, 1);
    assert.equal(enforceRes.revokedTokens, 1);
    assert.equal(await remoteCloseCode, 4003);
    assert.equal(server.tokenStore.verify(remoteTok.token, "peer"), null);
    assert.ok(server.tokenStore.verify(localTok.token, "peer"));
    assert.equal(localPeer.isConnected(), true);
    assert.equal(server.hub.isPeerConnected("local-enforce-peer"), true);
  });

  it("closes an already-connected remote peer with 4003 and drops its inbound WS frame when isEnabled flips to false without enforce_disabled", async () => {
    let enabled = true;
    let rpcCalls = 0;
    const rec = makeMachine({ alias: "gpu-inbound-drop", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => enabled,
        loadMachines: () => [rec.machine],
      },
      handlers: [
        {
          domain: "runtime",
          onRpc: async () => {
            rpcCalls++;
            return { ok: true };
          },
        },
      ],
    });

    const conn = await connectWsPeer(server.port, rec.plaintextToken);
    assert.equal(conn.ok, true);
    if (!conn.ok) return;
    await sendHelloAndWaitWelcome(conn.ws, "remote-inbound-drop-peer");

    const receivedAfterDisable: string[] = [];
    conn.ws.on("message", (raw) => {
      receivedAfterDisable.push(String(raw));
    });
    const closeCodePromise = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for close 4003")), 3_000);
      conn.ws.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    enabled = false;
    conn.ws.send(
      JSON.stringify({
        type: "rpc.request",
        msgId: "drop-inbound-1",
        domain: "runtime",
        method: "runtime.ping",
        params: {},
      }),
    );

    assert.equal(await closeCodePromise, 4003);
    assert.equal(rpcCalls, 0);
    assert.deepEqual(receivedAfterDisable, []);
  });
});

describe("remote-machines Podman-only fail-closed (#1962)", () => {
  const makeRawEntry = (overrides: Record<string, unknown> = {}) => ({
    alias: "gpu-box",
    host: "100.64.0.12",
    port: 22,
    user: "dev",
    tokenHash: mintRemoteMachineToken().tokenHash,
    ...overrides,
  });

  it("rejects backend: 'native' in normalizeRemoteMachineEntry", () => {
    const res = normalizeRemoteMachineEntry(makeRawEntry({ backend: "native" }));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.error, /unsandboxed remote backend "native" is disabled.*podman/i);
    }
  });

  it("rejects legacy native entries in strict mode in normalizeRemoteMachinesList", () => {
    const list = [
      makeRawEntry({ alias: "podman-box", backend: "podman" }),
      makeRawEntry({ alias: "native-box", host: "100.64.0.13", backend: "native" }),
    ];
    const strictRes = normalizeRemoteMachinesList(list, { mode: "strict" });
    assert.equal(strictRes.ok, false);
    if (!strictRes.ok) {
      assert.match(strictRes.error, /unsandboxed remote backend "native" is disabled.*podman/i);
    }
  });

  it("skips legacy native entries with a warning in lenient mode in normalizeRemoteMachinesList", () => {
    const list = [
      makeRawEntry({ alias: "podman-box", backend: "podman" }),
      makeRawEntry({ alias: "native-box", host: "100.64.0.13", backend: "native" }),
    ];
    const warnings: string[] = [];
    const lenientRes = normalizeRemoteMachinesList(list, {
      mode: "lenient",
      logger: { warn: (msg) => warnings.push(String(msg)) },
    });
    assert.equal(lenientRes.ok, true);
    if (lenientRes.ok) {
      assert.deepEqual(lenientRes.value.map((m) => m.alias), ["podman-box"]);
    }
    assert.ok(warnings.some((w) => w.includes("remote_machine_entry_skipped")));
  });

  it("resolves legacy native entry coordinates via findRemoteMachineForTeardown", () => {
    const raw = [
      makeRawEntry({ alias: "legacy-native", host: "100.64.0.13", port: 2222, user: "ops", backend: "native" }),
    ];
    const target = findRemoteMachineForTeardown(raw, "legacy-native");
    assert.deepEqual(target, {
      alias: "legacy-native",
      host: "100.64.0.13",
      port: 2222,
      user: "ops",
    });
  });

  it("returns undefined from findRemoteMachineForTeardown for unsafe host coordinates", () => {
    const raw = [makeRawEntry({ alias: "bad-host", host: "-oProxyCommand=evil", backend: "native" })];
    assert.equal(findRemoteMachineForTeardown(raw, "bad-host"), undefined);
  });

  async function registerRuntimePeerSession(
    server: PiWsServerHandle,
    ws: WebSocket,
    peerSid: string,
    runtimeSid: string,
    extraRegister: Record<string, unknown> = {},
  ) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for welcome (${peerSid})`)), 3_000);
      const onMsg = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "welcome") {
          clearTimeout(timer);
          ws.off("message", onMsg);
          resolve();
        }
      };
      ws.on("message", onMsg);
      ws.send(
        JSON.stringify({
          type: "hello",
          role: "peer",
          protocolVersion: 1,
          sessionId: peerSid,
          project: "demo",
          cwd: "/workspace",
        }),
      );
    });
    ws.send(
      JSON.stringify({
        type: "event",
        domain: "runtime",
        event: "pi.frame",
        sessionId: peerSid,
        ts: new Date().toISOString(),
        payload: {
          type: "register",
          sessionId: runtimeSid,
          pid: 1234,
          cwd: "/workspace",
          branch: "main",
          model: "claude-sonnet-4",
          container: true,
          containerName: "pi-peer-demo-worker",
          ...extraRegister,
        },
      }),
    );
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      if (server.runtimeHandler.getPiClients().has(runtimeSid)) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for runtime session ${runtimeSid}`);
  }

  it("strips spoofed remote fields from local peer runtime SessionInfo", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [rec.machine],
      },
    });
    const localTok = server.tokenStore.mint({ role: "peer" });
    const localConn = await connectWsPeer(server.port, localTok.token);
    assert.equal(localConn.ok, true);
    if (!localConn.ok) return;

    await registerRuntimePeerSession(server, localConn.ws, "peer-local-spoof", "local-rt-1", {
      remote: true,
      machine: "gpu-box",
    });
    const localSession = server.runtimeHandler.getPiClients().get("local-rt-1")?.session;
    assert.ok(localSession);
    assert.equal(localSession!.remote, undefined);
    assert.equal(localSession!.machine, undefined);
  });

  describe("machines-handler Rex host registry sync isolation under PI_TEST_ISOLATED=1 (#2000)", () => {
    const authSecret = "test-rex-iso-fail-closed"; // pragma: allowlist secret
    const localSessionBinding = buildSettingsRpcSessionBinding("tui-iso-fail-closed");
    const rpcCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-iso-fail-closed",
      remoteCaller: false,
      isLoopback: true,
      token: null,
      remoteMachine: null,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    function createIsolatedRexTrap() {
      const prevIsolated = process.env.PI_TEST_ISOLATED;
      const prevPath = process.env.PATH;
      const trapDir = makeTmpDir("pi-2000-rex-trap-");
      const trapMarker = path.join(trapDir, "rex-was-invoked.txt");
      const trapRexBin = path.join(trapDir, "rex");
      fs.writeFileSync(
        trapRexBin,
        `#!/bin/sh\necho "$@" >> "${trapMarker}"\necho '{"hosts":[],"hash":"h"}'\nexit 0\n`,
        { encoding: "utf8", mode: 0o755 },
      );
      fs.chmodSync(trapRexBin, 0o755);
      process.env.PI_TEST_ISOLATED = "1";
      process.env.PATH = `${trapDir}${path.delimiter}${prevPath ?? ""}`;
      cleanupCallbacks.push(() => {
        if (prevIsolated === undefined) delete process.env.PI_TEST_ISOLATED;
        else process.env.PI_TEST_ISOLATED = prevIsolated;
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      });
      return { trapMarker, trapRexBin };
    }

    function createIsolatedHandler(extraOpts: Partial<Parameters<typeof createMachinesHandler>[0]> = {}) {
      let machines: RemoteMachineRecord[] = [];
      const handler = createMachinesHandler({
        isEnabled: () => true,
        loadMachines: () => machines,
        saveMachines: (next) => {
          machines = next;
          return { ok: true };
        },
        settingsAuthSecret: authSecret,
        getHubBind: () => "10.0.0.1",
        getHubPort: () => 19192,
        ensureHubToken: () => "pihub_iso_tok",
        provisionMachineFn: async (_m, hubWsUrl) => ({
          ok: true,
          remoteSettingsPath: "/home/dev/.pi/pi-config-settings.json",
          hubWsUrl,
        }),
        ...extraOpts,
      });
      return handler;
    }

    async function addAndRemoveMachine(
      handler: ReturnType<typeof createMachinesHandler>,
      alias: string,
      host: string,
    ) {
      const addRes = (await handler.onRpc!(rpcCtx, {
        type: "rpc.request",
        msgId: `add-${alias}`,
        domain: "machines",
        method: "machines.add",
        params: {
          alias,
          host,
          port: 22,
          user: "dev",
          backend: "podman",
          _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
            action: "machines.add",
            binding: localSessionBinding,
            secret: authSecret,
          }),
        },
      })) as any;
      assert.equal(addRes.ok, true);
      const rmRes = (await handler.onRpc!(rpcCtx, {
        type: "rpc.request",
        msgId: `rm-${alias}`,
        domain: "machines",
        method: "machines.remove",
        params: {
          alias,
          _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
            action: "machines.remove",
            binding: localSessionBinding,
            secret: authSecret,
          }),
        },
      })) as any;
      assert.equal(rmRes.ok, true);
    }

    it("skips default rex when rexHostRegistrySync is omitted", async () => {
      const { trapMarker } = createIsolatedRexTrap();
      const handler = createIsolatedHandler();
      await addAndRemoveMachine(handler, "iso-default-box", "10.20.30.71");
      assert.equal(fs.existsSync(trapMarker), false, "must never spawn default rex when PI_TEST_ISOLATED=1");
    });

    it("skips default rex when rexHostRegistrySync is true without an injected runner", async () => {
      const { trapMarker } = createIsolatedRexTrap();
      const handler = createIsolatedHandler({ rexHostRegistrySync: true });
      await addAndRemoveMachine(handler, "iso-optin-nomock-box", "10.20.30.72");
      assert.equal(
        fs.existsSync(trapMarker),
        false,
        "rexHostRegistrySync: true without an injected runner must skip default rex under PI_TEST_ISOLATED=1",
      );
    });
  });
});

describe("machines.update RPC & PiDash machines_update relay (#1977)", () => {
  const pidashHandles: PidashServerHandle[] = [];

  afterEach(async () => {
    while (pidashHandles.length > 0) {
      await pidashHandles.pop()!.stop();
    }
  });

  function setupUpdateHandler(
    initialMachines: RemoteMachineRecord[],
    extraOpts: {
      poolActiveByAlias?: Record<string, number>;
      updateSyncTimeoutMs?: number;
      provisionDelayMs?: number;
      rexHostRegistrySync?: boolean;
      rexDeps?: RexDeps;
      probeMachineFn?: MachinesHandlerOptions["probeMachineFn"];
      syncRexHostFn?: (machine: RemoteMachineRecord, hostId?: string | null) => Promise<void>;
      removeRexHostFn?: (alias: string) => Promise<void>;
    } = {},
  ) {
    const state = { list: initialMachines.map((m) => ({ ...m })) };
    const provisioned: Array<{ alias: string; host: string; port: number; user: string; identityFile?: string; token: string }> = [];
    const broadcasts: Array<{ domain: string; event: string; payload: any }> = [];
    const disconnected: Array<{ alias: string; reason?: string }> = [];
    const revoked: string[] = [];
    const secret = "machines-update-test-secret"; // pragma: allowlist secret — test fixture

    const activeSessions: Array<{
      sessionId: string;
      remote?: boolean;
      machine?: string;
      supervised?: boolean;
      subagentChild?: boolean;
    }> = [
      { sessionId: "tui-edit-session", remote: false, supervised: false },
    ];

    const fakeSessionsHandler = {
      getSessions: () => activeSessions,
      getSession: (sid: string) => activeSessions.find((s) => s.sessionId === sid) ?? null,
    } as any;

    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => state.list,
      saveMachines: (next) => {
        state.list = next;
        return { ok: true };
      },
      sessionsHandler: fakeSessionsHandler,
      rexHostRegistrySync: extraOpts.rexHostRegistrySync ?? false,
      ...(extraOpts.rexDeps ? { rexDeps: extraOpts.rexDeps } : {}),
      ...(extraOpts.probeMachineFn ? { probeMachineFn: extraOpts.probeMachineFn } : {}),
      ...(extraOpts.syncRexHostFn ? { syncRexHostFn: extraOpts.syncRexHostFn } : {}),
      ...(extraOpts.removeRexHostFn ? { removeRexHostFn: extraOpts.removeRexHostFn } : {}),
      ...(extraOpts.poolActiveByAlias
        ? {
            getPoolCapacity: () => ({
              local: { active: 0, max: 5 },
              remote: {
                active: Object.values(extraOpts.poolActiveByAlias!).reduce((a, b) => a + b, 0),
                max: state.list.filter((m) => m.enabled).reduce((s, m) => s + m.maxPeers, 0),
              },
              total: {
                active: Object.values(extraOpts.poolActiveByAlias!).reduce((a, b) => a + b, 0),
                max: 5 + state.list.filter((m) => m.enabled).reduce((s, m) => s + m.maxPeers, 0),
              },
              placementPreference: "local" as const,
              machines: state.list.map((m) => ({
                alias: m.alias,
                active: extraOpts.poolActiveByAlias![m.alias] ?? 0,
                max: m.maxPeers,
                enabled: m.enabled,
              })),
            }),
          }
        : {}),
      ...(extraOpts.updateSyncTimeoutMs !== undefined
        ? { updateSyncTimeoutMs: extraOpts.updateSyncTimeoutMs }
        : {}),
      settingsAuthSecret: secret,
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      ensureHubToken: () => "pihub_test_static_token",
      loadHubToken: () => "pihub_test_static_token",
      provisionMachineFn: async (m, hubWsUrl, token) => {
        if (extraOpts.provisionDelayMs) {
          await new Promise((r) => setTimeout(r, extraOpts.provisionDelayMs));
        }
        provisioned.push({
          alias: m.alias,
          host: m.host,
          port: m.port,
          user: m.user,
          identityFile: m.identityFile,
          token,
        });
        return {
          ok: true,
          remoteSettingsPath: `/home/${m.user}/.pi/pi-config-settings.json`,
          hubWsUrl,
        };
      },
      disconnectPeersByMachine: (alias, reason) => {
        disconnected.push({ alias, reason });
        return 1;
      },
      revokeTokensByMachine: (alias) => {
        revoked.push(alias);
        return 2;
      },
    });

    const tuiCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-edit-session",
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: (ev: any) => {
        broadcasts.push({ domain: ev.domain, event: ev.event, payload: ev.payload });
      },
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const clientCtx = {
      callerRole: "client" as const,
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: (ev: any) => {
        broadcasts.push({ domain: ev.domain, event: ev.event, payload: ev.payload });
      },
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    return { handler, state, secret, activeSessions, provisioned, broadcasts, disconnected, revoked, tuiCtx, clientCtx };
  }

  it("rejects unauthorized /ws/peer, /ws/client, and wrong-alias proofs fail-closed", async () => {
    const rec = makeMachine({ alias: "gpu-box", maxPeers: 4 });
    const { handler, state, secret, tuiCtx, clientCtx } = setupUpdateHandler([rec.machine]);

    await assert.rejects(
      async () =>
        await handler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "upd-no-auth-peer",
          domain: "machines",
          method: "machines.update",
          params: { alias: "gpu-box", maxPeers: 8 },
        }),
      (err: any) => err?.code === "forbidden",
    );

    await assert.rejects(
      async () =>
        await handler.onRpc!(clientCtx, {
          type: "rpc.request",
          msgId: "upd-no-auth-client",
          domain: "machines",
          method: "machines.update",
          params: { alias: "gpu-box", maxPeers: 8 },
        }),
      (err: any) => err?.code === "forbidden",
    );

    const wrongAliasProof = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: "machines.update",
      binding: buildSettingsRpcTargetBinding("machines", "global", "other-box"),
      secret,
    });
    await assert.rejects(
      async () =>
        await handler.onRpc!(clientCtx, {
          type: "rpc.request",
          msgId: "upd-wrong-alias",
          domain: "machines",
          method: "machines.update",
          params: { alias: "gpu-box", maxPeers: 8, _settingsAuth: wrongAliasProof },
        }),
      (err: any) => err?.code === "forbidden",
    );

    assert.equal(state.list[0]?.maxPeers, 4);
  });

  it("updates maxPeers preserving tokenHash, broadcasting machines.changed without Rex re-sync", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "100.64.0.10", port: 22, user: "dev", maxPeers: 4 });
    const originalTokenHash = rec.machine.tokenHash;
    const originalCreatedAt = rec.machine.createdAt;
    const { handler, state, secret, provisioned, broadcasts, tuiCtx } = setupUpdateHandler([rec.machine]);

    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-cap-1",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "gpu-box",
        maxPeers: 12,
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.machine.maxPeers, 12);
    assert.equal(res.sync?.attempted, false);
    assert.equal(res.poolCapacity?.remote?.max, 12);
    assert.equal(state.list[0]?.tokenHash, originalTokenHash);
    assert.equal(state.list[0]?.createdAt, originalCreatedAt);
    assert.equal(provisioned.length, 0);
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0]?.event, "machines.changed");
    assert.equal(broadcasts[0]?.payload?.poolCapacity?.remote?.max, 12);
  });

  it("disconnects active peers when disabling a machine via machines.update", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "100.64.0.10", port: 22, user: "dev", maxPeers: 4 });
    const { handler, secret, disconnected, revoked, tuiCtx } = setupUpdateHandler([rec.machine]);

    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-disable-3",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "gpu-box",
        enabled: false,
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.machine.enabled, false);
    assert.equal(res.poolCapacity?.remote?.max, 0);
    assert.equal(res.revokedTokens, 2);
    assert.equal(res.disconnectedPeers, 1);
    assert.deepEqual(revoked, ["gpu-box"]);
    assert.equal(disconnected[0]?.alias, "gpu-box");
  });

  it("disconnects existing sockets when verifySourceIp is tightened to true", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "100.64.0.10", verifySourceIp: false });
    const { handler, secret, disconnected, revoked, tuiCtx } = setupUpdateHandler([rec.machine]);

    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-source-ip-1",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "gpu-box",
        verifySourceIp: true,
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.machine.verifySourceIp, true);
    assert.equal(res.revokedTokens, 2);
    assert.equal(res.disconnectedPeers, 1);
    assert.deepEqual(revoked, ["gpu-box"]);
    assert.match(String(disconnected[0]?.reason ?? ""), /source-IP policy/i);
  });

  it("rejects duplicate nextAlias collisions in machines.update", async () => {
    const recA = makeMachine({ alias: "box-a", maxPeers: 4 });
    const recB = makeMachine({ alias: "box-b", host: "100.64.0.11", maxPeers: 4 });
    const { handler, secret, tuiCtx } = setupUpdateHandler([recA.machine, recB.machine]);

    await assert.rejects(
      async () =>
        await handler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "upd-dup-alias",
          domain: "machines",
          method: "machines.update",
          params: {
            alias: "box-a",
            nextAlias: "box-b",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.update",
              binding: buildSettingsRpcSessionBinding("tui-edit-session"),
              secret,
            }),
          },
        }),
      (err: any) => err?.code === "conflict" && /already exists/i.test(String(err?.message)),
    );
  });

  it("rejects renaming a machine while an active peer session is running on it", async () => {
    const rec = makeMachine({ alias: "box-a", maxPeers: 4 });
    const { handler, state, secret, activeSessions, tuiCtx } = setupUpdateHandler([rec.machine]);

    activeSessions.push({
      sessionId: "remote-active-1",
      machine: "box-a",
      remote: true,
      supervised: true,
    });

    await assert.rejects(
      async () =>
        await handler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "upd-active-rename",
          domain: "machines",
          method: "machines.update",
          params: {
            alias: "box-a",
            nextAlias: "box-a-renamed",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.update",
              binding: buildSettingsRpcSessionBinding("tui-edit-session"),
              secret,
            }),
          },
        }),
      (err: any) => err?.code === "conflict" && /active peer/i.test(String(err?.message)),
    );
    assert.equal(state.list[0]?.alias, "box-a");
  });

  it("rejects renaming a machine while a reserved spawn slot is active with zero connected sessions", async () => {
    const rec = makeMachine({ alias: "box-b", host: "100.64.0.11", maxPeers: 4 });
    const { handler, state, secret, tuiCtx } = setupUpdateHandler([rec.machine], {
      poolActiveByAlias: { "box-b": 1 },
    });

    await assert.rejects(
      async () =>
        await handler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "upd-slot-rename",
          domain: "machines",
          method: "machines.update",
          params: {
            alias: "box-b",
            nextAlias: "box-b-renamed",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.update",
              binding: buildSettingsRpcSessionBinding("tui-edit-session"),
              secret,
            }),
          },
        }),
      (err: any) => err?.code === "conflict" && /reserved spawn slot/i.test(String(err?.message)),
    );
    assert.equal(state.list[0]?.alias, "box-b");
  });

  it("serializes overlapping rapid renames so stale intermediate Rex host aliases are never left behind", async () => {
    const rec = makeMachine({ alias: "box-a", maxPeers: 4 });
    const liveRexHosts = new Set<string>(["box-a"]);
    let releaseFirstSync!: () => void;
    let firstSyncEntered!: () => void;
    const firstSyncEnteredP = new Promise<void>((resolve) => {
      firstSyncEntered = resolve;
    });
    const firstSyncGate = new Promise<void>((resolve) => {
      releaseFirstSync = resolve;
    });

    const { handler, state, secret, tuiCtx } = setupUpdateHandler([rec.machine], {
      rexHostRegistrySync: true,
      syncRexHostFn: async (m) => {
        if (m.alias === "box-b") {
          firstSyncEntered();
          await firstSyncGate;
        }
        liveRexHosts.add(m.alias);
      },
      removeRexHostFn: async (alias) => {
        liveRexHosts.delete(alias);
      },
    });

    // 1. Start A -> B; pauses inside syncRexHostFn("box-b") AFTER saving "box-b"
    const firstP = handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-rapid-1",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "box-a",
        nextAlias: "box-b",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    await firstSyncEnteredP;

    // 2. While A -> B is mid-sync, start B -> C (loads "box-b", saves "box-c", queues reconciliation behind A -> B)
    const secondP = handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-rapid-2",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "box-b",
        nextAlias: "box-c",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });

    releaseFirstSync();
    const [res1, res2] = (await Promise.all([firstP, secondP])) as any[];
    assert.equal(res1.ok, true);
    assert.equal(res2.ok, true);
    assert.equal(state.list[0]?.alias, "box-c");
    assert.deepEqual(Array.from(liveRexHosts), ["box-c"]);
  });

  function makeInMemoryRexRegistry(initialHosts: Array<Record<string, unknown>>) {
    const stored: Array<Record<string, unknown>> = initialHosts.map((h) => ({ ...h }));
    const putCalls: Array<Record<string, unknown>> = [];
    const removeCalls: Array<{ id?: string }> = [];
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "api" && args[1] === "call") {
        const method = args[2] ?? "";
        if (method === "hosts.list") {
          return { exitCode: 0, stdout: JSON.stringify({ hosts: stored, hash: "hash-1" }), stderr: "" };
        }
        if (method === "hosts.put") {
          const body = JSON.parse(args[3] ?? "{}") as { host: Record<string, unknown> };
          putCalls.push({ ...body.host });
          const id = typeof body.host["id"] === "string" ? body.host["id"] : `host:id-${stored.length + 1}`;
          const rec = { ...body.host, id, updated_at: "2026-12-21T00:00:00Z" };
          const idx = stored.findIndex((h) => h["id"] === id);
          if (idx >= 0) stored[idx] = rec;
          else stored.push(rec);
          return { exitCode: 0, stdout: JSON.stringify({ host: rec, hash: "hash-2" }), stderr: "" };
        }
        if (method === "hosts.remove") {
          const body = JSON.parse(args[3] ?? "{}") as { id?: string };
          removeCalls.push({ ...body });
          const idx = stored.findIndex((h) => h["id"] === body.id);
          const removed = idx >= 0;
          if (idx >= 0) stored.splice(idx, 1);
          return { exitCode: 0, stdout: JSON.stringify({ removed, hash: "hash-3" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    return { stored, putCalls, removeCalls, runRex };
  }

  function setupRexSyncRpcFixture(
    initialHosts: Array<Record<string, unknown>>,
    opts: {
      alias?: string;
      probeMachineFn?: NonNullable<Parameters<typeof setupUpdateHandler>[1]>["probeMachineFn"];
    } = {},
  ) {
    const rec = makeMachine({
      alias: opts.alias ?? "box-idle",
      user: "dev",
      host: "10.20.30.44",
      port: 22,
      maxPeers: 4,
    });
    const registry = makeInMemoryRexRegistry(initialHosts);
    const { handler, secret, tuiCtx } = setupUpdateHandler([rec.machine], {
      rexHostRegistrySync: true,
      rexDeps: { runRex: registry.runRex },
      ...(opts.probeMachineFn ? { probeMachineFn: opts.probeMachineFn } : {}),
    });
    const auth = (action: string) =>
      mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
        action,
        binding: buildSettingsRpcSessionBinding("tui-edit-session"),
        secret,
      });
    const callRpc = (method: string, params: Record<string, unknown>, msgId = `rpc-${method}`) =>
      handler.onRpc!(tuiCtx, {
        type: "rpc.request",
        msgId,
        domain: "machines",
        method,
        params,
      }) as Promise<any>;
    return { ...registry, auth, callRpc };
  }

  it("machines.update retries retained previousAlias on a non-connection update once collision clears (#2006)", async () => {
    const { stored, putCalls, removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture(
      [
        {
          id: "host:uuid-orig",
          label: "box-a",
          endpoints: ["ssh://dev@10.20.30.44"],
          managed_by: REX_HOST_MANAGED_BY,
        },
        {
          id: "host:user-taken",
          label: "box-b",
          endpoints: ["box-b.tail1234.ts.net"],
          added_from: "rex-app",
        },
      ],
      { alias: "box-a" },
    );

    const res1 = await callRpc(
      "machines.update",
      { alias: "box-a", nextAlias: "box-b", _settingsAuth: auth("machines.update") },
      "upd-retain-nonconn-1",
    );
    assert.equal(res1.ok, true);
    assert.equal(putCalls.length, 0);

    stored.splice(stored.findIndex((h) => h["id"] === "host:user-taken"), 1);
    clearRexHostsCache({ runRex });

    const res2 = await callRpc(
      "machines.update",
      { alias: "box-b", maxPeers: 6, _settingsAuth: auth("machines.update") },
      "upd-retain-nonconn-2",
    );
    assert.equal(res2.ok, true);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]?.["id"], "host:uuid-orig");
    assert.equal(putCalls[0]?.["label"], "box-b");
    assert.equal(removeCalls.length, 0);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.["label"], "box-b");
    clearRexHostsCache({ runRex });
  });

  it("machines.remove deletes retained previousAlias after a failed rename sync (#2006)", async () => {
    const { stored, runRex, auth, callRpc } = setupRexSyncRpcFixture(
      [
        {
          id: "host:uuid-old",
          label: "box-old",
          endpoints: ["ssh://dev@10.20.30.44"],
          managed_by: REX_HOST_MANAGED_BY,
        },
        {
          id: "host:user-blocked",
          label: "box-blocked",
          endpoints: ["box-blocked.tail1234.ts.net"],
          added_from: "rex-app",
        },
      ],
      { alias: "box-old" },
    );

    await callRpc(
      "machines.update",
      { alias: "box-old", nextAlias: "box-blocked", _settingsAuth: auth("machines.update") },
      "upd-remove-retain",
    );
    const rmRes = await callRpc(
      "machines.remove",
      { alias: "box-blocked", _settingsAuth: auth("machines.remove") },
      "rm-retained",
    );
    assert.equal(rmRes.ok, true);
    assert.equal(
      stored.some((h) => h["id"] === "host:uuid-old"),
      false,
      "retained previousAlias managed host must be removed when renamed machine is deleted",
    );
    assert.equal(
      stored.some((h) => h["id"] === "host:user-blocked"),
      true,
      "user-managed colliding host must remain untouched",
    );
    clearRexHostsCache({ runRex });
  });

  it("machines.add clears retained previousAlias when a new machine reuses that alias (#2006)", async () => {
    const { stored, runRex, auth, callRpc } = setupRexSyncRpcFixture(
      [
        {
          id: "host:uuid-x",
          label: "box-x",
          endpoints: ["ssh://dev@10.20.30.44"],
          managed_by: REX_HOST_MANAGED_BY,
        },
        {
          id: "host:user-blocked",
          label: "box-blocked",
          endpoints: ["box-blocked.tail1234.ts.net"],
          added_from: "rex-app",
        },
      ],
      { alias: "box-x" },
    );

    await callRpc(
      "machines.update",
      { alias: "box-x", nextAlias: "box-blocked", _settingsAuth: auth("machines.update") },
      "upd-x-blocked",
    );
    await callRpc(
      "machines.add",
      {
        alias: "box-x",
        host: "10.20.30.51",
        user: "dev",
        backend: "podman",
        _settingsAuth: auth("machines.add"),
      },
      "add-x-reuse",
    );
    await callRpc(
      "machines.remove",
      { alias: "box-blocked", _settingsAuth: auth("machines.remove") },
      "rm-blocked-after-reuse",
    );
    assert.equal(
      stored.some((h) => h["label"] === "box-x"),
      true,
      "reused alias added via machines.add must not be removed when box-blocked is deleted",
    );
    clearRexHostsCache({ runRex });
  });

  async function startPidashRelayFixture(opts: { bind?: string; identityFile?: string } = {}) {
    const rec = makeMachine({
      alias: "build-host",
      host: "10.20.30.44",
      maxPeers: 4,
      ...(opts.identityFile ? { identityFile: opts.identityFile } : {}),
    });
    const state = { list: [{ ...rec.machine }] };
    const secret = "machines-update-pidash-relay-secret"; // pragma: allowlist secret — test fixture

    const server = await startServer({
      settingsAuthSecret: secret,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => state.list,
        saveMachines: (next) => {
          state.list = next;
          return { ok: true };
        },
        ensureHubToken: () => "pihub_test_static_token",
        loadHubToken: () => "pihub_test_static_token",
        rexHostRegistrySync: false,
        rexDeps: {
          runRex: async () => ({ exitCode: 1, stdout: "", stderr: "mocked in test" }),
        },
      },
    });
    const clientToken = server.tokenStore.mint({ role: "client" }).token;

    const pidash = await startPidashServer({
      port: 0,
      bind: opts.bind ?? "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${server.port}/ws/client`,
      piWsToken: clientToken,
      enableDiscord: false,
      registerSignalHandlers: false,
      settingsAuthSecret: secret,
    });
    pidashHandles.push(pidash);
    await pidash.waitForHubReady(5_000);

    const indexRes = await fetch(`http://127.0.0.1:${pidash.port}/`);
    const setCookie = indexRes.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0] ?? "";
    assert.match(cookiePair, /^pidash_ui_session=/);
    return { pidash, state, cookiePair };
  }

  async function sendBrowserMachinesAction(
    port: number,
    headers: Record<string, string>,
    msg: Record<string, unknown>,
  ): Promise<any> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser`, { headers });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    try {
      return await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 4_000);
        ws.on("message", (raw) => {
          const parsed = JSON.parse(String(raw));
          if (parsed.type === "machines-action-result" && parsed.requestId === msg.requestId) {
            clearTimeout(timer);
            resolve(parsed);
          }
        });
        ws.send(JSON.stringify(msg));
      });
    } finally {
      ws.close();
    }
  }

  it("rejects unauthenticated PiDash browser WS sockets for machines_update", async () => {
    const { pidash, state } = await startPidashRelayFixture();
    const reply = await sendBrowserMachinesAction(
      pidash.port,
      { Origin: `http://127.0.0.1:${pidash.port}` },
      {
        type: "machines-action",
        requestId: "req-unauth",
        action: "machines_update",
        params: { alias: "build-host", maxPeers: 10 },
      },
    );
    assert.equal(reply.ok, false);
    assert.match(String(reply.error ?? ""), /forbidden|session/i);
    assert.equal(state.list[0]?.maxPeers, 4);
  });

  it("redacts machine.identityFile and sync.remoteSettingsPath for non-loopback PiDash viewers", () => {
    const redacted: any = redactMachinesUpdateDataForRemote({
      ok: true,
      alias: "build-host",
      machine: {
        alias: "build-host",
        host: "10.20.30.44",
        port: 22,
        user: "ops",
        identityFile: "/home/hub/.ssh/secret_key",
        backend: "podman",
        maxPeers: 8,
        enabled: true,
      },
      sync: {
        attempted: true,
        ok: true,
        remoteSettingsPath: "/home/ops/.pi/pi-config-settings.json",
        hubWsUrl: "ws://10.20.30.1:19192",
      },
    });
    assert.equal("identityFile" in redacted.machine, false);
    assert.equal("remoteSettingsPath" in redacted.sync, false);
    assert.equal(redacted.machine.maxPeers, 8);
    assert.equal(redacted.sync.ok, true);
  });

  it("requires verified browser UI session auth for non-loopback sync_rex on LAN-bound PiDash", () => {
    const unauthSyncRex = authorizeBrowserMachinesAction({
      rpcMethod: "sync_rex",
      params: { alias: "build-host", forceRestart: true },
      remoteAddress: "10.20.30.50",
      listenAddress: "0.0.0.0",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: false },
    });
    assert.equal(unauthSyncRex.ok, false);

    const authSyncRex = authorizeBrowserMachinesAction({
      rpcMethod: "sync_rex",
      params: { alias: "build-host", forceRestart: true },
      remoteAddress: "10.20.30.50",
      listenAddress: "0.0.0.0",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: true },
    });
    assert.equal(authSyncRex.ok, true);
  });

  it("blocks remote browsers from executing local host Rex attach", () => {
    const remoteExecAttach = authorizeBrowserMachinesAction({
      rpcMethod: "attach",
      params: { alias: "build-host", execute: true },
      remoteAddress: "10.20.30.50",
      listenAddress: "0.0.0.0",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: true },
    });
    assert.equal(remoteExecAttach.ok, false);
  });
});
