/**
 * Focused single-behavior security tests for the Unified Settings Mutation Authority (#1941).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
  authorizeInteractiveTuiSettingsMutation,
  authorizePidashBrowserSettingsMutation,
  authorizeSettingsSetToolMutation,
  clearSettingsAuthReplayCacheForTests,
  mintSettingsRpcAuth,
  mutateSetting,
  mutateSettingsTransaction,
  type SettingsMutationProof,
} from "../../../extensions/orchestrator/settings-authority.js";
import { applySetting } from "../../../extensions/pidash/browser-ops.js";
import { markBrowserDispatch } from "../../../extensions/shared/live-ctx.js";
import { mintRemoteMachineToken, type RemoteMachineRecord } from "../../../extensions/shared/remote-machines.js";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { startPidashServer, type PidashServerHandle } from "../../../scripts/pidash-server.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function makeMachine(alias = "gpu-1", enabled = true): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias,
    host: "10.0.0.42",
    port: 22,
    user: "worker",
    backend: "podman",
    maxPeers: 4,
    enabled,
    tokenHash,
    verifySourceIp: false,
    createdAt: new Date().toISOString(),
  };
}

function waitMessage(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 5_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      let parsed: any;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before expected message"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
    };
    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

async function openSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return ws;
}

async function openClientSocket(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  const welcomeP = waitMessage(ws, (m) => m.type === "welcome");
  await welcomeP;
  return ws;
}

describe("unified settings mutation authority (#1941)", () => {
  const servers: PiWsServerHandle[] = [];
  const pidashServers: PidashServerHandle[] = [];
  const sockets: WebSocket[] = [];
  let projectDir: string;
  let globalDir: string;
  let prevSubagentChild: string | undefined;
  let prevSupervisedPeer: string | undefined;

  beforeEach(() => {
    prevSubagentChild = process.env.PI_SUBAGENT_CHILD;
    prevSupervisedPeer = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    clearSettingsAuthReplayCacheForTests();
    projectDir = makeTempDir("settings-auth-proj-");
    execFileSync("git", ["init", "-q", projectDir], { env: isolatedGitEnv() });
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("settings-auth-global-");
    setGlobalSettingsPath(join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(async () => {
    for (const ws of sockets.splice(0)) {
      try {
        ws.close();
      } catch {}
    }
    for (const p of pidashServers.splice(0)) {
      await p.stop();
    }
    for (const s of servers.splice(0)) {
      await s.stop();
    }
    setGlobalSettingsPath(null);
    clearSettingsCache();
    clearSettingsAuthReplayCacheForTests();
    if (prevSubagentChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSubagentChild;
    if (prevSupervisedPeer === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevSupervisedPeer;
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(globalDir, { recursive: true, force: true });
  });

  async function startHubWithMachines(initial: RemoteMachineRecord[], secret = "test-settings-secret-01") {
    let machines = [...initial];
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath: null,
      comsQueuePath: null,
      settingsAuthSecret: secret,
      machinesOptions: {
        isEnabled: () => true,
        loadMachines: () => machines,
        saveMachines: (next) => {
          machines = next;
          return { ok: true };
        },
        provisionMachineFn: async (_m, hubWsUrl) => ({
          ok: true,
          remoteSettingsPath: "/home/worker/.pi/pi-config-settings.json",
          hubWsUrl,
        }),
      },
    });
    servers.push(server);
    return { server, getMachines: () => machines, secret };
  }

  for (const [method, params] of [
    ["machines.set_enabled", { alias: "gpu-1", enabled: false }],
    ["machines.add", { alias: "gpu-rogue", host: "10.0.0.99", user: "worker", backend: "podman" }],
    ["machines.remove", { alias: "gpu-1" }],
    ["machines.rotate_token", { alias: "gpu-1" }],
    ["machines.sync", { alias: "gpu-1" }],
  ] as const) {
    it(`rejects unauthenticated loopback /ws/client ${method} with forbidden`, async () => {
      const initial = makeMachine("gpu-1", true);
      const { server, getMachines } = await startHubWithMachines([initial]);

      const ws = await openClientSocket(`ws://127.0.0.1:${server.port}/ws/client`);
      sockets.push(ws);

      const resP = waitMessage(ws, (m) => m.type === "rpc.response" && m.msgId === "unauth-1");
      ws.send(JSON.stringify({ type: "rpc.request", msgId: "unauth-1", domain: "machines", method, params }));
      const res = await resP;

      assert.equal(res.ok, false);
      assert.equal(res.error?.code, "forbidden");
      assert.deepEqual(getMachines(), [initial]);
    });
  }

  it("rejects unauthenticated loopback /ws/client runtime.command settings-set with forbidden", async () => {
    const { server } = await startHubWithMachines([]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const peerWelcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "sess-target",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await peerWelcomeP;
    peerWs.send(JSON.stringify({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "sess-target",
      payload: { type: "register", sessionId: "sess-target", pid: process.pid, cwd: projectDir, active: true },
      ts: new Date().toISOString(),
    }));

    const clientWs = await openClientSocket(`ws://127.0.0.1:${server.port}/ws/client`);
    sockets.push(clientWs);

    const resP = waitMessage(clientWs, (m) => m.type === "rpc.response" && m.msgId === "rogue-set");
    clientWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "rogue-set",
      domain: "runtime",
      method: "command",
      targetSessionId: "sess-target",
      params: { sessionId: "sess-target", command: "settings-set", scope: "global", key: "dco", value: true },
    }));
    const res = await resP;

    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
  });

  it("rejects unauthenticated loopback /ws/peer machines.set_enabled with forbidden", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, getMachines } = await startHubWithMachines([initial]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const welcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "rogue-peer",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await welcomeP;

    const resP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "peer-unauth");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "peer-unauth",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: false },
    }));
    const res = await resP;

    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
    assert.equal(getMachines()[0]?.enabled, true);
  });

  it("rejects supervised peer machines.set_enabled even with valid HMAC proof", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, getMachines, secret } = await startHubWithMachines([initial]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const welcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "sup-peer-1",
      project: "proj",
      cwd: projectDir,
      supervised: true,
    }));
    await welcomeP;

    const proofToken = mintSettingsRpcAuth({
      channel: "interactive_tui",
      action: "machines.set_enabled",
      secret,
    });
    const resP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "sup-1");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "sup-1",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: false, _settingsAuth: proofToken },
    }));
    const res = await resP;

    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
    assert.equal(getMachines()[0]?.enabled, true);
  });

  it("rejects replayed settings RPC proof with forbidden", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, secret } = await startHubWithMachines([initial]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const welcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "tui-peer-replay",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await welcomeP;

    const proofToken = mintSettingsRpcAuth({
      channel: "interactive_tui",
      action: "machines.set_enabled",
      secret,
    });

    const firstP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "rep-1");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "rep-1",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: false, _settingsAuth: proofToken },
    }));
    const first = await firstP;
    assert.equal(first.ok, true);

    const secondP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "rep-2");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "rep-2",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: true, _settingsAuth: proofToken },
    }));
    const second = await secondP;
    assert.equal(second.ok, false);
    assert.equal(second.error?.code, "forbidden");
  });

  it("rejects wrong-action settings RPC proof with forbidden", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, secret } = await startHubWithMachines([initial]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const welcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "tui-peer-action",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await welcomeP;

    const wrongActionProof = mintSettingsRpcAuth({
      channel: "interactive_tui",
      action: "machines.set_enabled",
      secret,
    });

    const resP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "wrong-act");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "wrong-act",
      domain: "machines",
      method: "machines.remove",
      params: { alias: "gpu-1", _settingsAuth: wrongActionProof },
    }));
    const res = await resP;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
  });

  it("allows read-only machines.list on loopback /ws/client without settings proof", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server } = await startHubWithMachines([initial]);

    const ws = await openClientSocket(`ws://127.0.0.1:${server.port}/ws/client`);
    sockets.push(ws);

    const resP = waitMessage(ws, (m) => m.type === "rpc.response" && m.msgId === "list-ok");
    ws.send(JSON.stringify({ type: "rpc.request", msgId: "list-ok", domain: "machines", method: "machines.list", params: {} }));
    const res = await resP;

    assert.equal(res.ok, true);
    assert.equal(res.result?.machines?.length, 1);
    assert.equal(res.result?.machines?.[0]?.alias, "gpu-1");
    assert.equal("tokenHash" in res.result.machines[0], false);
  });

  it("rejects forged plain-object proof in mutateSetting with forbidden", () => {
    const forged = { channel: "interactive_tui", source: "forged" } as unknown as SettingsMutationProof;
    const res = mutateSetting(forged, projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects mutateSetting inside headless subagent session with forbidden", () => {
    const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, "test", {});
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    process.env.PI_SUBAGENT_CHILD = "1";
    const res = mutateSetting(auth.proof, projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects mutateSetting inside supervised peer session with forbidden", () => {
    const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, "test", {});
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const res = mutateSetting(auth.proof, projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects browser-dispatched context in authorizeInteractiveTuiSettingsMutation", () => {
    const ctx = { hasUI: true, mode: "tui" };
    markBrowserDispatch(ctx);
    const auth = authorizeInteractiveTuiSettingsMutation(ctx, "settings-tui");
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects missing proof in applySetting", () => {
    const res = applySetting(projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    assert.match(res.error ?? "", /forbidden|proof/i);
  });

  it("persists setting through mutateSetting with authorized interactive TUI proof", () => {
    const auth = authorizeInteractiveTuiSettingsMutation({ hasUI: true, mode: "tui" }, "settings-tui");
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = mutateSetting(auth.proof, projectDir, "project", "dco", true);
    assert.equal(res.ok, true);
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "dco"), true);
  });

  it("persists setting through mutateSettingsTransaction with approved settings_set proof", () => {
    const auth = authorizeSettingsSetToolMutation({ hasUI: true, mode: "tui" }, { approved: true }, "settings_set");
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = mutateSettingsTransaction(auth.proof, projectDir, "project", [{ key: "dco", value: true }]);
    assert.equal(res.ok, true);
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "dco"), true);
  });

  it("persists setting through applySetting with authorized PiDash browser proof", () => {
    const token = mintSettingsRpcAuth({
      channel: "pidash_browser_ui",
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      secret: "pidash-browser-test-secret", // pragma: allowlist secret — fake fixture
    });
    const auth = authorizePidashBrowserSettingsMutation({
      proofToken: token,
      secret: "pidash-browser-test-secret", // pragma: allowlist secret — fake fixture
    });
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = applySetting(projectDir, "project", "dco", true, { proof: auth.proof });
    assert.equal(res.ok, true);
    const saved = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(saved.dco, true);
  });

  it("forwards authorized PiDash browser settings-set through pidash-server to pi-ws-server", async () => {
    const secret = "pidash-e2e-shared-secret"; // pragma: allowlist secret — fake fixture
    const { server } = await startHubWithMachines([], secret);
    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${server.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
      enableDebugLogFile: false,
      settingsAuthSecret: secret,
    });
    pidashServers.push(pidash);
    await pidash.waitForHubReady();

    const receivedCommands: any[] = [];
    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const peerWelcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "sess-pidash-e2e",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await peerWelcomeP;
    peerWs.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type === "rpc.request" && msg.domain === "runtime" && msg.method === "peer.message") {
        receivedCommands.push(msg.params?.message);
        peerWs.send(JSON.stringify({ type: "rpc.response", msgId: msg.msgId, ok: true, result: { ok: true } }));
      }
    });
    peerWs.send(JSON.stringify({
      type: "event",
      domain: "runtime",
      event: "pi.frame",
      sessionId: "sess-pidash-e2e",
      payload: { type: "register", sessionId: "sess-pidash-e2e", pid: process.pid, cwd: projectDir, active: true },
      ts: new Date().toISOString(),
    }));

    // Wait for pidash-server mirror to observe the registered session.
    const deadline = Date.now() + 3_000;
    while (!pidash.piClients.has("sess-pidash-e2e") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pidash.piClients.has("sess-pidash-e2e"));

    const browserWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    sockets.push(browserWs);
    browserWs.send(JSON.stringify({ type: "watch", sessionId: "sess-pidash-e2e" }));
    await waitMessage(browserWs, (m) => m.type === "session_snapshot");

    browserWs.send(JSON.stringify({
      type: "pidash-command",
      sessionId: "sess-pidash-e2e",
      command: "settings-set",
      scope: "project",
      key: "dco",
      value: true,
    }));

    const cmdDeadline = Date.now() + 3_000;
    while (receivedCommands.length === 0 && Date.now() < cmdDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(receivedCommands.length, 1);
    assert.equal(receivedCommands[0]?.command, "settings-set");
    const peerAuth = authorizePidashBrowserSettingsMutation({
      proofToken: receivedCommands[0]?._settingsAuth,
      secret,
      replayScope: "pidash-peer-e2e-test",
    });
    assert.equal(peerAuth.ok, true);
  });
});
