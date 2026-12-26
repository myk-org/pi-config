/**
 * Focused runtime, protocol, and security-contract tests for remote machines (#1895).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import {
  collectPlatformSafeConfigBundle,
  findRemoteMachineForTeardown,
  mintRemoteMachineToken,
  normalizeRemoteMachineEntry,
  normalizeRemoteMachinesList,
  parseRemoteWsUrl,
  resolveHubProbeUrlForRemote,
  validateRemoteMachineAlias,
  verifyMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  REX_HOST_MANAGED_BY,
  buildRexAttachPlan,
  buildRexMachineConnectCommand,
  clearRexHostsCache,
  probeRemoteMachineViaRex,
  provisionRemoteHubConfigViaRex,
  type RexDeps,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  buildRemotePodmanLaunchScript,
  formatPodmanEnvFile,
  spawnRemoteSupervisedPeer,
} from "../../../extensions/coms/coms-peers.ts";
import {
  createHubLeaseWatchdog,
  probeHubHealthUrl,
} from "../../../scripts/coms-peer-supervisor.mjs";
import {
  clearSettingsCache,
  ensurePiWsHubToken,
  getSetting,
  isRemoteHubMode,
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
import { createDaemonClient, spawnDaemon } from "../../../extensions/shared/daemon-manager.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";
import { publishWsHubClient } from "../../../extensions/shared/session-bridge.ts";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.ts";
import { createWsHub } from "../../../scripts/ws-hub/hub.ts";
import { registerWsHub } from "../../../extensions/ws-hub/index.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { formatComsListResponse } from "../../../extensions/pidash/discord-commands.ts";
import { collectMachines, createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import {
  authorizeBrowserMachinesAction,
  redactMachinesUpdateDataForRemote,
  startPidashServer,
  type PidashServerHandle,
} from "../../../scripts/pidash-server.ts";
import { startPidiffServer, type PidiffServerHandle } from "../../../scripts/pidiff-server.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";
import { parseWsHubMessage, type WsHubSessionRecord } from "../../../extensions/shared/ws-hub-protocol.ts";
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

  it("does not mint pi_ws_hub_token into global settings on read-only /api/machines or /api/status requests", async () => {
    const tmp = makeTmpDir("pi-rm-readonly-no-mint-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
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

    const machinesRes = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(machinesRes.statusCode, 200);

    const statusRes = await invokeRouter(router, {
      urlPath: `/api/status?cwd=${encodeURIComponent(repoDir)}`,
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(statusRes.statusCode, 200);

    assert.equal(fs.existsSync(globalPath), false);
    assert.equal(getSetting(repoDir, "pi_ws_hub_token"), "");
  });

  it("createMachinesHandler read-only routes do not invoke ensureHubToken when loadHubToken returns empty", async () => {
    let ensureCalled = 0;
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [],
      loadHubToken: () => "",
      ensureHubToken: () => {
        ensureCalled++;
        return "pihub_should_not_be_minted";
      },
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
    });

    let httpStatus = 0;
    let httpBody = "";
    const req = { method: "GET" } as IncomingMessage;
    const res = {
      writeHead(code: number) { httpStatus = code; },
      end(chunk?: string | Buffer) { if (chunk !== undefined) httpBody += String(chunk); },
    } as unknown as ServerResponse;

    const handled = handler.onHttpRoute!(
      new URL("http://127.0.0.1:19192/api/machines"),
      req,
      res,
      { remoteCaller: false, isLoopback: true },
    );
    assert.equal(handled, true);
    assert.equal(httpStatus, 200);
    assert.equal(JSON.parse(httpBody).hubToken, "");

    const rpcRes: any = await handler.onRpc!(
      {
        callerRole: "client",
        remoteCaller: false,
        isLoopback: true,
        broadcastEvent: () => {},
        callPeerRpc: async () => { throw new Error("unused"); },
        forwardToPeer: async () => { throw new Error("unused"); },
      },
      { type: "rpc.request", msgId: "list-1", domain: "machines", method: "machines.list", params: {} },
    );
    assert.equal(rpcRes.hubToken, "");
    assert.equal(ensureCalled, 0);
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

describe("Rex builders, platform-safe config bundle, remote-hub daemon guard, and loopback bind check", () => {
  it("buildRexAttachPlan builds pure Rex attach commands for podman & native targets without raw ssh", () => {
    const podmanMachine: RemoteMachineRecord = makeMachine({
      backend: "podman",
      host: "100.64.0.9",
      port: 2200,
      user: "alice",
      identityFile: "/tmp/my key/id_ed25519",
    }).machine;

    const podmanAttach = buildRexAttachPlan(podmanMachine, { containerName: "pi-peer-demo-worker", env: {} }).command;
    assert.ok(podmanAttach.startsWith("rex -S ssh://alice@100.64.0.9:2200 run --focus=true"));
    assert.ok(podmanAttach.includes("podman exec -it pi-peer-demo-worker bash"));
    assert.equal(podmanAttach.includes("ssh -F"), false);

    const legacyNativeMachine = {
      ...makeMachine({ host: "100.64.0.10", port: 22, user: "bob" }).machine,
      backend: "native" as unknown as "podman",
    };
    assert.throws(
      () => buildRexAttachPlan(legacyNativeMachine, { containerName: "pi-peer-demo-worker", env: {} }),
      /unsandboxed remote backend "native" is disabled.*podman/i,
    );
  });

  it("collectPlatformSafeConfigBundle includes safe config files (auth.json 0o600) and excludes .env, ~/.ssh and node_modules, also behind links", () => {
    const tmp = makeTmpDir("pi-rm-bundle-");
    const homeDir = path.join(tmp, "home");
    const agentDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(path.join(agentDir, "skills", "good-skill"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "skills", "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "skills", ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });

    fs.writeFileSync(path.join(agentDir, "auth.json"), '{"provider":"ok"}\n');
    fs.writeFileSync(path.join(agentDir, "settings.json"), '{"theme":"dark"}\n');
    fs.writeFileSync(path.join(agentDir, "skills", "good-skill", "SKILL.md"), "# Good Skill\n");
    fs.writeFileSync(path.join(agentDir, "skills", "good-skill", ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(agentDir, "skills", "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(agentDir, "skills", ".ssh", "id_rsa"), "PRIVATE KEY\n");
    fs.writeFileSync(path.join(homeDir, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
    fs.mkdirSync(path.join(homeDir, "elsewhere", "my-skill"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".config", "gh"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "extensions"));
    fs.writeFileSync(path.join(homeDir, "elsewhere", "my-skill", "SKILL.md"), "# Mine\n");
    fs.writeFileSync(path.join(homeDir, "elsewhere", "AGENTS.md"), "# Mine\n");
    fs.writeFileSync(path.join(homeDir, ".config", "gh", "hosts.yml"), "token\n");
    fs.writeFileSync(path.join(agentDir, "extensions", "ext.ts"), "export default () => {};\n");
    fs.symlinkSync(path.join(homeDir, "elsewhere", "my-skill"), path.join(agentDir, "skills", "my-skill"));
    fs.symlinkSync(path.join(homeDir, "elsewhere", "AGENTS.md"), path.join(agentDir, "AGENTS.md"));
    for (const [name, target] of [["key.md", ".ssh/id_ed25519"], ["login.json", ".pi/agent/auth.json"], ["cfg", ".config"], ["home", "."], ["loop", ".pi/agent/skills"]]) {
      fs.symlinkSync(path.join(homeDir, target!), path.join(agentDir, "skills", name!));
    }

    const manifest = collectPlatformSafeConfigBundle(agentDir, { homeDir });
    const rels = manifest.files.map((f) => f.relPath);
    const authEntry = manifest.files.find((f) => f.relPath === "auth.json");

    assert.ok(authEntry);
    assert.equal(authEntry.mode, 0o600);
    assert.ok(rels.includes("settings.json"));
    assert.ok(rels.includes("skills/good-skill/SKILL.md"));
    assert.ok(!rels.some((r) => r.includes(".env")));
    assert.ok(!rels.some((r) => r.includes(".ssh")));
    assert.ok(!rels.some((r) => r.includes("node_modules")));
    for (const own of ["skills/my-skill/SKILL.md", "AGENTS.md", "extensions/ext.ts"]) assert.ok(rels.includes(own), own);
    assert.deepEqual(rels.filter((r) => /key|login|cfg|home|loop/.test(r)), []);
    assert.ok(manifest.excluded.some((e) => e.includes(".env")));
    assert.ok(manifest.excluded.some((e) => e.includes("node_modules")));
  });

  it("bundles the global settings file that Pi reads, not an old copy in the agent dir (#2140)", () => {
    const homeDir = makeTmpDir("pi-rm-bundle-settings-");
    const agentDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const [global, oldCopy] = [path.join(homeDir, ".pi"), agentDir].map((dir) => path.join(dir, "pi-config-settings.json"));
    const bundled = () => collectPlatformSafeConfigBundle(agentDir, { homeDir }).files.map((f) => f.sourcePath);
    fs.writeFileSync(oldCopy!, "{}");
    assert.deepEqual(bundled(), [oldCopy]);
    fs.writeFileSync(global!, "{}");
    assert.deepEqual(bundled(), [global]);
  });

  it("isRemoteHubMode prevents spawning local daemons in daemon-manager", async () => {
    const tmp = makeTmpDir("pi-rm-hubmode-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    assert.equal(isRemoteHubMode(tmp), false);
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_url", "ws://10.0.0.5:19192/ws/peer").ok, true);
    clearSettingsCache();
    assert.equal(isRemoteHubMode(tmp), true);

    const logs: string[] = [];
    let jitiCalled = false;
    spawnDaemon({
      serverScript: "pidash-server.ts",
      logFile: path.join(tmp, "pidash.log"),
      env: {},
      log: (m) => logs.push(m),
      remoteHubMode: isRemoteHubMode(tmp),
      resolveJiti: () => {
        jitiCalled = true;
        return "/nonexistent/jiti";
      },
    });
    assert.equal(jitiCalled, false);
    assert.ok(logs.some((l) => l.includes("remote_hub_mode")));

    let spawnCalled = false;
    let stopCalled = 0;
    const fakePi = {
      on() {},
      registerCommand() {},
      events: { on() {}, emit() {} },
    } as any;
    const client = createDaemonClient(fakePi, {
      name: "pidash",
      settingKey: "pidash_enable",
      statusKey: "9-pidash",
      port: 19190,
      isRemoteHubMode: () => isRemoteHubMode(tmp),
      spawn: () => {
        spawnCalled = true;
        return 19190;
      },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {
        stopCalled++;
      },
      onOpen: () => {},
      onMessage: () => {},
      log: createLogger("test-daemon"),
    });
    await client.connect({ cwd: tmp });
    const startRes = await client.executeAction("start", { cwd: tmp });
    const statusRes = await client.executeAction("status", { cwd: tmp });
    const stopRes = await client.executeAction("stop", { cwd: tmp });
    const restartRes = await client.executeAction("restart", { cwd: tmp });
    assert.equal(spawnCalled, false);
    assert.equal(startRes.ok, false);
    assert.equal(startRes.disabled, true);
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.disabled, true);
    assert.equal(stopRes.ok, true);
    assert.equal(restartRes.ok, false);
    assert.equal(stopCalled, 2);
  });

  it("resolveHubProbeUrlForRemote rejects loopback pi_ws_bind and accepts non-loopback bind", () => {
    const v4Loopback = resolveHubProbeUrlForRemote({ bind: "127.0.0.1", port: 19192 });
    assert.equal(v4Loopback.ok, false);
    if (!v4Loopback.ok) assert.match(v4Loopback.error, /loopback/i);

    const v6Loopback = resolveHubProbeUrlForRemote({ bind: "::1", port: 19192 });
    assert.equal(v6Loopback.ok, false);
    if (!v6Loopback.ok) assert.match(v6Loopback.error, /loopback/i);

    const lan = resolveHubProbeUrlForRemote({ bind: "100.64.0.2", port: 19192 });
    assert.equal(lan.ok, true);
    if (lan.ok) {
      assert.equal(lan.probeUrl, "http://100.64.0.2:19192/api/health");
      assert.equal(lan.wsPeerUrl, "ws://100.64.0.2:19192/ws/peer");
    }
  });
});

function httpReq(
  port: number,
  method: string,
  urlPath: string,
  opts: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          let parsed: any = raw;
          try { parsed = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("remote-machines security & lifecycle regressions (#1895)", () => {
  it("rejects hashed machine tokens and minted remote-peer tokens on HTTP routes and redacts identityFile for non-loopback clients", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", identityFile: "/home/me/.ssh/secret_key" });
    const machines = [rec.machine];
    const server = await startServer({
      bind: "0.0.0.0",
      isLocalClient: () => false,
      machinesOptions: {
        loadMachines: () => machines,
        saveMachines: () => ({ ok: true }),
      },
    });
    const mintedRemotePeer = server.tokenStore.mint({ role: "peer", machine: "gpu-box", remote: true });
    const clientToken = server.tokenStore.mint({ role: "client" });

    for (const token of [rec.plaintextToken, mintedRemotePeer.token]) {
      const headers = { Authorization: `Bearer ${token}` };
      const rMachines = await httpReq(server.port, "GET", "/api/machines", { headers });
      const rSessions = await httpReq(server.port, "GET", "/api/sessions", { headers });
      const rStatus = await httpReq(server.port, "GET", "/api/status", { headers });
      const rShutdown = await httpReq(server.port, "POST", "/api/coms/shutdown", {
        headers,
        body: { instanceId: "x", shutdownToken: "y" },
      });
      assert.ok(rMachines.status === 401 || rMachines.status === 403);
      assert.ok(rSessions.status === 401 || rSessions.status === 403);
      assert.ok(rStatus.status === 401 || rStatus.status === 403);
      assert.ok(rShutdown.status === 401 || rShutdown.status === 403);
    }

    // Non-loopback client token can read /api/machines, but identityFile is redacted.
    const clientMachines = await httpReq(server.port, "GET", "/api/machines", {
      headers: { Authorization: `Bearer ${clientToken.token}` },
    });
    assert.equal(clientMachines.status, 200);
    assert.equal("identityFile" in clientMachines.body.machines[0], false);
  });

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

  it("createHubLeaseWatchdog does not fire onLeaseExpired after stop()", async () => {
    let clock = 1_000;
    let expiredCalls = 0;
    const wd = createHubLeaseWatchdog({
      leaseMs: 100,
      probeHub: async () => false,
      onLeaseExpired: () => { expiredCalls++; },
      now: () => clock,
    });

    wd.stop();
    await wd.tick();
    clock = 5_000;
    await wd.tick();
    assert.equal(expiredCalls, 0);
  });

  it("probeHubHealthUrl returns true on valid 200 pi-ws-server health and false on non-200 or network error", async () => {
    const server = await startServer();
    assert.equal(await probeHubHealthUrl(`ws://127.0.0.1:${server.port}/ws/peer`, 2_000), true);

    const badServer = http.createServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "degraded" }));
    });
    await new Promise<void>((r) => badServer.listen(0, "127.0.0.1", () => r()));
    const badPort = (badServer.address() as any).port;
    try {
      assert.equal(await probeHubHealthUrl(`http://127.0.0.1:${badPort}`, 2_000), false);
    } finally {
      await new Promise<void>((r) => badServer.close(() => r()));
    }

    assert.equal(await probeHubHealthUrl("not-a-url", 500), false);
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

  it("probeRemoteMachineViaRex reports actionable error when Podman image is missing", async () => {
    const { machine } = makeMachine({ backend: "podman" });
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "version") return { exitCode: 0, stdout: "rex 1.0.1\n", stderr: "" };
      if (args.includes("whoami")) return { exitCode: 0, stdout: JSON.stringify({ rex_version: "1.0.1", api_revision: 31 }), stderr: "" };
      if (args.includes("session.list")) return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      if (args.includes("session.new_block")) return { exitCode: 0, stdout: JSON.stringify({ block_id: "blk-p", revision: 0 }), stderr: "" };
      if (args.includes("wait")) return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              content: [
                "REX_OK=1",
                "PODMAN_VER=podman version 5.2.0",
                "PODMAN_IMAGE_OK=0",
                "HUB_RC=0",
                'HUB_BODY={"service":"pi-ws-server","ok":true}',
              ].join("\n"),
            }),
            stderr: "",
          };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const res = await probeRemoteMachineViaRex(machine, "http://10.0.0.1:19192/api/health", {
      podmanImage: "localhost/pi-peer:custom",
      runRex,
    });
    assert.equal(res.ok, false);
    assert.equal(res.backendOk, false);
    assert.ok(res.errors.some((e) => e.includes("localhost/pi-peer:custom")));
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
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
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
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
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
        collectBundle: () => ({ files: [], excluded: [], totalBytes: 0 }),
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

  it("buildRemotePodmanLaunchScript applies keep-id userns mapping for non-root SSH users and chown 1000:1000 for root SSH users", () => {
    const tmp = makeTmpDir("pi-rm-podman-uid-");
    const agentDir = path.join(tmp, "agent");
    const workspaceDir = path.join(tmp, "workspace");
    const envFile = path.join(tmp, "peer.env");
    fs.mkdirSync(agentDir, { mode: 0o700 });
    fs.writeFileSync(path.join(agentDir, "auth.json"), '{"apiKey":"secret"}\n', { mode: 0o600 }); // pragma: allowlist secret
    fs.mkdirSync(workspaceDir, { mode: 0o755 });

    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-worker-12345678",
      podmanImage: "localhost/pi-peer:latest",
      cpus: 4,
      memory: "4g",
      pidsLimit: 512,
      envFile,
      workspaceDir,
      agentDir,
      piArgs: ["--mode", "rpc", "--coms", "--cname", "worker", "--project", "demo"],
      probeUrl: "http://10.0.0.1:19192/api/health",
      hubLeaseMs: 60_000,
    });

    const runWithSimulatedUid = (simulatedUid: string) => {
      const binDir = path.join(tmp, `bin-${simulatedUid}`);
      const logFile = path.join(tmp, `calls-${simulatedUid}.log`);
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(envFile, "PI_WS_TOKEN=tok\n", { mode: 0o600 });
      fs.writeFileSync(
        path.join(binDir, "id"),
        `#!/bin/sh\necho ${simulatedUid}\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(binDir, "chown"),
        `#!/bin/sh\nprintf 'CHOWN:%s\\n' "$*" >> ${JSON.stringify(logFile)}\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(binDir, "podman"),
        [
          "#!/bin/sh",
          'case "$1" in',
          "  image|rm) exit 0 ;;",
          "  inspect) exit 1 ;;",
          "  run)",
          `    printf 'PODMAN:%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
          "    echo fake-cid-123",
          "    exit 0 ;;",
          "esac",
          "exit 0",
        ].join("\n") + "\n",
        { mode: 0o755 },
      );

      execFileSync("/bin/sh", [], {
        input: `${script}\n`,
        encoding: "utf8",
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}` },
      });
      return fs.readFileSync(logFile, "utf8").trim().split("\n");
    };

    // Non-root SSH user (rootless Podman): maps host user to container UID/GID 1000 via keep-id, no chown
    const nonRootCalls = runWithSimulatedUid("1001");
    assert.equal(nonRootCalls.some((l) => l.startsWith("CHOWN:")), false);
    const nonRootPodman = nonRootCalls.find((l) => l.startsWith("PODMAN:")) ?? "";
    assert.ok(nonRootPodman.includes("--init"));
    assert.ok(nonRootPodman.includes("--userns=keep-id:uid=1000,gid=1000"));
    assert.ok(nonRootPodman.includes(`${agentDir}:/home/peer/.pi/agent:rw`));

    // Root SSH user (rootful Podman): omits keep-id and chowns agent-dir + workspace to 1000:1000 before podman run
    const rootCalls = runWithSimulatedUid("0");
    const chownIdx = rootCalls.findIndex((l) => l.startsWith("CHOWN:"));
    const podmanIdx = rootCalls.findIndex((l) => l.startsWith("PODMAN:"));
    assert.ok(chownIdx >= 0 && podmanIdx > chownIdx);
    assert.equal(rootCalls[chownIdx], `CHOWN:-hR 1000:1000 -- ${agentDir} ${workspaceDir}`);
    assert.ok(!rootCalls[podmanIdx].includes("--userns=keep-id"));
  });
});

describe("static pi_ws_hub_token & automatic SSH remote provisioning (#1895)", () => {
  function httpRequest(
    port: number,
    method: string,
    urlPath: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: urlPath,
          method,
          headers: {
            ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body, "utf8")) } : {}),
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => { text += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
        },
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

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

  it("rejects pi_ws_hub_token on HTTP routes (/api/machines, /api/sessions, /api/coms/shutdown, /api/reload) and /ws/client", async () => {
    const hubToken = "pihub_strict_peer_only_secret_token";
    const server = await startServer({
      isLocalClient: () => false,
      hubToken,
      machinesOptions: { loadMachines: () => [] },
    });

    const authHeaders = { Authorization: `Bearer ${hubToken}` };
    const machinesRes = await httpRequest(server.port, "GET", "/api/machines", authHeaders);
    assert.ok(machinesRes.status === 401 || machinesRes.status === 403);

    const sessionsRes = await httpRequest(server.port, "GET", "/api/sessions", authHeaders);
    assert.ok(sessionsRes.status === 401 || sessionsRes.status === 403);

    const shutdownRes = await httpRequest(
      server.port,
      "POST",
      "/api/coms/shutdown",
      { ...authHeaders, "Content-Type": "application/json" },
      JSON.stringify({ target: "worker" }),
    );
    assert.ok(shutdownRes.status === 401 || shutdownRes.status === 403);

    const reloadRes = await httpRequest(
      server.port,
      "POST",
      "/api/reload",
      { ...authHeaders, "Content-Type": "application/json" },
      JSON.stringify({}),
    );
    assert.ok(reloadRes.status === 401 || reloadRes.status === 403);

    const wsClientRes = await connectWsPath(server.port, "/ws/client", hubToken);
    assert.equal(wsClientRes.ok, false);
    if (!wsClientRes.ok) {
      assert.ok(wsClientRes.status === 401 || wsClientRes.status === 403);
    }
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

  it("parseWsHubMessage enforces the 64-entry cap on welcome capability arrays", () => {
    const atCap = parseWsHubMessage(
      JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "hub-1",
        role: "peer",
        sessionId: "sess-cap",
        capabilities: ["session", ...Array.from({ length: 63 }, (_, i) => `future-${i}`)],
      }),
    );
    assert.ok(atCap);
    assert.equal(atCap.type, "welcome");
    assert.deepEqual(atCap.capabilities, ["session"]);

    const overCap = parseWsHubMessage(
      JSON.stringify({
        type: "welcome",
        protocolVersion: 1,
        serverId: "hub-1",
        role: "peer",
        sessionId: "sess-cap",
        capabilities: ["session", ...Array.from({ length: 64 }, (_, i) => `future-${i}`)],
      }),
    );
    assert.equal(overCap, null);
  });

  it("omits machines from welcome.capabilities for legacy peers and clients while keeping /api/health domains and machines RPC routable", async () => {
    const server = await startServer({ machinesOptions: { loadMachines: () => [] } });

    const waitMessage = (ws: WebSocket, pred: (msg: any) => boolean) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for WS frame")), 3_000);
        const onMsg = (raw: unknown) => {
          const msg = JSON.parse(String(raw));
          if (pred(msg)) {
            clearTimeout(timer);
            ws.off("message", onMsg);
            resolve(msg);
          }
        };
        ws.on("message", onMsg);
      });

    // Legacy 6-domain peer (hello omits "machines") does not receive "machines" in welcome
    const legacyWs = new WebSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(legacyWs);
    await new Promise<void>((resolve, reject) => {
      legacyWs.once("open", () => resolve());
      legacyWs.once("error", reject);
    });
    const legacyWelcomeP = waitMessage(legacyWs, (m) => m.type === "welcome");
    legacyWs.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        sessionId: "legacy-peer-1",
        project: "demo",
        cwd: "/tmp/demo",
        capabilities: ["session", "runtime", "task", "diff", "coms", "confirm"],
      }),
    );
    const legacyWelcome = await legacyWelcomeP;
    assert.equal(legacyWelcome.capabilities.includes("machines"), false);
    assert.equal(legacyWelcome.capabilities.includes("coms"), true);

    // Peer whose hello explicitly includes "machines" still receives "machines" in welcome
    const capableWs = new WebSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(capableWs);
    await new Promise<void>((resolve, reject) => {
      capableWs.once("open", () => resolve());
      capableWs.once("error", reject);
    });
    const capableWelcomeP = waitMessage(capableWs, (m) => m.type === "welcome");
    capableWs.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        sessionId: "machines-peer-1",
        project: "demo",
        cwd: "/tmp/demo",
        capabilities: ["session", "machines"],
      }),
    );
    const capableWelcome = await capableWelcomeP;
    assert.equal(capableWelcome.capabilities.includes("machines"), true);

    // /ws/client omits "machines" in welcome, yet machines.list RPC remains routable
    const clientWs = new WebSocket(`ws://127.0.0.1:${server.port}/ws/client`);
    sockets.push(clientWs);
    const clientWelcomeP = waitMessage(clientWs, (m) => m.type === "welcome");
    const clientWelcome = await clientWelcomeP;
    assert.equal(clientWelcome.capabilities.includes("machines"), false);

    const rpcResP = waitMessage(clientWs, (m) => m.type === "rpc.response" && m.msgId === "m-list-1");
    clientWs.send(JSON.stringify({ type: "rpc.request", msgId: "m-list-1", domain: "machines", method: "list" }));
    const rpcRes = await rpcResP;
    assert.equal(rpcRes.ok, true);
    assert.ok(Array.isArray(rpcRes.result?.machines));

    // /api/health still exposes "machines"
    const health = await httpRequest(server.port, "GET", "/api/health");
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).domains.includes("machines"), true);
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

  it("machines.rotate_token provisions the newly rotated per-machine token rather than pi_ws_hub_token", async () => {
    const initial = makeMachine({ alias: "gpu-rot", host: "10.0.0.42", user: "worker" });
    let machines: RemoteMachineRecord[] = [initial.machine];
    const provisionedTokens: string[] = [];
    const sharedHubToken = "pihub_shared_static_secret_2222";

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
      loadHubToken: () => sharedHubToken,
      ensureHubToken: () => sharedHubToken,
      provisionMachineFn: async (_machine, hubWsUrl, token) => {
        provisionedTokens.push(token);
        return { ok: true, remoteSettingsPath: "/home/worker/.pi/pi-config-settings.json", hubWsUrl };
      },
    });

    const rotRes: any = await handler.onRpc!(localRpcCtx, {
      type: "rpc.request",
      msgId: "rot-provision-1",
      domain: "machines",
      method: "machines.rotate_token",
      params: {
        alias: "gpu-rot",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.rotate_token",
          binding: localSessionBinding,
        }),
      },
    });

    assert.equal(rotRes.ok, true);
    assert.equal(provisionedTokens.length, 1);
    assert.equal(provisionedTokens[0], rotRes.plaintextToken);
    assert.notEqual(provisionedTokens[0], sharedHubToken);
    assert.notEqual(provisionedTokens[0], initial.plaintextToken);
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

  it("registerWsHub never probes or spawns a local daemon when remote-hub target fails resolution", async () => {
    const tmp = makeTmpDir("pi-ws-remote-guard-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_url", "ws://10.0.0.5:19192/ws/peer").ok, true);
    clearSettingsCache();

    const prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    const prevOneshot = process.env.PI_ONESHOT;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_ONESHOT;
    process.env.PI_WS_DISABLE = "1";
    cleanupCallbacks.push(() => {
      if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
      if (prevOneshot === undefined) delete process.env.PI_ONESHOT;
      else process.env.PI_ONESHOT = prevOneshot;
    });

    let probeCalls = 0;
    let spawnCalls = 0;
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
      probeHealthFn: async () => {
        probeCalls++;
        return null;
      },
      spawnDaemonFn: () => {
        spawnCalls++;
      },
      stopProcessFn: () => false,
    });
    cleanupCallbacks.push(() => {
      for (const fn of eventHandlers.get("session_shutdown") ?? []) fn();
    });

    const fakeCtx = {
      cwd: tmp,
      hasUI: true,
      ui: { notify() {} },
      sessionManager: { getSessionId: () => "remote-guard-sess" },
    };

    for (const fn of eventHandlers.get("session_start") ?? []) {
      await fn({ reason: "startup" }, fakeCtx);
    }
    const piWsExec = daemonExecutors.get("pi-ws");
    assert.ok(piWsExec);
    const startRes = await piWsExec("start", fakeCtx, { notifyProgress: false });
    assert.equal(startRes.ok, false);
    assert.equal(probeCalls, 0);
    assert.equal(spawnCalls, 0);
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

  it("pi-ws status is read-only when pi_ws_hub_token is unset and does not write global settings", async () => {
    const tmp = makeTmpDir("pi-ws-status-unset-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const piWsExec = registerPiWsExecutor(async () => null);
    const fakeCtx = { cwd: tmp, hasUI: false };

    const res = await piWsExec("status", fakeCtx, { notifyProgress: false });
    assert.equal(res.ok, true);
    assert.equal(res.running, false);
    assert.ok(res.text.includes("unset"));
    assert.equal(fs.existsSync(globalPath), false);
    assert.equal(getSetting(tmp, "pi_ws_hub_token"), "");
  });

  it("startPidiffServer attaches remoteAttachCommand for configured remote peers with loopback-only identityFile", async () => {
    const tmp = makeTmpDir("pi-pidiff-remote-attach-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const rec = makeMachine({
      alias: "gpu-diff",
      host: "100.64.0.15",
      port: 2222,
      user: "worker",
      backend: "podman",
      identityFile: "/home/user/.ssh/id_diff_key",
    });
    assert.equal(updateSetting(tmp, "global", "remote_machines", [rec.machine]).ok, true);
    clearSettingsCache();

    const server = await startServer({
      isLocalClient: (req) => req.url?.startsWith("/ws/client") === true,
      machinesOptions: { loadMachines: () => [rec.machine] },
    });
    const clientToken = server.tokenStore.mint({ role: "client" });

    const peerClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: rec.plaintextToken,
      hello: {
        sessionId: "remote-diff-peer-1",
        project: "demo",
        cwd: "/workspace/demo",
        capabilities: ["session", "diff"],
      },
    });
    wsClients.push(peerClient);
    peerClient.handleRpc("diff", "diff.worktrees", async () => ({
      cwd: "/workspace/demo",
      branch: "main",
      repo: "demo",
      worktrees: [{ path: "/workspace/demo", branch: "main", head: "abc123", isMain: true }],
      sandbox: "podman",
      containerName: "pi-peer-demo-worker",
      peerName: "worker",
    }));

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for peer welcome")), 3_000);
      peerClient.onWelcome(() => {
        clearTimeout(timer);
        resolve();
      });
      peerClient.connect();
    });

    let simulateLocalBrowser = true;
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${server.port}/ws/client`,
      wsHubToken: clientToken.token,
      registerPidFile: false,
      registerSignalHandlers: false,
      isLocalClient: () => simulateLocalBrowser,
    });
    pidiffServers.push(pidiff);

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && pidiff.getSessions().length === 0) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(pidiff.getSessions().length, 1);

    const localSessions = await httpReq(pidiff.port, "GET", "/api/sessions");
    assert.equal(localSessions.status, 200);
    const localCmd = String(localSessions.body[0]?.remoteAttachCommand ?? "");
    assert.match(localCmd, /^rex /);
    assert.ok(localCmd.includes("worker@100.64.0.15"));
    assert.ok(localCmd.includes("podman exec -it pi-peer-demo-worker bash"));
    assert.equal(localCmd.includes("ssh -F"), false);

    simulateLocalBrowser = false;
    const remoteSessions = await httpReq(pidiff.port, "GET", "/api/sessions");
    assert.equal(remoteSessions.status, 200);
    const remoteCmd = String(remoteSessions.body[0]?.remoteAttachCommand ?? "");
    assert.match(remoteCmd, /^rex -S ssh:\/\/worker@100\.64\.0\.15/);
    assert.ok(remoteCmd.includes("podman exec -it pi-peer-demo-worker bash"));
    assert.equal(remoteCmd.includes(" -i "), false);
    assert.equal(remoteCmd.includes("id_diff_key"), false);
  });

  it("formatComsListResponse renders a copyable attachCommand for live remote peers", () => {
    const attachCmd = "ssh -F /dev/null -p 2222 worker@100.64.0.9 -t \"podman exec -it 'pi-peer-demo-worker' bash\"";
    const output = formatComsListResponse(
      {
        ownProject: "demo",
        peers: [
          {
            name: "remote-worker",
            project: "demo",
            busy: false,
            remote: true,
            machine: "gpu-box",
            container: "pi-peer-demo-worker",
            attachCommand: attachCmd,
          },
        ],
        stoppedPeers: [],
      },
      "main-session",
    );

    assert.ok(output.includes("remote-worker"));
    assert.ok(output.includes("[remote · gpu-box]"));
    assert.ok(output.includes(`\`${attachCmd}\``));
  });
});

describe("remote_machines_enabled master toggle", () => {
  const localRpcCtx = {
    callerRole: "client" as const,
    remoteCaller: false,
    isLoopback: true,
    broadcastEvent: () => {},
    callPeerRpc: async () => { throw new Error("unused"); },
    forwardToPeer: async () => { throw new Error("unused"); },
  };

  function setupIsolatedSettings(prefix: string): { repoDir: string; globalPath: string } {
    const tmp = makeTmpDir(prefix);
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    return { repoDir, globalPath };
  }

  function makePidashRouter(defaultCwd: string) {
    return createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd,
    });
  }

  it("defaults remote_machines_enabled to false", () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-default-");

    assert.equal(getSetting(repoDir, "remote_machines_enabled"), false);
    assert.equal(isRemoteMachinesEnabled(repoDir), false);
  });

  it("rejects remote_machines_enabled updates in project scope", () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-project-reject-");

    assert.equal(updateSetting(repoDir, "project", "remote_machines_enabled", true).ok, false);
  });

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

  it("enables isRemoteMachinesEnabled when PI_REMOTE_MACHINES_ENABLED=1", () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-env-");

    process.env.PI_REMOTE_MACHINES_ENABLED = "1";
    clearSettingsCache();

    assert.equal(isRemoteMachinesEnabled(repoDir), true);
  });

  it("rejects machines.add RPC with disabled error when remote machines are disabled", async () => {
    const handler = createMachinesHandler({
      isEnabled: () => false,
      rexHostRegistrySync: false,
      loadMachines: () => [],
      saveMachines: () => ({ ok: true }),
    });

    await assert.rejects(
      async () =>
        handler.onRpc!(localRpcCtx, {
          type: "rpc.request",
          msgId: "add-disabled-1",
          domain: "machines",
          method: "machines.add",
          params: { alias: "gpu-off", host: "10.0.0.42", user: "worker", backend: "podman" },
        }),
      (err: any) => err?.code === "disabled" && String(err?.message).includes("remote_machines_enabled"),
    );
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

  it("omits hubToken with enabled false on PiDash /api/machines when remote_machines_enabled is false", async () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-pidash-off-");
    assert.equal(updateSetting(repoDir, "global", "pi_ws_hub_token", "pihub_hidden_when_disabled_001").ok, true);
    clearSettingsCache();

    const router = makePidashRouter(repoDir);
    const res = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.enabled, false);
    assert.equal("hubToken" in body, false);
  });

  it("reports enabled true on PiDash /api/machines when remote_machines_enabled is true", async () => {
    const { repoDir } = setupIsolatedSettings("pi-rm-toggle-pidash-on-");
    assert.equal(updateSetting(repoDir, "global", "remote_machines_enabled", true).ok, true);
    clearSettingsCache();

    const router = makePidashRouter(repoDir);
    const res = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().enabled, true);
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

  it("allowRemoteHubConnect lets hub-backed clients connect in remote-hub mode without spawning local daemons while non-hub daemons skip", async () => {
    const tmp = makeTmpDir("pi-rm-allow-hub-connect-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_url", "ws://10.0.0.5:19192/ws/peer").ok, true);
    clearSettingsCache();

    let pidiffOpened = false;
    let pidiffSpawned = false;
    const fakePi = { on() {}, registerCommand() {}, events: { on() {}, emit() {} } } as any;
    const pidiffClient = createDaemonClient(fakePi, {
      name: "pidiff",
      settingKey: "pidiff_enable",
      statusKey: "8-diff",
      port: 19191,
      isRemoteHubMode: () => isRemoteHubMode(tmp),
      findRunningPort: async () => 19191,
      spawn: () => { pidiffSpawned = true; return 19191; },
      createWebSocket: () => {
        pidiffOpened = true;
        return { readyState: 1, on() {}, send() {}, close() {} };
      },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {},
      onOpen: () => {},
      onMessage: () => {},
      log: createLogger("test-pidiff-remote"),
    });
    await pidiffClient.connect({ cwd: tmp, mode: "tui" });
    assert.equal(pidiffOpened, false, "non-hub daemon (pidiff) must skip connect in remote-hub mode");
    assert.equal(pidiffSpawned, false);

    let pidashOpened = false;
    let pidashSpawned = false;
    const pidashClient = createDaemonClient(fakePi, {
      name: "pidash",
      settingKey: "pidash_enable",
      statusKey: "9-pidash",
      port: 19192,
      isRemoteHubMode: () => isRemoteHubMode(tmp),
      allowRemoteHubConnect: true,
      findRunningPort: async () => 19192,
      spawn: () => { pidashSpawned = true; return 19190; },
      createWebSocket: () => {
        const listeners = new Map<string, Array<(...a: any[]) => void>>();
        const ws = {
          readyState: 1,
          on(ev: string, fn: (...a: any[]) => void) {
            const list = listeners.get(ev) ?? [];
            list.push(fn);
            listeners.set(ev, list);
            if (ev === "open") queueMicrotask(() => fn());
          },
          send() {},
          close() {},
        };
        return ws;
      },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {},
      onOpen: () => { pidashOpened = true; },
      onMessage: () => {},
      log: createLogger("test-pidash-remote"),
    });
    await pidashClient.connect({ cwd: tmp, mode: "rpc" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pidashOpened, true, "allowRemoteHubConnect client must connect in remote-hub mode");
    assert.equal(pidashSpawned, false, "remote-hub mode must never auto-spawn local daemon");

    // Even when findRunningPort returns null, ensureDaemonRunning must still never spawn in remote-hub mode.
    let spawnWhenUnreachable = false;
    const unreachableClient = createDaemonClient(fakePi, {
      name: "pidash",
      settingKey: "pidash_enable",
      statusKey: "9-pidash",
      port: 19192,
      isRemoteHubMode: () => isRemoteHubMode(tmp),
      allowRemoteHubConnect: true,
      findRunningPort: async () => null,
      spawn: () => { spawnWhenUnreachable = true; return 19190; },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {},
      onOpen: () => {},
      onMessage: () => {},
      log: createLogger("test-pidash-unreachable"),
    });
    await unreachableClient.connect({ cwd: tmp, mode: "tui" });
    assert.equal(spawnWhenUnreachable, false);
  });

  it("registerPidash registers remote peer session over shared WsHubClient with hub-stamped remote machine metadata", async () => {
    const tmp = makeTmpDir("pi-rm-pidash-shared-hub-");
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [rec.machine],
      },
    });
    const remoteTok = server.tokenStore.mint({
      role: "peer",
      label: "remote-rex:build-host:fix-1949-afk@demo",
      remote: true,
      machine: "build-host",
    });

    const prevRemoteUrl = process.env.PI_WS_REMOTE_URL;
    const prevRemoteTok = process.env.PI_WS_REMOTE_TOKEN;
    const prevWsUrl = process.env.PI_WS_URL;
    const prevWsTok = process.env.PI_WS_TOKEN;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    const prevContainerName = process.env.PI_COMS_CONTAINER_NAME;
    const wsPeerUrl = `ws://127.0.0.1:${server.port}/ws/peer`;
    process.env.PI_WS_REMOTE_URL = wsPeerUrl;
    process.env.PI_WS_REMOTE_TOKEN = remoteTok.token;
    process.env.PI_WS_URL = wsPeerUrl;
    process.env.PI_WS_TOKEN = remoteTok.token;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_COMS_CONTAINER_NAME = "pi-peer-demo-fix-1949-afk-deadbeef";

    const peerSessionId = "sess-remote-pidash-1958";
    const sharedHub = createWsHubClient({
      url: wsPeerUrl,
      token: remoteTok.token,
      hello: {
        sessionId: peerSessionId,
        project: "demo",
        cwd: tmp,
        backend: "podman",
        supervised: true,
        capabilities: ["session", "runtime"],
      },
      reconnect: false,
    });
    wsClients.push(sharedHub);
    let unpubHub: (() => void) | null = null;
    cleanupCallbacks.push(() => {
      unpubHub?.();
      if (prevRemoteUrl === undefined) delete process.env.PI_WS_REMOTE_URL;
      else process.env.PI_WS_REMOTE_URL = prevRemoteUrl;
      if (prevRemoteTok === undefined) delete process.env.PI_WS_REMOTE_TOKEN;
      else process.env.PI_WS_REMOTE_TOKEN = prevRemoteTok;
      if (prevWsUrl === undefined) delete process.env.PI_WS_URL;
      else process.env.PI_WS_URL = prevWsUrl;
      if (prevWsTok === undefined) delete process.env.PI_WS_TOKEN;
      else process.env.PI_WS_TOKEN = prevWsTok;
      if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
      if (prevContainerName === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainerName;
    });

    const welcomed = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timed out waiting for hub welcome")), 3_000);
      sharedHub.onWelcome(() => {
        clearTimeout(t);
        resolve();
      });
    });
    sharedHub.connect();
    await welcomed;
    unpubHub = publishWsHubClient(() => sharedHub, peerSessionId);

    const handlers = new Map<string, (...args: any[]) => any>();
    const fakePi = {
      on(event: string, fn: (...args: any[]) => any) { handlers.set(event, fn); },
      registerCommand() {},
      registerTool() {},
      getActiveTools: () => [],
      events: { on() {}, emit() {} },
    } as any;
    registerPidash(fakePi, {
      probeHealthFn: async () => false, // must NOT depend on local HTTP health probe when shared WsHubClient is published
    });

    const ctx = {
      cwd: tmp,
      mode: "rpc",
      hasUI: false,
      model: { provider: "google", id: "gemini-4-neon" },
      sessionManager: {
        getSessionId: () => peerSessionId,
        getSessionFile: () => path.join(tmp, "session.jsonl"),
        getEntries: () => [],
      },
      ui: { setStatus() {}, notify() {} },
    };
    await handlers.get("session_start")?.({}, ctx);

    // Wait briefly for the runtime.register frame to land in pi-ws-server's runtime handler
    const deadline = Date.now() + 3_000;
    let registered: any = null;
    while (Date.now() < deadline) {
      const client = server.runtimeHandler.getPiClients().get(peerSessionId);
      if (client) {
        registered = client.session;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(registered, "remote peer must register its runtime session in pi-ws-server for PiDash /api/sessions");
    assert.equal(registered.sessionId, peerSessionId);
    assert.equal(registered.remote, true, "runtime-handler must stamp remote: true from peer hello metadata");
    assert.equal(registered.machine, "build-host", "runtime-handler must stamp machine alias from peer hello metadata");

    await handlers.get("session_shutdown")?.({}, ctx);
  });

  it("registerPidash direct WebSocket fallback resolves pi_ws_remote_token setting with normalized /ws/peer WSS target", async () => {
    const tmp = makeTmpDir("pi-pidash-remote-settings-");
    const globalPath = path.join(tmp, "global-settings.json");
    const settingsTok = "piws_settings_remote_tok_1958"; // pragma: allowlist secret
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_url", "wss://hub.example.test").ok, true);
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_token", settingsTok).ok, true);
    clearSettingsCache();

    const prevKeys = [
      "PI_WS_REMOTE_URL",
      "PI_WS_REMOTE_TOKEN",
      "PI_WS_URL",
      "PI_WS_TOKEN",
      "PI_COMS_SUPERVISED_PEER",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of prevKeys) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    cleanupCallbacks.push(() => {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setGlobalSettingsPath(null);
      clearSettingsCache();
    });

    const probedPorts: number[] = [];
    const capturedWsCalls: Array<{ url: string; wsOpts?: Record<string, unknown> }> = [];
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakePi = {
      on(event: string, fn: (...args: any[]) => any) { handlers.set(event, fn); },
      registerCommand() {},
      registerTool() {},
      getActiveTools: () => [],
      events: { on() {}, emit() {} },
    } as any;
    registerPidash(fakePi, {
      port: 19999, // satisfy isNodeTest gate without a published shared WsHubClient
      fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
      probeHealthFn: async (port) => {
        probedPorts.push(port);
        return true;
      },
      createWebSocketFn: (url: string, wsOpts?: Record<string, unknown>) => {
        capturedWsCalls.push({ url, wsOpts });
        const fakeWs: any = {
          readyState: 1,
          on() { return fakeWs; },
          send() {},
          close() {},
          terminate() {},
        };
        return fakeWs;
      },
    });

    const ctx = {
      cwd: tmp,
      mode: "rpc",
      hasUI: false,
      model: { provider: "google", id: "gemini-4-neon" },
      sessionManager: {
        getSessionId: () => "sess-remote-settings-fallback",
        getSessionFile: () => path.join(tmp, "session.jsonl"),
        getEntries: () => [],
      },
      ui: { setStatus() {}, notify() {} },
    };
    await handlers.get("session_start")?.({}, ctx);

    const deadline = Date.now() + 2_000;
    while (capturedWsCalls.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(probedPorts, [443], "wss:// remote hub without explicit port must probe port 443");
    assert.equal(capturedWsCalls.length, 1);
    assert.equal(capturedWsCalls[0].url, "wss://hub.example.test/ws/peer");
    assert.deepEqual((capturedWsCalls[0].wsOpts as any)?.headers, {
      Authorization: `Bearer ${settingsTok}`,
    });

    await handlers.get("session_shutdown")?.({}, ctx);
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

  it("rejects arbitrary non-podman backends in normalizeRemoteMachineEntry", () => {
    for (const invalidBackend of ["docker", "", null, 42]) {
      const res = normalizeRemoteMachineEntry(makeRawEntry({ backend: invalidBackend }));
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.match(res.error, /unsandboxed remote backend .* is disabled.*podman/i);
      }
    }
  });

  it("defaults omitted backend to 'podman' in normalizeRemoteMachineEntry", () => {
    const res = normalizeRemoteMachineEntry(makeRawEntry());
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.backend, "podman");
    }
  });

  it("accepts explicit backend: 'podman' in normalizeRemoteMachineEntry", () => {
    const res = normalizeRemoteMachineEntry(makeRawEntry({ backend: "podman" }));
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.backend, "podman");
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

  async function createTuiAdminServer(machinesRef: { list: RemoteMachineRecord[] }) {
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => true,
        rexHostRegistrySync: false,
        loadMachines: () => machinesRef.list,
        saveMachines: (next) => {
          machinesRef.list = next;
          return { ok: true };
        },
        provisionMachineFn: async () => ({
          ok: true,
          remoteSettingsPath: "/home/dev/.pi/pi-config-settings.json",
          hubWsUrl: "ws://10.0.0.1:19192",
        }),
      },
    });
    const nowIso = new Date().toISOString();
    server.sessionsHandler.onPeerHello?.({
      sessionId: "tui-podman-only",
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
    const tuiCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-podman-only",
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };
    return { server, tuiCtx };
  }

  it("rejects backend: 'native' fail-closed in machines.add", async () => {
    const state: { list: RemoteMachineRecord[] } = { list: [] };
    const { server, tuiCtx } = await createTuiAdminServer(state);

    await assert.rejects(
      async () =>
        await server.machinesHandler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "add-native-1",
          domain: "machines",
          method: "machines.add",
          params: {
            alias: "native-box",
            host: "100.64.0.20",
            user: "dev",
            backend: "native",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.add",
              binding: buildSettingsRpcSessionBinding("tui-podman-only"),
            }),
          },
        }),
      (err: any) =>
        err?.code === "invalid_request" &&
        /unsandboxed remote backend "native" is disabled.*podman/i.test(String(err?.message)),
    );
    assert.equal(state.list.length, 0);
  });

  it("defaults omitted backend to 'podman' in machines.add", async () => {
    const state: { list: RemoteMachineRecord[] } = { list: [] };
    const { server, tuiCtx } = await createTuiAdminServer(state);

    const added: any = await server.machinesHandler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "add-default-podman-1",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "podman-box",
        host: "100.64.0.21",
        user: "dev",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.add",
          binding: buildSettingsRpcSessionBinding("tui-podman-only"),
        }),
      },
    });
    assert.equal(added.ok, true);
    assert.equal(added.machine.backend, "podman");
    assert.equal(added.machine.port, 22);
    assert.equal(state.list.length, 1);
    assert.equal(state.list[0]?.backend, "podman");
  });

  function makeLegacyNativeRpcFixture() {
    const legacyNative = {
      ...makeMachine({ alias: "legacy-native" }).machine,
      backend: "native" as unknown as "podman",
    };
    let probeFnCalled = false;
    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadMachines: () => [legacyNative],
      probeMachineFn: async () => {
        probeFnCalled = true;
        throw new Error("should not run probeFn for native machine");
      },
    });
    const ctx = {
      callerRole: "client" as const,
      callerSessionId: "client-1",
      remoteCaller: false,
      isLoopback: true,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };
    return { handler, ctx, wasProbeCalled: () => probeFnCalled };
  }

  it("rejects legacy native records fail-closed in machines.probe", async () => {
    const { handler, ctx, wasProbeCalled } = makeLegacyNativeRpcFixture();
    await assert.rejects(
      async () =>
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "req-probe",
          domain: "machines",
          method: "machines.probe",
          params: { alias: "legacy-native" },
        }),
      (err: any) =>
        err?.code === "invalid_request" &&
        /unsandboxed remote backend "native" is disabled.*podman/i.test(String(err?.message)),
    );
    assert.equal(wasProbeCalled(), false);
  });

  it("rejects legacy native records fail-closed in machines.attach", async () => {
    const { handler, ctx } = makeLegacyNativeRpcFixture();
    await assert.rejects(
      async () =>
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "req-attach",
          domain: "machines",
          method: "machines.attach",
          params: { alias: "legacy-native", containerName: "pi-peer-demo-w1" },
        }),
      (err: any) =>
        err?.code === "invalid_request" &&
        /unsandboxed remote backend "native" is disabled.*podman/i.test(String(err?.message)),
    );
  });

  it("rejects legacy native records fail-closed in machines.sync_image", async () => {
    const { handler, ctx } = makeLegacyNativeRpcFixture();
    await assert.rejects(
      async () =>
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "req-sync-image",
          domain: "machines",
          method: "machines.sync_image",
          params: { alias: "legacy-native" },
        }),
      (err: any) =>
        err?.code === "invalid_request" &&
        /unsandboxed remote backend "native" is disabled.*podman/i.test(String(err?.message)),
    );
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

  it("stamps authoritative remote:true and machine alias onto runtime SessionInfo", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [rec.machine],
      },
    });
    const remoteTok = server.tokenStore.mint({ role: "peer", remote: true, machine: rec.machine.alias });
    const remoteConn = await connectWsPeer(server.port, remoteTok.token);
    assert.equal(remoteConn.ok, true);
    if (!remoteConn.ok) return;

    await registerRuntimePeerSession(server, remoteConn.ws, "peer-remote-reg", "remote-rt-1");
    const remoteSession = server.runtimeHandler.getPiClients().get("remote-rt-1")?.session;
    assert.ok(remoteSession);
    assert.equal(remoteSession!.remote, true);
    assert.equal(remoteSession!.machine, "gpu-box");
  });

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

  it("machines.add / probe / sync / remove automatically sync and remove local Rex host registry entries (and fail soft when unsupported)", async () => {
    const authSecret = "test-rex-host-sync-secret"; // pragma: allowlist secret
    const localSessionBinding = buildSettingsRpcSessionBinding("tui-host-sync-1");
    const rpcCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-host-sync-1",
      remoteCaller: false,
      isLoopback: true,
      token: null,
      remoteMachine: null,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };

    const storedHosts: Array<{ id: string; label: string; endpoints: string[]; host_id?: string; managed_by?: string }> = [];
    const seenRexMethods: string[] = [];
    let forceNotSupported = false;

    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "api" && args[1] === "call") {
        const method = args[2] ?? "";
        seenRexMethods.push(method);
        if (forceNotSupported) {
          return { exitCode: 1, stdout: "", stderr: "not_supported: server started without a state directory" };
        }
        if (method === "hosts.list") {
          return { exitCode: 0, stdout: JSON.stringify({ hosts: storedHosts, hash: "h-list" }), stderr: "" };
        }
        if (method === "hosts.put") {
          const body = JSON.parse(args[3] ?? "{}") as { host: { id?: string; label: string; endpoints: string[]; host_id?: string; managed_by?: string } };
          const id = body.host.id ?? `host:uuid-${storedHosts.length + 1}`;
          const next = { ...body.host, id };
          const idx = storedHosts.findIndex((h) => h.id === id);
          if (idx >= 0) storedHosts[idx] = next;
          else storedHosts.push(next);
          return { exitCode: 0, stdout: JSON.stringify({ host: next, hash: "h-put" }), stderr: "" };
        }
        if (method === "hosts.remove") {
          const body = JSON.parse(args[3] ?? "{}") as { id?: string };
          const idx = storedHosts.findIndex((h) => h.id === body.id);
          const removed = idx >= 0;
          if (idx >= 0) storedHosts.splice(idx, 1);
          return { exitCode: 0, stdout: JSON.stringify({ removed, hash: "h-rm" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    let machines: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: true,
      loadMachines: () => machines,
      saveMachines: (next) => {
        machines = next;
        return { ok: true };
      },
      settingsAuthSecret: authSecret,
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      ensureHubToken: () => "pihub_sync_test_tok",
      provisionMachineFn: async (_m, hubWsUrl) => ({
        ok: true,
        remoteSettingsPath: "/home/dev/.pi/pi-config-settings.json",
        hubWsUrl,
      }),
      probeMachineFn: async (m, hubProbeUrl) => ({
        ok: true,
        alias: m.alias,
        backend: "podman",
        rexOk: true,
        backendOk: true,
        reverseHubOk: true,
        hubProbeUrl,
        versions: { podman: "5.4.0" },
        rexStatus: {
          ok: true,
          target: `ssh://${m.user}@${m.host}`,
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: "rex 1.1.0-preview.1",
          remoteVersion: "1.1.0-preview.1",
          apiRev: 31,
          hostId: "remote-host-uuid-99",
          error: null,
        },
        errors: [],
        latencyMs: 5,
      }),
      rexDeps: { runRex },
    });

    // 1. machines.add syncs host into local Rex host registry
    const addRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-add-1",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "build-host",
        host: "10.20.30.44",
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
    assert.equal(storedHosts.length, 1);
    assert.equal(storedHosts[0]?.label, "build-host");
    assert.deepEqual(storedHosts[0]?.endpoints, ["ssh://dev@10.20.30.44"]);
    const assignedId = storedHosts[0]!.id;

    // 2. machines.probe updates host with verified remote host_id preserving id
    const probeRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-probe-1",
      domain: "machines",
      method: "machines.probe",
      params: { alias: "build-host" },
    })) as any;
    assert.equal(probeRes.ok, true);
    assert.equal(storedHosts.length, 1);
    assert.equal(storedHosts[0]?.id, assignedId);
    assert.equal(storedHosts[0]?.host_id, "remote-host-uuid-99");

    // 3. machines.sync re-syncs host cleanly
    const syncRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-sync-1",
      domain: "machines",
      method: "machines.sync",
      params: {
        alias: "build-host",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.sync",
          binding: localSessionBinding,
          secret: authSecret,
        }),
      },
    })) as any;
    assert.equal(syncRes.ok, true);
    assert.equal(storedHosts.length, 1);
    assert.equal(storedHosts[0]?.id, assignedId);

    // 4. machines.remove removes host from local Rex host registry
    const rmRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-rm-1",
      domain: "machines",
      method: "machines.remove",
      params: {
        alias: "build-host",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.remove",
          binding: localSessionBinding,
          secret: authSecret,
        }),
      },
    })) as any;
    assert.equal(rmRes.ok, true);
    assert.equal(storedHosts.length, 0);
    assert.equal(seenRexMethods.includes("hosts.put"), true);
    assert.equal(seenRexMethods.includes("hosts.remove"), true);

    // 5. Fail-soft when local Rex server lacks a state dir (not_supported): machines.add still succeeds!
    forceNotSupported = true;
    const addSoftRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-add-soft",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "stateless-box",
        host: "10.20.30.55",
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
    assert.equal(addSoftRes.ok, true);
  });

  it("machines-handler skips Rex host registry sync when rexHostRegistrySync is explicitly false", async () => {
    const authSecret = "test-rex-host-sync-disabled"; // pragma: allowlist secret
    const localSessionBinding = buildSettingsRpcSessionBinding("tui-host-sync-off");
    let rexCalled = false;
    let machines: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      rexHostRegistrySync: false,
      loadMachines: () => machines,
      saveMachines: (next) => {
        machines = next;
        return { ok: true };
      },
      settingsAuthSecret: authSecret,
      getHubBind: () => "10.0.0.1",
      getHubPort: () => 19192,
      ensureHubToken: () => "pihub_sync_off_tok",
      provisionMachineFn: async (_m, hubWsUrl) => ({
        ok: true,
        remoteSettingsPath: "/home/dev/.pi/pi-config-settings.json",
        hubWsUrl,
      }),
      rexDeps: {
        runRex: async () => {
          rexCalled = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    const rpcCtx = {
      callerRole: "peer" as const,
      callerSessionId: "tui-host-sync-off",
      remoteCaller: false,
      isLoopback: true,
      token: null,
      remoteMachine: null,
      broadcastEvent: () => {},
      callPeerRpc: async () => { throw new Error("unused"); },
      forwardToPeer: async () => { throw new Error("unused"); },
    };
    const addRes = (await handler.onRpc!(rpcCtx, {
      type: "rpc.request",
      msgId: "sync-off-add",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "no-sync-box",
        host: "10.20.30.66",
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
    assert.equal(rexCalled, false);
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

    it("skips rex when rexHostRegistrySync is true with only an absolute rexBin path", async () => {
      const { trapMarker, trapRexBin } = createIsolatedRexTrap();
      const handler = createIsolatedHandler({
        rexHostRegistrySync: true,
        rexDeps: { rexBin: trapRexBin },
      });
      await addAndRemoveMachine(handler, "iso-abs-bin-box", "10.20.30.75");
      assert.equal(
        fs.existsSync(trapMarker),
        false,
        "an absolute rexBin path alone must not bypass PI_TEST_ISOLATED=1 fail-closed isolation",
      );
    });

    it("skips mocked rexDeps.runRex when rexHostRegistrySync is omitted", async () => {
      createIsolatedRexTrap();
      let mockCalls = 0;
      const handler = createIsolatedHandler({
        rexDeps: {
          runRex: async () => {
            mockCalls += 1;
            return { exitCode: 0, stdout: JSON.stringify({ hosts: [], hash: "h" }), stderr: "" };
          },
        },
      });
      await addAndRemoveMachine(handler, "iso-mock-nooptin-box", "10.20.30.73");
      assert.equal(mockCalls, 0);
    });

    it("runs mocked rexDeps.runRex for add and remove when rexHostRegistrySync is true", async () => {
      const { trapMarker } = createIsolatedRexTrap();
      const calledMethods: string[] = [];
      const stored: Array<{ id: string; label: string; endpoints: string[]; managed_by: string }> = [];
      const handler = createIsolatedHandler({
        rexHostRegistrySync: true,
        rexDeps: {
          runRex: async (_bin, args) => {
            const method = args[2] ?? "";
            calledMethods.push(method);
            if (method === "hosts.list") {
              return { exitCode: 0, stdout: JSON.stringify({ hosts: stored, hash: "h" }), stderr: "" };
            }
            if (method === "hosts.put") {
              const body = JSON.parse(args[3] ?? "{}") as { host: { label: string; endpoints: string[] } };
              const entry = {
                id: "host:iso-4",
                label: body.host.label,
                endpoints: body.host.endpoints,
                managed_by: "pi-config",
              };
              stored.push(entry);
              return { exitCode: 0, stdout: JSON.stringify({ host: entry, hash: "h" }), stderr: "" };
            }
            if (method === "hosts.remove") {
              stored.length = 0;
              return { exitCode: 0, stdout: JSON.stringify({ removed: true, hash: "h" }), stderr: "" };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });
      await addAndRemoveMachine(handler, "iso-mocked-box", "10.20.30.74");
      assert.ok(calledMethods.includes("hosts.put"), "expected mocked hosts.put when opted in with runRex");
      assert.ok(calledMethods.includes("hosts.remove"), "expected mocked hosts.remove when opted in with runRex");
      assert.equal(fs.existsSync(trapMarker), false, "default trap rex must never be invoked");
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

  it("re-syncs remote Rex config on connection-field changes via authorized PiDash client", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "100.64.0.10", port: 22, user: "dev", maxPeers: 4 });
    const originalTokenHash = rec.machine.tokenHash;
    const originalCreatedAt = rec.machine.createdAt;
    const { handler, state, secret, provisioned, clientCtx } = setupUpdateHandler([rec.machine]);

    const res: any = await handler.onRpc!(clientCtx, {
      type: "rpc.request",
      msgId: "upd-conn-2",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "gpu-box",
        host: "100.64.0.99",
        port: 2222,
        user: "ops",
        identityFile: "/home/ops/.ssh/id_ed25519",
        _settingsAuth: mintSettingsRpcAuth(testPidashBrowserProof(), {
          action: "machines.update",
          binding: buildSettingsRpcTargetBinding("machines", "global", "gpu-box"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.machine.host, "100.64.0.99");
    assert.equal(res.machine.port, 2222);
    assert.equal(res.machine.user, "ops");
    assert.equal(res.sync?.attempted, true);
    assert.equal(res.sync?.ok, true);
    assert.equal(state.list[0]?.tokenHash, originalTokenHash);
    assert.equal(state.list[0]?.createdAt, originalCreatedAt);
    assert.equal(provisioned.length, 1);
    assert.deepEqual(provisioned[0], {
      alias: "gpu-box",
      host: "100.64.0.99",
      port: 2222,
      user: "ops",
      identityFile: "/home/ops/.ssh/id_ed25519",
      token: "pihub_test_static_token",
    });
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

  it("returns persisted edit promptly with partial-success sync error when Rex provisioning exceeds deadline", async () => {
    const rec = makeMachine({ alias: "gpu-box", host: "100.64.0.10", port: 22, user: "dev" });
    const { handler, state, secret, tuiCtx } = setupUpdateHandler([rec.machine], {
      updateSyncTimeoutMs: 30,
      provisionDelayMs: 250,
    });

    const started = Date.now();
    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-slow-sync",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "gpu-box",
        host: "100.64.0.77",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, true);
    assert.equal(state.list[0]?.host, "100.64.0.77");
    assert.equal(res.sync?.attempted, true);
    assert.equal(res.sync?.ok, false);
    assert.match(String(res.sync?.error ?? ""), /timed out/i);
    assert.ok(elapsed < 220, `expected bounded return before slow provision finished, got ${elapsed}ms`);
  });

  it("rejects non-Podman backend fail-closed in machines.update", async () => {
    const rec = makeMachine({ alias: "box-a", maxPeers: 4 });
    const { handler, secret, tuiCtx } = setupUpdateHandler([rec.machine]);

    await assert.rejects(
      async () =>
        await handler.onRpc!(tuiCtx, {
          type: "rpc.request",
          msgId: "upd-native",
          domain: "machines",
          method: "machines.update",
          params: {
            alias: "box-a",
            backend: "native",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.update",
              binding: buildSettingsRpcSessionBinding("tui-edit-session"),
              secret,
            }),
          },
        }),
      (err: any) => err?.code === "invalid_request" && /podman/i.test(String(err?.message)),
    );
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

  it("rejects changing connection details while an active peer session is running on the machine", async () => {
    const rec = makeMachine({ alias: "box-a", host: "100.64.0.10", maxPeers: 4 });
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
          msgId: "upd-active-host",
          domain: "machines",
          method: "machines.update",
          params: {
            alias: "box-a",
            host: "100.64.0.99",
            _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
              action: "machines.update",
              binding: buildSettingsRpcSessionBinding("tui-edit-session"),
              secret,
            }),
          },
        }),
      (err: any) => err?.code === "conflict" && /connection details/i.test(String(err?.message)),
    );
    assert.equal(state.list[0]?.host, "100.64.0.10");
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

  it("renames an idle machine when zero peers or spawn slots are active", async () => {
    const rec = makeMachine({ alias: "box-idle", maxPeers: 4 });
    const { handler, state, secret, tuiCtx } = setupUpdateHandler([rec.machine]);

    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-idle-rename",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "box-idle",
        nextAlias: "box-idle-new",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.machine.alias, "box-idle-new");
    assert.equal(state.list[0]?.alias, "box-idle-new");
  });

  it("syncs new alias and removes old alias in local Rex host registry on idle rename", async () => {
    const rec = makeMachine({ alias: "box-idle", maxPeers: 4 });
    const syncedAliases: string[] = [];
    const removedAliases: string[] = [];
    const { handler, secret, tuiCtx } = setupUpdateHandler([rec.machine], {
      rexHostRegistrySync: true,
      syncRexHostFn: async (m) => {
        syncedAliases.push(m.alias);
      },
      removeRexHostFn: async (alias) => {
        removedAliases.push(alias);
      },
    });

    const res: any = await handler.onRpc!(tuiCtx, {
      type: "rpc.request",
      msgId: "upd-rex-registry-rename",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "box-idle",
        nextAlias: "box-idle-new",
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
          action: "machines.update",
          binding: buildSettingsRpcSessionBinding("tui-edit-session"),
          secret,
        }),
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(syncedAliases, ["box-idle-new"]);
    assert.deepEqual(removedAliases, ["box-idle"]);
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

  it("machines.update renames managed Rex host in place via hosts.put preserving previous id (#2006)", async () => {
    const { stored, putCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture([
      {
        id: "host:uuid-rename-1",
        label: "box-idle",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);

    const res = await callRpc(
      "machines.update",
      { alias: "box-idle", nextAlias: "box-idle-renamed", _settingsAuth: auth("machines.update") },
      "upd-atomic-rename-1",
    );
    assert.equal(res.ok, true);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]?.["id"], "host:uuid-rename-1");
    assert.equal(putCalls[0]?.["label"], "box-idle-renamed");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.["id"], "host:uuid-rename-1");
    assert.equal(stored[0]?.["label"], "box-idle-renamed");
    clearRexHostsCache({ runRex });
  });

  it("machines.update skips hosts.remove after in-place Rex host rename (#2006)", async () => {
    const { removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture([
      {
        id: "host:uuid-rename-1",
        label: "box-idle",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);

    const res = await callRpc(
      "machines.update",
      { alias: "box-idle", nextAlias: "box-idle-renamed", _settingsAuth: auth("machines.update") },
      "upd-atomic-rename-no-remove",
    );
    assert.equal(res.ok, true);
    assert.equal(removeCalls.length, 0);
    clearRexHostsCache({ runRex });
  });

  it("machines.update rename never deletes previousAlias when target label is owned by a user-managed Rex host (#2006)", async () => {
    const { stored, putCalls, removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture([
      {
        id: "host:uuid-keep",
        label: "box-idle",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
      {
        id: "host:user-taken",
        label: "box-taken",
        endpoints: ["box-taken.tail1234.ts.net"],
        added_from: "rex-app",
      },
    ]);

    const res = await callRpc(
      "machines.update",
      { alias: "box-idle", nextAlias: "box-taken", _settingsAuth: auth("machines.update") },
      "upd-atomic-rename-user-collision",
    );
    assert.equal(res.ok, true);
    assert.equal(putCalls.length, 0);
    assert.equal(removeCalls.length, 0);
    assert.equal(stored.length, 2);
    assert.equal(
      stored.some((h) => h["id"] === "host:uuid-keep" && h["label"] === "box-idle"),
      true,
    );
    clearRexHostsCache({ runRex });
  });

  it("machines.update reconciles a case-differing managed Rex host label in place (#2006)", async () => {
    const { stored, putCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture([
      {
        id: "host:uuid-case",
        label: "Box-Idle",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);

    const res = await callRpc(
      "machines.update",
      { alias: "box-idle", port: 2222, _settingsAuth: auth("machines.update") },
      "upd-atomic-rename-case",
    );
    assert.equal(res.ok, true);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]?.["id"], "host:uuid-case");
    assert.equal(putCalls[0]?.["label"], "box-idle");
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.["id"], "host:uuid-case");
    assert.equal(stored[0]?.["label"], "box-idle");
    clearRexHostsCache({ runRex });
  });

  it("machines.update skips hosts.remove when reconciling a case-differing managed Rex host label (#2006)", async () => {
    const { removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture([
      {
        id: "host:uuid-case",
        label: "Box-Idle",
        endpoints: ["ssh://dev@10.20.30.44"],
        managed_by: REX_HOST_MANAGED_BY,
      },
    ]);

    const res = await callRpc(
      "machines.update",
      { alias: "box-idle", port: 2222, _settingsAuth: auth("machines.update") },
      "upd-atomic-rename-case-no-remove",
    );
    assert.equal(res.ok, true);
    assert.equal(removeCalls.length, 0);
    clearRexHostsCache({ runRex });
  });

  it("machines.update carries retained previousAlias across a subsequent rename (#2006)", async () => {
    const { putCalls, removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture(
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
      "upd-retain-1",
    );
    assert.equal(res1.ok, true);
    assert.equal(putCalls.length, 0);
    assert.equal(removeCalls.length, 0);

    const res2 = await callRpc(
      "machines.update",
      { alias: "box-b", nextAlias: "box-c", _settingsAuth: auth("machines.update") },
      "upd-retain-2",
    );
    assert.equal(res2.ok, true);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]?.["id"], "host:uuid-orig");
    assert.equal(putCalls[0]?.["label"], "box-c");
    assert.equal(removeCalls.length, 0);
    clearRexHostsCache({ runRex });
  });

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

  it("machines.probe migrates retained previousAlias in place once collision clears (#2006)", async () => {
    const { stored, putCalls, removeCalls, runRex, auth, callRpc } = setupRexSyncRpcFixture(
      [
        {
          id: "host:uuid-old",
          label: "box-old",
          endpoints: ["ssh://dev@10.20.30.44"],
          managed_by: REX_HOST_MANAGED_BY,
        },
        {
          id: "host:user-collide",
          label: "box-new",
          endpoints: ["box-new.tail1234.ts.net"],
          added_from: "rex-app",
        },
      ],
      {
        alias: "box-old",
        probeMachineFn: async (m, hubProbeUrl) => ({
          ok: true,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl,
          versions: { podman: "5.4.0" },
          rexStatus: {
            ok: true,
            target: `ssh://${m.user}@${m.host}`,
            localOk: true,
            remoteOk: true,
            missing: "none",
            localVersion: "rex 1.1.0-preview.1",
            remoteVersion: "1.1.0-preview.1",
            apiRev: 31,
            hostId: "host:uuid-old",
            error: null,
          },
          errors: [],
          latencyMs: 5,
        }),
      },
    );

    await callRpc(
      "machines.update",
      { alias: "box-old", nextAlias: "box-new", _settingsAuth: auth("machines.update") },
      "upd-probe-retain",
    );
    assert.equal(putCalls.length, 0);

    stored.splice(stored.findIndex((h) => h["id"] === "host:user-collide"), 1);
    clearRexHostsCache({ runRex });

    const probeRes = await callRpc("machines.probe", { alias: "box-new" }, "probe-retry-retain");
    assert.equal(probeRes.ok, true);
    assert.equal(putCalls.length, 1);
    assert.equal(putCalls[0]?.["id"], "host:uuid-old");
    assert.equal(putCalls[0]?.["label"], "box-new");
    assert.equal(removeCalls.length, 0);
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

  it("forwards authenticated PiDash browser machines_update to hub machines.update", async () => {
    const { pidash, state, cookiePair } = await startPidashRelayFixture();
    const reply = await sendBrowserMachinesAction(
      pidash.port,
      { Origin: `http://127.0.0.1:${pidash.port}`, Cookie: cookiePair },
      {
        type: "machines-action",
        requestId: "req-auth",
        action: "machines_update",
        params: { alias: "build-host", maxPeers: 9 },
      },
    );
    assert.equal(reply.ok, true);
    assert.equal(reply.data?.machine?.maxPeers, 9);
    assert.equal(reply.data?.poolCapacity?.remote?.max, 9);
    assert.equal(state.list[0]?.maxPeers, 9);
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

  it("collectMachines immediately reflects out-of-process remote_machines edits without waiting for TTL expiry", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-machines-fresh-"));
    const globalFile = path.join(tmpDir, "pi-config-settings.json");
    const rec = makeMachine({ alias: "build-host", host: "10.20.30.44", maxPeers: 20 });
    const fakeDeps: PidashApiDeps = {
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getPort: () => 19190,
      getBind: () => "127.0.0.1",
      defaultCwd: tmpDir,
      homeDir: tmpDir,
      resolvePodmanTargetImage: () => "localhost/pi-peer:test123",
      readRemoteMachineImageStatuses: () => ({}),
    };

    try {
      setGlobalSettingsPath(globalFile);
      clearSettingsCache();
      fs.writeFileSync(
        globalFile,
        JSON.stringify({
          remote_machines_enabled: true,
          remote_machines: [rec.machine],
        }),
        "utf8",
      );

      // Warm settings cache
      const before = collectMachines(fakeDeps, tmpDir);
      assert.equal(before.machines[0]?.maxPeers, 20);
      assert.equal(before.remote.max, 20);

      // Simulate out-of-process pi-ws-server write with same byte length (20 -> 21) and zero delay
      fs.writeFileSync(
        globalFile,
        JSON.stringify({
          remote_machines_enabled: true,
          remote_machines: [{ ...rec.machine, maxPeers: 21 }],
        }),
        "utf8",
      );

      const after = collectMachines(fakeDeps, tmpDir);
      assert.equal(after.machines[0]?.maxPeers, 21);
      assert.equal(after.remote.max, 21);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("machines-handler activePeers SSOT & subagent-child filtering (#1985)", () => {
  const loopbackRpcCtx = {
    callerRole: "client" as const,
    callerSessionId: "client-ssot-test",
    remoteCaller: false,
    isLoopback: true,
    broadcastEvent: () => {},
    callPeerRpc: async () => { throw new Error("unused"); },
    forwardToPeer: async () => { throw new Error("unused"); },
  };

  function makeSession(overrides: Partial<WsHubSessionRecord> & { sessionId: string }): WsHubSessionRecord {
    const nowIso = "2026-01-01T00:00:00.000Z";
    return {
      project: "demo",
      cwd: "/workspace",
      machine: "build-host",
      backend: "podman",
      supervised: false,
      status: "idle",
      capabilities: ["session"],
      connectedAt: nowIso,
      lastSeenAt: nowIso,
      ...overrides,
    };
  }

  function makeSessionsHandlerStub(records: WsHubSessionRecord[]) {
    return {
      getSessions: () => records,
      getSession: (id: string) => records.find((r) => r.sessionId === id),
    } as any;
  }

  async function invokeMachinesHttpGet(
    handler: ReturnType<typeof createMachinesHandler>,
  ): Promise<{ statusCode: number; body: any }> {
    let statusCode = 0;
    let bodyText = "";
    const req = {
      method: "GET",
      url: "/api/machines",
      headers: { host: "127.0.0.1:19192" },
    } as unknown as IncomingMessage;
    const res = {
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
      },
    } as unknown as ServerResponse;
    const handled = await handler.onHttpRoute!(
      new URL("http://127.0.0.1:19192/api/machines"),
      req,
      res,
      { remoteCaller: false, isLoopback: true },
    );
    assert.equal(handled, true);
    return { statusCode, body: JSON.parse(bodyText) };
  }

  async function listMachinesRpcAndHttp(
    handler: ReturnType<typeof createMachinesHandler>,
    msgId: string,
  ): Promise<{ rpc: any; http: any }> {
    const rpc: any = await handler.onRpc!(loopbackRpcCtx, {
      type: "rpc.request",
      msgId,
      domain: "machines",
      method: "machines.list",
    });
    const httpRes = await invokeMachinesHttpGet(handler);
    assert.equal(httpRes.statusCode, 200);
    return { rpc, http: httpRes.body };
  }

  function makeNoisySsotFixture() {
    const m1 = makeMachine({ alias: "build-host", maxPeers: 8, enabled: true }).machine;
    const m2 = makeMachine({ alias: "gpu-2", maxPeers: 4, enabled: true }).machine;
    const noisySessions: WsHubSessionRecord[] = [
      makeSession({ sessionId: "s-1", remote: true, machine: "build-host", supervised: true }),
      makeSession({ sessionId: "s-2", remote: true, machine: "build-host", supervised: true, subagentChild: true }),
      makeSession({ sessionId: "s-3", remote: true, machine: "build-host", supervised: true, subagentChild: true }),
      makeSession({ sessionId: "s-4", remote: true, machine: "gpu-2", supervised: true }),
      makeSession({ sessionId: "s-5", remote: true, machine: "gpu-2", supervised: true }),
      makeSession({ sessionId: "s-6", remote: true, machine: "gpu-2", supervised: true }),
    ];
    return { machines: [m1, m2], noisySessions };
  }

  function makePidashCollectFixture() {
    const tmp = makeTmpDir("pi-pidash-ssot-");
    const globalPath = path.join(tmp, "global-settings.json");
    const { machine } = makeMachine({ alias: "build-host", maxPeers: 8, enabled: true });
    fs.writeFileSync(
      globalPath,
      JSON.stringify({
        remote_machines_enabled: true,
        remote_machines: [machine],
      }),
      "utf8",
    );
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const piClients = new Map<string, any>([
      [
        "rt-sup-1",
        {
          session: {
            sessionId: "rt-sup-1",
            active: true,
            remote: true,
            machine: "build-host",
            supervisedPeer: true,
            subagentChild: false,
          },
        },
      ],
      [
        "rt-sub-1",
        {
          session: {
            sessionId: "rt-sub-1",
            active: true,
            remote: true,
            machine: "build-host",
            supervisedPeer: true,
            subagentChild: true,
          },
        },
      ],
      [
        "rt-unsup-1",
        {
          session: {
            sessionId: "rt-unsup-1",
            active: true,
            remote: true,
            machine: "build-host",
            supervisedPeer: false,
            subagentChild: false,
          },
        },
      ],
    ]);

    return { tmp, piClients };
  }

  it("excludes remote subagent child sessions in standalone sessionsHandler fallback", async () => {
    const { machine } = makeMachine({ alias: "build-host", maxPeers: 8, enabled: true });
    const sessions: WsHubSessionRecord[] = [
      makeSession({ sessionId: "r-sup-1", remote: true, machine: "build-host", supervised: true, subagentChild: false }),
      makeSession({ sessionId: "r-sup-2", remote: true, machine: "build-host", supervised: true, subagentChild: false }),
      makeSession({ sessionId: "r-sub-1", remote: true, machine: "build-host", supervised: false, subagentChild: true }),
      makeSession({ sessionId: "r-sub-def", remote: true, machine: "build-host", supervised: true, subagentChild: true }),
    ];

    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [machine],
      sessionsHandler: makeSessionsHandlerStub(sessions),
      resolveTargetImage: () => null,
    });

    const { rpc, http } = await listMachinesRpcAndHttp(handler, "req-list-fallback-subagents");
    for (const view of [rpc, http]) {
      assert.equal(view.machines[0].alias, "build-host");
      assert.equal(view.machines[0].activePeers, 2);
      assert.equal(view.remote.active, 2);
    }
  });

  it("excludes non-supervised remote sessions in standalone sessionsHandler fallback", async () => {
    const { machine } = makeMachine({ alias: "build-host", maxPeers: 8, enabled: true });
    const sessions: WsHubSessionRecord[] = [
      makeSession({ sessionId: "r-sup-1", remote: true, machine: "build-host", supervised: true, subagentChild: false }),
      makeSession({ sessionId: "r-sup-2", remote: true, machine: "build-host", supervised: true, subagentChild: false }),
      makeSession({ sessionId: "r-unsup-1", remote: true, machine: "build-host", supervised: false }),
      makeSession({ sessionId: "l-sup-1", remote: false, machine: "local", supervised: true }),
    ];

    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [machine],
      sessionsHandler: makeSessionsHandlerStub(sessions),
      resolveTargetImage: () => null,
    });

    const { rpc, http } = await listMachinesRpcAndHttp(handler, "req-list-fallback-unsupervised");
    for (const view of [rpc, http]) {
      assert.equal(view.machines[0].alias, "build-host");
      assert.equal(view.machines[0].activePeers, 2);
      assert.equal(view.remote.active, 2);
    }
  });

  it("prefers authoritative getActivePeersByMachine SSOT over sessionsHandler and excludes local", async () => {
    const { machines, noisySessions } = makeNoisySsotFixture();
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => machines,
      sessionsHandler: makeSessionsHandlerStub(noisySessions),
      getActivePeersByMachine: () => ({ local: 3, "build-host": 2, "gpu-2": 1 }),
      resolveTargetImage: () => null,
    });

    const { rpc, http } = await listMachinesRpcAndHttp(handler, "req-ssot-by-machine");
    for (const view of [rpc, http]) {
      const byAlias = Object.fromEntries(view.machines.map((m: any) => [m.alias, m.activePeers]));
      assert.deepEqual(byAlias, { "build-host": 2, "gpu-2": 1 });
      assert.equal("local" in byAlias, false);
      assert.equal(view.remote.active, 3);
    }
  });

  it("prefers authoritative getPoolCapacity SSOT over sessionsHandler when getActivePeersByMachine is omitted", async () => {
    const { machines, noisySessions } = makeNoisySsotFixture();
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => machines,
      sessionsHandler: makeSessionsHandlerStub(noisySessions),
      getPoolCapacity: () => ({
        local: { active: 1, max: 5 },
        remote: { active: 3, max: 12 },
        total: { active: 4, max: 17 },
        placementPreference: "remote",
        machines: [
          { alias: "build-host", active: 2, max: 8, enabled: true },
          { alias: "gpu-2", active: 1, max: 4, enabled: true },
        ],
      }),
      resolveTargetImage: () => null,
    });

    const { rpc, http } = await listMachinesRpcAndHttp(handler, "req-ssot-pool-only");
    for (const view of [rpc, http]) {
      const byAlias = Object.fromEntries(view.machines.map((m: any) => [m.alias, m.activePeers]));
      assert.deepEqual(byAlias, { "build-host": 2, "gpu-2": 1 });
      assert.equal(view.remote.active, 3);
    }
  });

  it("wires comsHandler + sessionsHandler + machinesHandler end-to-end on startPiWsServer without inflating activePeers", async () => {
    const rec = makeMachine({ alias: "build-host", host: "127.0.0.1", maxPeers: 8, enabled: true });
    const server = await startServer({
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => [rec.machine],
        resolveTargetImage: () => null,
      },
    });

    async function sendHello(
      ws: WebSocket,
      payload: { sessionId: string; supervised: boolean; subagentChild?: boolean },
    ): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for welcome (${payload.sessionId})`)), 3_000);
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
            protocolVersion: 1,
            sessionId: payload.sessionId,
            project: "demo",
            cwd: "/workspace",
            backend: "podman",
            supervised: payload.supervised,
            ...(payload.subagentChild !== undefined ? { subagentChild: payload.subagentChild } : {}),
            capabilities: ["session", "coms"],
          }),
        );
      });
    }

    async function sendPeerRpc(ws: WebSocket, msgId: string, domain: string, method: string, params: Record<string, unknown>) {
      return await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for rpc.response (${msgId})`)), 3_000);
        const onMsg = (raw: WebSocket.RawData) => {
          const msg = JSON.parse(String(raw));
          if (msg.type === "rpc.response" && msg.msgId === msgId) {
            clearTimeout(timer);
            ws.off("message", onMsg);
            if (!msg.ok) reject(new Error(`RPC ${method} failed: ${msg.error?.message ?? "unknown"}`));
            else resolve(msg.result);
          }
        };
        ws.on("message", onMsg);
        ws.send(JSON.stringify({ type: "rpc.request", msgId, domain, method, params }));
      });
    }

    async function openRemoteSocket(label?: string) {
      const tok = server.tokenStore.mint({
        role: "peer",
        remote: true,
        machine: rec.machine.alias,
        ...(label ? { label } : {}),
      });
      const conn = await connectWsPeer(server.port, tok.token);
      assert.equal(conn.ok, true);
      if (!conn.ok) throw new Error("failed to connect remote peer");
      return conn.ws;
    }

    // 2 supervised remote peers (hello + coms.register with hub-minted remote-rex peer token)
    for (const [idx, peerName] of [
      [1, "remote-worker-1"],
      [2, "remote-worker-2"],
    ] as const) {
      const ws = await openRemoteSocket(`remote-rex:${rec.machine.alias}:${peerName}@demo`);
      const sid = `e2e-sup-${idx}`;
      await sendHello(ws, { sessionId: sid, supervised: true });
      await sendPeerRpc(ws, `reg-${idx}`, "coms", "coms.register", {
        name: peerName,
        project: "demo",
        supervised: true,
        remote: true,
        machine: "build-host",
      });
    }

    // 2 remote subagent child sockets (no coms.register)
    for (const idx of [1, 2]) {
      const ws = await openRemoteSocket();
      await sendHello(ws, { sessionId: `e2e-sub-${idx}`, supervised: false, subagentChild: true });
    }

    // 1 non-supervised remote socket (no coms.register)
    {
      const ws = await openRemoteSocket();
      await sendHello(ws, { sessionId: "e2e-unsup-1", supervised: false });
    }

    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const remoteSessions = server.sessionsHandler
        .getSessions({ remoteCaller: false })
        .filter((s) => s.remote === true && s.machine === "build-host");
      if (remoteSessions.length === 5 && server.comsHandler.getActivePeersByMachine()["build-host"] === 2) {
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    const allRemoteSessions = server.sessionsHandler
      .getSessions({ remoteCaller: false })
      .filter((s) => s.remote === true && s.machine === "build-host");
    assert.equal(allRemoteSessions.length, 5);
    assert.equal(server.comsHandler.getActivePeersByMachine()["build-host"], 2);

    const [capRes, httpMachRes, rpcMachRes] = await Promise.all([
      fetch(`http://127.0.0.1:${server.port}/api/coms/capacity`).then((r) => r.json() as Promise<any>),
      fetch(`http://127.0.0.1:${server.port}/api/machines`).then((r) => r.json() as Promise<any>),
      server.machinesHandler.onRpc!(loopbackRpcCtx, {
        type: "rpc.request",
        msgId: "req-e2e-list",
        domain: "machines",
        method: "machines.list",
      }) as Promise<any>,
    ]);

    const hubCap = server.comsHandler.getPoolCapacity();
    assert.equal(capRes.remote.active, 2);
    assert.equal(capRes.machines[0].active, 2);
    assert.equal(httpMachRes.machines[0].activePeers, 2);
    assert.equal(httpMachRes.remote.active, 2);
    assert.equal(rpcMachRes.machines[0].activePeers, 2);
    assert.equal(rpcMachRes.remote.active, 2);
    assert.equal(httpMachRes.machines[0].activePeers, hubCap.remote.active);
    assert.equal(rpcMachRes.machines[0].activePeers, server.comsHandler.getActivePeersByMachine()["build-host"]);
  });

  it("excludes remote subagent children and non-supervised sessions in PiDash collectMachines fallback", () => {
    const { tmp, piClients } = makePidashCollectFixture();

    const fallbackView = collectMachines(
      {
        defaultCwd: tmp,
        getPiClients: () => piClients,
        getLivePeers: () => [],
        resolvePodmanTargetImage: () => null,
        readRemoteMachineImageStatuses: () => ({}),
      } as unknown as PidashApiDeps,
      tmp,
      { remoteCaller: false },
    );
    assert.equal(fallbackView.machines[0].alias, "build-host");
    assert.equal(fallbackView.machines[0].activePeers, 1);
    assert.equal(fallbackView.remote.active, 1);
  });

  it("aligns PiDash collectMachines activePeers with hub getPoolCapacity SSOT", () => {
    const { tmp, piClients } = makePidashCollectFixture();
    const hubCap = {
      local: { active: 0, max: 5 },
      remote: { active: 2, max: 8 },
      total: { active: 2, max: 13 },
      placementPreference: "remote" as const,
      machines: [{ alias: "build-host", active: 2, max: 8, enabled: true }],
    };

    const ssotView = collectMachines(
      {
        defaultCwd: tmp,
        getPiClients: () => piClients,
        getLivePeers: () => [],
        getPoolCapacity: () => hubCap,
        resolvePodmanTargetImage: () => null,
        readRemoteMachineImageStatuses: () => ({}),
      } as unknown as PidashApiDeps,
      tmp,
      { remoteCaller: false },
    );
    assert.equal(ssotView.machines[0].activePeers, hubCap.machines[0].active);
    assert.equal(ssotView.machines[0].activePeers, hubCap.remote.active);
    assert.equal(ssotView.remote.active, hubCap.remote.active);
  });
});
