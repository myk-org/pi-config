/**
 * Focused single-behavior security tests for the Unified Settings Mutation Authority (#1941).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { WebSocket } from "ws";
import { addDangerousAllowlistEntry } from "../../../extensions/orchestrator/bash-policy.js";
import { addOutsideCwdAllowlistEntry } from "../../../extensions/orchestrator/cwd-boundary.js";
import {
  bindSettingsAuthorityWriters,
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
  authorizeInteractiveConfirmAllowlistMutation,
  authorizeInteractiveTuiSettingsMutation,
  authorizePidashBrowserSettingsMutation,
  authorizeSettingsSetToolMutation,
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  clearSettingsAuthReplayCacheForTests,
  mintSettingsRpcAuth,
  mutateSetting,
  mutateSettingsTransaction,
  setSettingsAuthSecretPathForTests,
  verifySettingsRpcAuth,
  writeAuthorizedSettingsFile,
  type SettingsMutationProof,
} from "../../../extensions/orchestrator/settings-authority.js";
import { applySetting } from "../../../extensions/pidash/browser-ops.js";
import { registerPidash } from "../../../extensions/pidash/pidash.js";
import { markBrowserDispatch } from "../../../extensions/shared/live-ctx.js";
import { mintRemoteMachineToken, type RemoteMachineRecord } from "../../../extensions/shared/remote-machines.js";
import { publishWsHubClient, resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { createWsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { startPidashServer, type PidashServerHandle } from "../../../scripts/pidash-server.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
import { testPidashBrowserProof, testTuiSettingsProof } from "../helpers/settings-auth.js";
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

function waitMessage(ws: WebSocket, predicate: (msg: any) => boolean, timeoutMs = 15_000): Promise<any> {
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

async function openSocket(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(url, headers ? { headers } : undefined);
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

async function fetchUiSessionCookie(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: "/", method: "GET", headers: { Host: `127.0.0.1:${port}` } },
      (res) => {
        res.resume();
        const setCookie = res.headers["set-cookie"];
        const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
        const match = list.map((c) => c.split(";")[0]?.trim() ?? "").find((c) => c.startsWith("pidash_ui_session="));
        if (!match) {
          reject(new Error("GET / did not issue pidash_ui_session cookie"));
          return;
        }
        resolve(match);
      },
    );
    req.on("error", reject);
    req.end();
  });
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
    setSettingsAuthSecretPathForTests(null);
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
    setSettingsAuthSecretPathForTests(null);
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

  async function startHubWithMachines(initial: RemoteMachineRecord[], secret = "test-settings-fixture-01") { // pragma: allowlist secret — fake fixture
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
        rexHostRegistrySync: false,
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

  async function registerLivePeerOnHub(server: PiWsServerHandle, sessionId: string) {
    const receivedCommands: any[] = [];
    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const peerWelcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId,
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
      sessionId,
      payload: { type: "register", sessionId, pid: process.pid, cwd: projectDir, active: true },
      ts: new Date().toISOString(),
    }));
    return { peerWs, receivedCommands };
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
    await registerLivePeerOnHub(server, "sess-target");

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

    const proofToken = mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
      action: "machines.set_enabled",
      binding: buildSettingsRpcSessionBinding("sup-peer-1"),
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

    const proofToken = mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
      action: "machines.set_enabled",
      binding: buildSettingsRpcSessionBinding("tui-peer-replay"),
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

    const wrongActionProof = mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
      action: "machines.set_enabled",
      binding: buildSettingsRpcSessionBinding("tui-peer-action"),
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

  it("rejects /ws/client machines.set_enabled even with valid HMAC proof", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, getMachines, secret } = await startHubWithMachines([initial]);

    const clientWs = await openClientSocket(`ws://127.0.0.1:${server.port}/ws/client`);
    sockets.push(clientWs);

    const browserProofToken = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: "machines.set_enabled",
      binding: buildSettingsRpcSessionBinding("any"),
      secret,
    });
    const resP = waitMessage(clientWs, (m) => m.type === "rpc.response" && m.msgId === "client-hmac");
    clientWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "client-hmac",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: false, _settingsAuth: browserProofToken },
    }));
    const res = await resP;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
    assert.equal(getMachines()[0]?.enabled, true);
  });

  it("rejects /ws/peer machines.set_enabled when proof session binding mismatches caller", async () => {
    const initial = makeMachine("gpu-1", true);
    const { server, getMachines, secret } = await startHubWithMachines([initial]);

    const peerWs = await openSocket(`ws://127.0.0.1:${server.port}/ws/peer`);
    sockets.push(peerWs);
    const welcomeP = waitMessage(peerWs, (m) => m.type === "welcome");
    peerWs.send(JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      role: "peer",
      sessionId: "tui-peer-actual",
      project: "proj",
      cwd: projectDir,
      supervised: false,
    }));
    await welcomeP;

    const otherSessionProof = mintSettingsRpcAuth(testTuiSettingsProof("coms-machines"), {
      action: "machines.set_enabled",
      binding: buildSettingsRpcSessionBinding("tui-peer-other"),
      secret,
    });
    const resP = waitMessage(peerWs, (m) => m.type === "rpc.response" && m.msgId === "wrong-sid");
    peerWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "wrong-sid",
      domain: "machines",
      method: "machines.set_enabled",
      params: { alias: "gpu-1", enabled: false, _settingsAuth: otherSessionProof },
    }));
    const res = await resP;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
    assert.equal(getMachines()[0]?.enabled, true);
  });

  it("rejects redirected settings-set proof bound to a different setting key", async () => {
    const { server, secret } = await startHubWithMachines([]);
    await registerLivePeerOnHub(server, "sess-key-bind");

    const clientWs = await openClientSocket(`ws://127.0.0.1:${server.port}/ws/client`);
    sockets.push(clientWs);

    const proofForDco = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding: buildSettingsRpcTargetBinding("sess-key-bind", "project", "dco"),
      secret,
    });
    const resP = waitMessage(clientWs, (m) => m.type === "rpc.response" && m.msgId === "redir-key");
    clientWs.send(JSON.stringify({
      type: "rpc.request",
      msgId: "redir-key",
      domain: "runtime",
      method: "command",
      targetSessionId: "sess-key-bind",
      params: {
        sessionId: "sess-key-bind",
        command: "settings-set",
        scope: "global",
        key: "remote_machines",
        value: [],
        _settingsAuth: proofForDco,
      },
    }));
    const res = await resP;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "forbidden");
  });

  it("rejects blank binding in verifySettingsRpcAuth", () => {
    const secret = "verify-blank-binding-fixture"; // pragma: allowlist secret — fake fixture
    const token = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding: buildSettingsRpcTargetBinding("sess-1", "project", "dco"),
      secret,
    });
    const res = verifySettingsRpcAuth(token, {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding: "   ",
      allowedChannels: ["pidash_browser_ui"],
      secret,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /binding/i);
  });

  it("rejects tampered HMAC signature in verifySettingsRpcAuth", () => {
    const secret = "verify-tampered-sig-fixture"; // pragma: allowlist secret — fake fixture
    const binding = buildSettingsRpcTargetBinding("sess-1", "project", "dco");
    const token = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding,
      secret,
    });
    const parts = token.split(".");
    const sig = parts[4]!;
    const flipped = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
    const tampered = [...parts.slice(0, 4), flipped].join(".");

    const res = verifySettingsRpcAuth(tampered, {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding,
      allowedChannels: ["pidash_browser_ui"],
      secret,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /signature/i);
  });

  it("rejects expired timestamp in verifySettingsRpcAuth", () => {
    const secret = "verify-expired-ts-fixture"; // pragma: allowlist secret — fake fixture
    const binding = buildSettingsRpcTargetBinding("sess-1", "project", "dco");
    const issuedAt = 1_700_000_000_000;
    const token = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding,
      secret,
      now: issuedAt,
    });

    const res = verifySettingsRpcAuth(token, {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding,
      allowedChannels: ["pidash_browser_ui"],
      secret,
      now: issuedAt + 120_000,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /expired/i);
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

  it("seals bindSettingsAuthorityWriters after initial module load", () => {
    assert.throws(() => bindSettingsAuthorityWriters(), /already bound/i);
  });

  it("rejects forged plain-object proof in mutateSetting with forbidden", () => {
    const forged = { channel: "interactive_tui", source: "forged" } as unknown as SettingsMutationProof;
    const res = mutateSetting(forged, projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects forged proof in writeAuthorizedSettingsFile", () => {
    const forged = { channel: "interactive_tui", source: "forged" } as unknown as SettingsMutationProof;
    assert.throws(
      () => writeAuthorizedSettingsFile(forged, join(projectDir, ".pi", "pi-config-settings.json"), { dco: true }),
      /forbidden/i,
    );
  });

  it("rejects forged proof in mintSettingsRpcAuth", () => {
    const forged = { channel: "interactive_tui", source: "forged" } as unknown as SettingsMutationProof;
    assert.throws(
      () => mintSettingsRpcAuth(forged, { action: "machines.set_enabled", binding: "session:s1" }),
      /forbidden/i,
    );
  });

  it("rejects allowlist proof channel in mintSettingsRpcAuth", () => {
    const allowAuth = authorizeInteractiveConfirmAllowlistMutation("test-allowlist", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: true,
    });
    assert.equal(allowAuth.ok, true);
    if (!allowAuth.ok) return;
    assert.throws(
      () => mintSettingsRpcAuth(allowAuth.proof, { action: "machines.set_enabled", binding: "session:s1" }),
      /forbidden/i,
    );
  });

  it("rejects mutateSetting inside headless subagent session with forbidden", () => {
    const proof = testTuiSettingsProof("test");
    process.env.PI_SUBAGENT_CHILD = "1";
    const res = mutateSetting(proof, projectDir, "project", "dco", true);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects mutateSetting inside supervised peer session with forbidden", () => {
    const proof = testTuiSettingsProof("test");
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    const res = mutateSetting(proof, projectDir, "project", "dco", true);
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

  it("rejects non-matching user selection in authorizeSettingsSetToolMutation", () => {
    const auth = authorizeSettingsSetToolMutation(
      { hasUI: true, mode: "tui" },
      { choice: "Deny", approveChoice: "Approve" },
      "settings_set",
    );
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects headless subagent in authorizeInteractiveConfirmAllowlistMutation", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("bash-policy", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: true,
      env: { PI_SUBAGENT_CHILD: "1" },
    });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects non-TUI ctx in authorizeInteractiveConfirmAllowlistMutation", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("bash-policy", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: true,
      ctx: { hasUI: true, mode: "rpc" },
    });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects unconfirmed request in authorizeInteractiveConfirmAllowlistMutation", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("bash-policy", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: false,
    });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects non-allowlist key in authorizeInteractiveConfirmAllowlistMutation", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("bash-policy", {
      allowedKey: "remote_machines" as any,
      confirmed: true,
    });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.reason, "forbidden");
  });

  it("rejects allowlist proof when mutating an unrelated setting key", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("bash-policy", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: true,
    });
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = mutateSetting(auth.proof, projectDir, "global", "remote_machines", []);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "forbidden");
  });

  it("rejects addDangerousAllowlistEntry inside headless subagent session", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const res = addDangerousAllowlistEntry(projectDir, "sudo reboot", "project");
    assert.equal(res.ok, false);
  });

  it("rejects addOutsideCwdAllowlistEntry inside headless subagent session", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const res = addOutsideCwdAllowlistEntry(projectDir, "outside_cwd_allowlist", "/tmp/outside-dir");
    assert.equal(res.ok, false);
  });

  it("persists dangerous allowlist entry through unified authority when authorized", () => {
    const res = addDangerousAllowlistEntry(projectDir, "sudo reboot", "project");
    assert.equal(res.ok, true);
    const saved = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.ok(saved.dangerous_command_allowlist.includes("sudo reboot"));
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
    const auth = authorizeSettingsSetToolMutation(
      { hasUI: true, mode: "tui" },
      { choice: "Approve", approveChoice: "Approve" },
      "settings_set",
    );
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = mutateSettingsTransaction(auth.proof, projectDir, "project", [{ key: "dco", value: true }]);
    assert.equal(res.ok, true);
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "dco"), true);
  });

  it("rejects mutateSettingsTransaction when pairedModelKey is outside proof allowedKeys", () => {
    const auth = authorizeInteractiveConfirmAllowlistMutation("allowlist-test", {
      allowedKey: "dangerous_command_allowlist",
      confirmed: true,
      ctx: { hasUI: true, mode: "tui" },
    });
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = mutateSettingsTransaction(auth.proof, projectDir, "project", [
      {
        key: "dangerous_command_allowlist",
        value: ["echo ok"],
        pairedModelKey: "decision_model_id",
      },
    ]);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "forbidden");
      assert.match(res.error ?? "", /decision_model_id/);
    }
    assert.equal(existsSync(join(projectDir, ".pi", "pi-config-settings.json")), false);
  });

  it("persists setting through applySetting with authorized PiDash browser proof", () => {
    const binding = buildSettingsRpcTargetBinding("sess-unit", "project", "dco");
    const token = mintSettingsRpcAuth(testPidashBrowserProof(), {
      action: SETTINGS_RPC_ACTION_RUNTIME_SETTINGS_SET,
      binding,
      secret: "pidash-browser-test-fixture", // pragma: allowlist secret — fake fixture
    });
    const auth = authorizePidashBrowserSettingsMutation({
      proofToken: token,
      binding,
      secret: "pidash-browser-test-fixture", // pragma: allowlist secret — fake fixture
    });
    assert.equal(auth.ok, true);
    if (!auth.ok) return;

    const res = applySetting(projectDir, "project", "dco", true, { proof: auth.proof });
    assert.equal(res.ok, true);
    const saved = JSON.parse(readFileSync(join(projectDir, ".pi", "pi-config-settings.json"), "utf8"));
    assert.equal(saved.dco, true);
  });

  it("rejects raw loopback /ws/browser settings-set without Origin or UI session cookie", async () => {
    const secret = "pidash-raw-ws-test-fixture"; // pragma: allowlist secret — fake fixture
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

    const { receivedCommands } = await registerLivePeerOnHub(server, "sess-pidash-raw");
    const deadline = Date.now() + 10_000;
    while (!pidash.piClients.has("sess-pidash-raw") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pidash.piClients.has("sess-pidash-raw"));

    const rawWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`);
    sockets.push(rawWs);
    rawWs.send(JSON.stringify({ type: "watch", sessionId: "sess-pidash-raw" }));
    await waitMessage(rawWs, (m) => m.type === "session_snapshot");

    const errP = waitMessage(rawWs, (m) => m.type === "settings-error");
    rawWs.send(JSON.stringify({
      type: "pidash-command",
      sessionId: "sess-pidash-raw",
      command: "settings-set",
      scope: "global",
      key: "dco",
      value: true,
    }));
    const errMsg = await errP;
    assert.match(errMsg.error ?? "", /forbidden/i);
    assert.equal(receivedCommands.length, 0);
  });

  it("rejects /ws/browser settings-set with Origin header when pidash_ui_session cookie is missing", async () => {
    const secret = "pidash-nocookie-test-fixture"; // pragma: allowlist secret — fake fixture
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

    const { receivedCommands } = await registerLivePeerOnHub(server, "sess-pidash-nocookie");
    const deadline = Date.now() + 10_000;
    while (!pidash.piClients.has("sess-pidash-nocookie") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pidash.piClients.has("sess-pidash-nocookie"));

    const spoofedWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`, {
      Host: `127.0.0.1:${pidash.port}`,
      Origin: `http://127.0.0.1:${pidash.port}`,
    });
    sockets.push(spoofedWs);
    spoofedWs.send(JSON.stringify({ type: "watch", sessionId: "sess-pidash-nocookie" }));
    await waitMessage(spoofedWs, (m) => m.type === "session_snapshot");

    const errP = waitMessage(spoofedWs, (m) => m.type === "settings-error");
    spoofedWs.send(JSON.stringify({
      type: "pidash-command",
      sessionId: "sess-pidash-nocookie",
      command: "settings-set",
      scope: "global",
      key: "dco",
      value: true,
    }));
    const errMsg = await errP;
    assert.match(errMsg.error ?? "", /forbidden/i);
    assert.equal(receivedCommands.length, 0);
  });

  it("returns settings-error cleanly when pidash-server fails to mint settings auth proof", async () => {
    const { server } = await startHubWithMachines([], "hub-secret-fixture"); // pragma: allowlist secret — fake fixture
    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${server.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
      enableDebugLogFile: false,
      settingsAuthSecret: "",
    });
    pidashServers.push(pidash);
    await pidash.waitForHubReady();

    await registerLivePeerOnHub(server, "sess-pidash-mint-err");
    const deadline = Date.now() + 10_000;
    while (!pidash.piClients.has("sess-pidash-mint-err") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pidash.piClients.has("sess-pidash-mint-err"));

    const cookie = await fetchUiSessionCookie(pidash.port);
    const browserWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`, {
      Host: `127.0.0.1:${pidash.port}`,
      Origin: `http://127.0.0.1:${pidash.port}`,
      Cookie: cookie,
    });
    sockets.push(browserWs);
    browserWs.send(JSON.stringify({ type: "watch", sessionId: "sess-pidash-mint-err" }));
    await waitMessage(browserWs, (m) => m.type === "session_snapshot");

    const errP = waitMessage(browserWs, (m) => m.type === "settings-error");
    browserWs.send(JSON.stringify({
      type: "pidash-command",
      sessionId: "sess-pidash-mint-err",
      command: "settings-set",
      scope: "project",
      key: "dco",
      value: true,
    }));
    const errMsg = await errP;
    assert.match(errMsg.error ?? "", /authorize/i);
  });

  it("forwards authorized PiDash browser settings-set through pidash-server to pi-ws-server", async () => {
    const secret = "pidash-e2e-shared-fixture"; // pragma: allowlist secret — fake fixture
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

    const { receivedCommands } = await registerLivePeerOnHub(server, "sess-pidash-e2e");
    const deadline = Date.now() + 10_000;
    while (!pidash.piClients.has("sess-pidash-e2e") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(pidash.piClients.has("sess-pidash-e2e"));

    const cookie = await fetchUiSessionCookie(pidash.port);
    const browserWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`, {
      Host: `127.0.0.1:${pidash.port}`,
      Origin: `http://127.0.0.1:${pidash.port}`,
      Cookie: cookie,
    });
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

    const cmdDeadline = Date.now() + 10_000;
    while (receivedCommands.length === 0 && Date.now() < cmdDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(receivedCommands.length, 1);
    assert.equal(receivedCommands[0]?.command, "settings-set");
    const peerAuth = authorizePidashBrowserSettingsMutation({
      proofToken: receivedCommands[0]?._settingsAuth,
      binding: buildSettingsRpcTargetBinding("sess-pidash-e2e", "project", "dco"),
      secret,
      replayScope: "pidash-peer-e2e-test",
    });
    assert.equal(peerAuth.ok, true);
  });

  it("persists pidash settings-set when peer shares canonical hub UUID session", async () => {
    const keyPath = join(globalDir, "test-approval-hmac.key");
    setSettingsAuthSecretPathForTests(keyPath);

    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      tokenStorePath: null,
      comsQueuePath: null,
    });
    servers.push(server);

    const pidash = await startPidashServer({
      port: 0,
      bind: "127.0.0.1",
      piWsUrl: `ws://127.0.0.1:${server.port}/ws/client`,
      enableDiscord: false,
      registerSignalHandlers: false,
      enableDebugLogFile: false,
    });
    pidashServers.push(pidash);
    await pidash.waitForHubReady();

    const canonicalSid = "sess-shared-uuid-1941";
    const sharedClient = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: { sessionId: canonicalSid, project: "proj", cwd: projectDir, capabilities: ["session"] },
      reconnect: false,
    });
    const unpub = publishWsHubClient(() => sharedClient, canonicalSid);
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const fakePi: any = {
      on: (name: string, fn: (...args: any[]) => any) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      events: { on: () => () => {}, emit: () => {} },
    };

    try {
      const welcomed = new Promise<void>((resolve) => {
        sharedClient.onWelcome(() => resolve());
      });
      sharedClient.connect();
      await welcomed;

      registerPidash(fakePi, {
        probeHealthFn: async () => true,
        fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
        fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
        periodicStatusTickMs: 60_000,
      });

      const ctx: any = {
        cwd: projectDir,
        hasUI: true,
        mode: "tui",
        isIdle: () => true,
        model: { id: "gemini-4-neon", name: "Gemini 4 Neon", contextWindow: 128_000, reasoning: true },
        sessionManager: {
          getSessionId: () => canonicalSid,
          getSessionFile: () => "",
          getEntries: () => [],
          getLeafId: () => null,
          getEntryCount: () => 0,
        },
        ui: { notify() {}, setStatus() {}, setWidget() {}, setTheme: () => ({ success: true }), setTitle() {} },
      };
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, ctx);
      }

      const deadline = Date.now() + 10_000;
      while (!pidash.piClients.has(canonicalSid) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(pidash.piClients.has(canonicalSid));

      const cookie = await fetchUiSessionCookie(pidash.port);
      const browserWs = await openSocket(`ws://127.0.0.1:${pidash.port}/ws/browser`, {
        Host: `127.0.0.1:${pidash.port}`,
        Origin: `http://127.0.0.1:${pidash.port}`,
        Cookie: cookie,
      });
      sockets.push(browserWs);
      browserWs.send(JSON.stringify({ type: "watch", sessionId: canonicalSid }));
      await waitMessage(browserWs, (m) => m.type === "session_snapshot");

      const dataP = waitMessage(browserWs, (m) => m.type === "settings-data" || m.type === "settings-error");
      browserWs.send(JSON.stringify({
        type: "pidash-command",
        sessionId: canonicalSid,
        command: "settings-set",
        scope: "project",
        key: "dco",
        value: true,
      }));
      const reply = await dataP;
      assert.equal(reply.type, "settings-data");

      clearSettingsCache();
      assert.equal(getSetting(projectDir, "dco"), true);
    } finally {
      for (const fn of handlers.get("session_shutdown") ?? []) {
        try { await fn({}, {}); } catch {}
      }
      unpub();
      sharedClient.close();
      resetSessionBridge({ all: true });
    }
  });
});
