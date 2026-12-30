/** Sessions and subagents on another machine than the hub, without a network (#2378). */
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { createComsHandler, createConfirmHandler } from "../../../scripts/ws-hub/coms-handler.ts";
import { createWsHub } from "../../../scripts/ws-hub/hub.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import { createRuntimeHandler } from "../../../scripts/ws-hub/runtime-handler.ts";
import { createSessionsHandler } from "../../../scripts/ws-hub/sessions-handler.ts";
import {
  authorizePidashBrowserSettingsMutation,
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  mintSettingsRpcAuth,
} from "../../../extensions/orchestrator/settings-authority.js";
import { remotePeerRecords } from "../../../extensions/coms/coms-peers.ts";
import { mintRemoteMachineToken, resolveHubProbeUrlForRemote, type RemoteMachineRecord } from "../../../extensions/shared/remote-machines.ts";
import { isOwnSession, isPeerGone } from "../../../scripts/coms-peer-supervisor.mjs";
import { mintHostPiWsPeerToken, resolveHostPiWsTarget, revokeHostPiWsPeerToken, settingsWithoutHubTokens } from "../../../scripts/podman-peer-image.mjs";
import { CALLER_ADDRESS, HUB_PORT, fakeSocket, settle, startHubWithoutPort, stubHttpRequests } from "../helpers/hub-without-port.js";
import { stubFileSystem } from "../helpers/stub-file-system.js";
import { testPidashBrowserProof, testTuiSettingsProof } from "../helpers/settings-auth.js";

const rpc = (msgId: string, domain: string, method: string, params = {}, extra = {}) => ({ type: "rpc.request", msgId, domain, method, params, ...extra });

describe("a session of a connected machine", () => {
  it("recognizes the peer that it started when the peer joins; other peers do not see the start id", async (t) => {
    stubFileSystem(t);
    const hub = createWsHub();
    hub.registerHandler(createComsHandler({ hub, queueStorePath: null, isPidAlive: () => true, isSupervisorAlive: () => true }));
    const join = (sessionId: string, tokenId: string, supervised: boolean, extra = {}, remoteCaller = true) => {
      const peer = fakeSocket();
      const token = { tokenId, role: "peer" as const, label: tokenId, remote: true, createdAt: "2026-01-01T00:00:00Z", ...extra };
      hub.attachPeerSocket(peer.socket, { remoteCaller, isLoopback: false, token, remoteMachine: null });
      peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", hostname: "desk", supervised });
      return peer;
    };
    const session = join("main", "static-hub-token", false);
    const other = join("other", "tok_1", true);
    const podmanPeer = join("podman", "tok_3", true, { remote: undefined, originMachine: "desk" }, false);
    const started = join("started", "tok_2", true);
    started.receive(rpc("register", "coms", "register", { name: "worker", project: "demo", instance_id: "start-1" }));
    await settle();

    const seen = (peer: typeof session) => peer.sent.find((msg) => msg.event === "coms.peer.joined")?.payload.peer;
    assert.equal(seen(session)?.instance_id, "start-1");
    for (const peer of [other, podmanPeer]) {
      assert.equal(seen(peer)?.name, "worker");
      assert.equal(seen(peer)?.instance_id, undefined);
    }
    hub.close();
  });
});

describe("the rights of a connected machine", () => {
  const HUB_TOKEN = "pihub_static_2378"; // pragma: allowlist secret
  /** No process of this machine has it. */
  const FOREIGN_PID = 2 ** 30;

  function machine(host = CALLER_ADDRESS) {
    const { plaintextToken, tokenHash } = mintRemoteMachineToken();
    const record: RemoteMachineRecord = {
      alias: "build-host", host, port: 22, user: "dev", backend: "podman", maxPeers: 4, enabled: true, tokenHash,
      identityFile: "/home/dev/.ssh/key", createdAt: "2026-01-01T00:00:00Z",
    };
    return { token: plaintextToken, record };
  }

  async function start(t: any, host?: string) {
    const { token: machineToken, record } = machine(host);
    return { ...(await startHubWithoutPort(t, { hubToken: HUB_TOKEN, machines: [record] })), machineToken };
  }

  it("reads sessions, peers and agents, stops peers and reloads, but opens no client route", async (t) => {
    const { hub, call, open, connect, machineToken } = await start(t);
    await connect(HUB_TOKEN, "reader");
    for (const token of [HUB_TOKEN, machineToken]) {
      for (const list of ["sessions", "peers"]) {
        const { body } = await call("GET", `/api/${list}`, token);
        assert.deepEqual(body[list].map((row: any) => row.cwd), ["/home/dev/demo"], `${list} have the full path`);
      }
      assert.equal((await call("GET", "/api/agents", token)).status, 200);
      for (const route of ["/api/machines", "/api/crons", "/api/status"]) assert.ok([401, 403].includes((await call("GET", route, token)).status), route);
      assert.equal((await call("POST", "/api/coms/shutdown", token, { target: "worker" })).status, 404, "no peer with that name");
      assert.equal((await call("POST", "/api/reload", token, {})).status, 400, "no target given");
      assert.match(String(await open("/ws/client", token)), /^HTTP\/1\.1 40[13] /);
    }
    assert.equal((await call("GET", "/api/sessions", "wrong")).status, 401);
    const client = hub.tokenStore.mint({ role: "client" });
    const { body } = await call("GET", "/api/machines", client.token);
    assert.equal(body.machines[0].alias, "build-host");
    assert.equal("identityFile" in body.machines[0], false);
  });

  it("creates, lists and revokes the tokens of its peers, and nothing more", async (t) => {
    const { hub, call, machineToken } = await start(t);
    for (const token of [HUB_TOKEN, machineToken]) {
      const minted = await call("POST", "/api/tokens", token, { role: "peer", machine: "box-1" });
      assert.equal(minted.status, 201);
      assert.equal((await call("GET", "/api/tokens", token)).status, 200);
      assert.equal((await call("POST", "/api/tokens", token, { role: "client" })).status, 403);
      const client = hub.tokenStore.mint({ role: "client", label: "ui" });
      assert.equal((await call("DELETE", `/api/tokens/${client.tokenId}`, token)).status, 403);
      assert.equal((await call("DELETE", `/api/tokens/${minted.body.tokenId}`, token)).status, 200);
    }
    assert.equal((await call("GET", "/api/tokens", "")).status, 403);
  });

  for (const [title, host, byHubToken] of [
    ["in the pool", CALLER_ADDRESS, "build-host"],
    ["that the hub does not know", "198.51.100.7", "desk.example.com"],
  ] as const) {
    it(`notes which machine started a peer, whatever the peer says: a machine ${title}`, async (t) => {
      const { call, connect, machineToken } = await start(t, host);
      const origin = async (name: string, token: string) => {
        const minted = await call("POST", "/api/tokens", token, { role: "peer", machine: `box-${name}`, hostname: "desk.example.com", originMachine: "liar" });
        const peer = await connect(minted.body.token, name, { supervised: true });
        await peer.rpc("coms", "register", { name, project: "demo", originMachine: "liar" });
        for (const route of ["/api/sessions", "/api/peers", "/api/agents"]) assert.equal((await call("GET", route, minted.body.token)).status, 403, route);
        const row = async (as: string) => (await call("GET", "/api/coms/peers", as)).body.peers.find((p: any) => p.name === name);
        const full = await row(token);
        assert.equal(full.cwd, "/home/dev/demo");
        assert.notEqual((await row(minted.body.token)).cwd, full.cwd, "a peer does not see full paths");
        assert.equal(full.supervised, true);
        return full.originMachine;
      };
      assert.equal(await origin("by-hub-token", HUB_TOKEN), byHubToken);
      if (host === CALLER_ADDRESS) assert.equal(await origin("by-machine", machineToken), "build-host");
    });
  }

  it("reloads a new peer in its own session, not in the one of an earlier peer with its name", async (t) => {
    const { call, connect } = await start(t);
    const record = { cname: "again", project: "demo", sandbox: "podman", pid: FOREIGN_PID, cwd: "/w", piSessionId: "old-session" };
    await call("POST", "/api/coms/supervision", HUB_TOKEN, { record });
    const { body: minted } = await call("POST", "/api/tokens", HUB_TOKEN, { role: "peer", machine: "box-1" });
    const peer = await connect(minted.token, "again-1", { supervised: true });
    await peer.rpc("coms", "register", { name: "again", project: "demo", pi_session_id: "new-session" });
    const { records } = (await call("GET", "/api/coms/supervision", HUB_TOKEN)).body;
    assert.equal(records[0].piSessionId, "new-session");
  });

  it("gives the token of a peer none of these rights, also when its name copies one of a machine", async (t) => {
    const { hub, call } = await start(t);
    for (const remote of [undefined, true]) {
      const peer = hub.tokenStore.mint({ role: "peer", machine: "build-host", label: "machine:build-host", remote });
      for (const [method, route] of [["GET", "/api/tokens"], ["POST", "/api/tokens"], ["POST", "/api/reload"], ["POST", "/api/coms/shutdown"], ["POST", "/api/coms/slots/reserve"], ["POST", "/api/coms/supervision"]] as const) {
        const { status } = await call(method, route, peer.token, method === "POST" ? { role: "peer", name: "x" } : undefined);
        assert.ok(status === 401 || status === 403, `${method} ${route} (remote: ${remote}): ${status}`);
      }
      if (remote) assert.equal((await call("GET", "/api/sessions", peer.token)).status, 403);
    }
  });

  it("keeps a reservation although its process does not run on the machine of the hub", async (t) => {
    const { call } = await start(t);
    const reserve = (name: string) => call("POST", "/api/coms/slots/reserve", HUB_TOKEN, { name, project: "demo", ownerPid: FOREIGN_PID });
    const first = await reserve("one");
    assert.equal(first.body.allowed, true);
    assert.equal((await reserve("two")).body.activeCount, first.body.activeCount + 1);
  });

  it("lets its sessions reserve slots and reload, but not its supervised peers", async (t) => {
    const { connect, machineToken } = await start(t);
    for (const [name, token] of [["static", HUB_TOKEN], ["machine", machineToken]] as const) {
      const main = await connect(token, `main-${name}`, { capabilities: ["session", "coms"] });
      assert.equal((await main.rpc("coms", "slot.reserve", { name: `peer-${name}`, project: "demo", ownerPid: FOREIGN_PID })).allowed, true);
      assert.equal((await main.rpc("session", "reload", { sessionId: `main-${name}` })).results[0].reloaded, true);

      const worker = await connect(token, `worker-${name}`, { supervised: true, capabilities: ["session", "coms"] });
      await assert.rejects(worker.rpc("coms", "slot.reserve", { name: "x", project: "demo" }), /restricted to local interactive sessions/);
      await assert.rejects(worker.rpc("session", "reload", { sessionId: `main-${name}` }), /not authorized to reload/);
      await assert.rejects(worker.rpc("machines", "probe", { alias: "build-host" }), /not authorized|Only trusted/);
    }
  });

  it("starts local peers through the remote hub with the token of the settings, and never through a local hub", async (t) => {
    const lockfilePath = "/home/dev/.pi/pi-ws-server.lock";
    const globalSettingsPath = "/home/dev/.pi/pi-config-settings.json";
    const files: Record<string, string> = { [lockfilePath]: JSON.stringify({ pid: 1, port: HUB_PORT, bind: "127.0.0.1" }) };
    const { call, handler } = await startHubWithoutPort(t, { hubToken: HUB_TOKEN, files });
    let up = true;
    stubHttpRequests(t.mock, (req, res) => { if (!up) throw new Error("ECONNREFUSED"); handler(req, res); });
    const resolveTarget = (settings: Record<string, unknown>) => {
      files[globalSettingsPath] = JSON.stringify(settings);
      return resolveHostPiWsTarget({ env: {}, homeDir: "/home/dev", lockfilePath, globalSettingsPath });
    };

    const remote = { pi_ws_remote_url: `ws://192.0.2.1:${HUB_PORT}`, pi_ws_remote_token: HUB_TOKEN };
    const target = await resolveTarget(remote);
    assert.equal(target?.remote, true);
    const minted = await mintHostPiWsPeerToken(target, { machine: "box-1" });
    assert.ok(minted?.token);
    assert.equal(await revokeHostPiWsPeerToken(target, minted.tokenId), true);
    assert.deepEqual((await call("GET", "/api/tokens", HUB_TOKEN)).body.tokens, []);

    const local = await resolveTarget({});
    assert.equal(local?.port, HUB_PORT);
    assert.equal(local?.remote, undefined, "without a remote hub the local one is used");
    up = false;
    assert.equal(await resolveTarget(remote), null);
  });
});

describe("peers of a connected machine", () => {
  it("on a pool machine are saved and retired on the remote hub with the token of the machine", async (t) => {
    const hubToken = "pihub_static_2378"; // pragma: allowlist secret
    const { call, handler } = await startHubWithoutPort(t, { hubToken });
    stubHttpRequests(t.mock, handler);
    const localHubHttpBaseUrl = `http://192.0.2.1:${HUB_PORT}`;
    const record = { cname: "worker", project: "demo", cwd: "/w", remote: true, machine: "gpu-box", rexBlockId: "block-1" } as any;
    const { save, stop } = remotePeerRecords({ localHubHttpBaseUrl, hubToken });
    assert.equal(await save(record), true);
    assert.equal(await stop({ name: "worker", project: "demo", expectedRexBlockId: "block-1" }), true);
    const { records } = (await call("GET", "/api/coms/supervision", hubToken)).body;
    assert.deepEqual(records.map((r: any) => [r.cname, r.machine, Boolean(r.stoppedAt)]), [["worker", "gpu-box", true]]);
    assert.equal(await remotePeerRecords({ localHubHttpBaseUrl }).save(record), false, "the hub refuses it without a token");
  });

  it("get the settings without the hub tokens, which may do everything on the hub", (t) => {
    const settings = (hub: string, remote: string) => [
      "{", '  // "mine', '  "dco": true, /* "pi_ws_hub_token": "note" */', `  "pi_ws_hub_token": "${hub}",`,
      `  "pi_ws_\\u0072emote_token" /* a */ : // b`, `    "${remote}",`, '  "note": "pi_ws_hub_token", "pi_ws_remote_url": "ws://192.0.2.10:19192"', "}", "",
    ].join("\n");
    const written: unknown[] = [];
    stubFileSystem(t, {}, {
      "/pi/pi-config-settings.json": settings('a\\"b', "secret"),
      "/pi/pi-config-settings.jsonc": '{ "dco": true }',
      "/pi/other.json": settings("a", "b"),
    });
    t.mock.method(fs, "writeFileSync", (...args: unknown[]) => { written.push(args); });
    assert.equal(settingsWithoutHubTokens("/pi/pi-config-settings.json", "/sandbox"), "/sandbox/pi-config-settings.json");
    assert.deepEqual(written, [["/sandbox/pi-config-settings.json", settings("", ""), { mode: 0o600 }]]);
    assert.equal(settingsWithoutHubTokens("/pi/pi-config-settings.jsonc", "/sandbox"), null, "nothing to hide");
    assert.equal(settingsWithoutHubTokens("/pi/other.json", "/sandbox"), null);
    assert.equal(written.length, 1);
  });

  it("keep running while Podman cleans up a container that reloads", () => {
    const waiting = { pid: 7, exitCode: null, signalCode: null };
    assert.equal(isPeerGone(waiting, 1), false);
    assert.equal(isPeerGone(waiting, 6), false);
    assert.equal(isPeerGone(waiting, 7), true, "Podman never answered");
    assert.equal(isPeerGone({ ...waiting, exitCode: 0 }, 1), true);
    assert.equal(isPeerGone(null, 1), true);
  });

  it("reload in the session they made, which Pi may not have saved yet", () => {
    assert.equal(isOwnSession({ isReload: true, resumeSession: "own", givenSession: "" }), true);
    assert.equal(isOwnSession({ isReload: true, resumeSession: "given", givenSession: "given" }), false);
    assert.equal(isOwnSession({ isReload: false, resumeSession: "given", givenSession: "given" }), false);
  });

  it("on pool machines get the address of the remote hub", () => {
    const resolve = (remoteUrl: string) => resolveHubProbeUrlForRemote({ bind: "127.0.0.1", port: 1, remoteUrl });
    const hub = resolve("wss://hub.example.com");
    assert.equal(hub.ok && hub.wsPeerUrl, "wss://hub.example.com:443/ws/peer");
    const plain = resolve("ws://[2001:db8::1]:19192/ws/peer");
    assert.equal(plain.ok && plain.probeUrl, "http://[2001:db8::1]:19192/api/health");
    assert.equal(resolve("ws://127.0.0.1:19192").ok, false, "a tunnel on this machine is of no use to others");
  });
});

describe("settings changes between a connected machine and the hub", () => {
  const hubKey = "key file of the hub";
  const connect = (hub: ReturnType<typeof createWsHub>, sessionId: string, tokenId: string, supervised = false, onFrame?: Parameters<typeof fakeSocket>[0]) => {
    const peer = fakeSocket(onFrame);
    const token = { tokenId, role: "peer" as const, label: tokenId, remote: true, createdAt: "2026-01-01T00:00:00Z" };
    hub.attachPeerSocket(peer.socket, { remoteCaller: true, isLoopback: false, token, remoteMachine: null });
    peer.receive({ type: "hello", protocolVersion: 1, sessionId, project: "demo", cwd: "/home/dev/demo", hostname: "desk", supervised, capabilities: ["runtime"] });
    return { ...peer, secret: peer.sent.find((msg) => msg.type === "welcome").sessionSecret as string };
  };

  it("lets its session enable a machine, but not a peer or a session with another key", async (t) => {
    stubFileSystem(t);
    const hub = createWsHub();
    const sessionsHandler = createSessionsHandler();
    let machines: any[] = [{
      alias: "build-host", host: "192.0.2.10", port: 22, user: "dev", backend: "podman",
      maxPeers: 2, enabled: false, tokenHash: "0".repeat(64), createdAt: "2026-01-01T00:00:00Z",
    }];
    hub.registerHandler(sessionsHandler);
    hub.registerHandler(createMachinesHandler({
      sessionsHandler,
      settingsAuthSecret: hubKey,
      isEnabled: () => true,
      loadMachines: () => machines,
      saveMachines: (next) => { machines = next; return { ok: true }; },
    }));
    const enable = async (peer: ReturnType<typeof connect>, sessionId: string, secret: string) => {
      const msgId = `${sessionId}-${secret === peer.secret}`;
      peer.receive(rpc(msgId, "machines", "set_enabled", {
        alias: "build-host",
        enabled: true,
        _settingsAuth: mintSettingsRpcAuth(testTuiSettingsProof(), {
          action: "machines.set_enabled", binding: buildSettingsRpcSessionBinding(sessionId), secret,
        }),
      }));
      for (let i = 0; i < 20 && !peer.sent.some((msg) => msg.msgId === msgId); i++) await settle();
      return peer.sent.find((msg) => msg.msgId === msgId);
    };

    const session = connect(hub, "main", "static-hub-token");
    const peer = connect(hub, "worker", "tok_1", true);
    assert.equal((await enable(peer, "worker", peer.secret)).ok, false);
    assert.equal((await enable(session, "main", peer.secret)).ok, false);
    assert.equal(machines[0].enabled, false);
    assert.equal((await enable(session, "main", session.secret)).ok, true);
    assert.equal(machines[0].enabled, true);
    hub.close();
  });

  it("signs a change from PiDash again, so that the session on the other machine can check it", async (t) => {
    stubFileSystem(t);
    const hub = createWsHub();
    const runtime = createRuntimeHandler({ settingsAuthSecret: hubKey, cleanupIntervalMs: 1_000_000 });
    hub.registerHandler(runtime);
    const session = connect(hub, "main", "static-hub-token", false, (msg, reply) => {
      if (msg.type === "rpc.request") reply({ type: "rpc.response", msgId: msg.msgId, ok: true, result: {} });
    });
    session.receive({ type: "event", domain: "runtime", event: "pi.frame", ts: "2026-01-01T00:00:00Z", payload: { type: "register", sessionId: "main", pid: 1, cwd: "/home/dev/demo" } });
    await settle();
    const pidash = fakeSocket();
    hub.attachClientSocket(pidash.socket, { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null });
    const binding = buildSettingsRpcTargetBinding("main", "project", "dco");
    pidash.receive(rpc("set", "runtime", "command", {
      sessionId: "main", command: "settings-set", scope: "project", key: "dco", value: true,
      _settingsAuth: mintSettingsRpcAuth(testPidashBrowserProof(), { action: "runtime.command.settings-set", binding, secret: hubKey }),
    }));
    for (let i = 0; i < 20 && !pidash.sent.some((msg) => msg.msgId === "set"); i++) await settle();
    assert.deepEqual(pidash.sent.find((msg) => msg.msgId === "set")?.error, undefined);

    const message = session.sent.find((msg) => msg.method === "peer.message").params.message;
    const check = (secret: string) => authorizePidashBrowserSettingsMutation({ proofToken: message._settingsAuth, binding, secret, env: {} }).ok;
    assert.equal(check(hubKey), false);
    assert.equal(check(session.secret), true);
    runtime.close?.();
    hub.close();
  });
});

describe("a client with the token of a subagent", () => {
  it("reaches its parent with a prompt, and can do and hear nothing else", async (t) => {
    stubFileSystem(t);
    const hub = createWsHub();
    const confirm = createConfirmHandler({ hub });
    hub.registerHandler(confirm);

    const parent = fakeSocket((msg, reply) => {
      if (msg.type === "rpc.request" && msg.method === "prompt") {
        reply({ type: "rpc.response", msgId: msg.msgId, ok: true, result: { ok: true, value: "Allow once" } });
      }
    });
    hub.attachPeerSocket(parent.socket, { remoteCaller: false, isLoopback: true, token: null, remoteMachine: null });
    parent.receive({ type: "hello", protocolVersion: 1, sessionId: "parent", project: "demo", cwd: "/home/dev/demo" });
    parent.receive(rpc("issue", "confirm", "issue_token", { agentName: "worker", mode: "async" }));
    await settle();
    const { confirmToken, tokenId } = parent.sent.find((msg) => msg.msgId === "issue").result;
    assert.equal(confirm.isActiveToken(confirmToken), true);
    assert.equal(confirm.isActiveToken("0".repeat(64)), false);

    const child = fakeSocket();
    hub.attachClientSocket(child.socket, { remoteCaller: true, isLoopback: false, token: null, remoteMachine: null, confirmOnly: true });
    const answer = async (frame: any) => {
      child.receive(frame);
      await settle();
      return child.sent.find((msg) => msg.msgId === frame.msgId);
    };

    const prompt = { confirmToken, type: "select", title: "Run it?", options: ["Allow once", "Deny"] };
    assert.equal((await answer(rpc("ask", "confirm", "request", prompt))).result.value, "Allow once");
    for (const frame of [
      rpc("revoke", "confirm", "revoke_token", { tokenId }),
      rpc("sessions", "session", "list"),
      rpc("direct", "confirm", "request", prompt, { targetSessionId: "parent" }),
    ]) {
      assert.equal((await answer(frame)).error.code, "unauthorized", frame.msgId);
    }

    const heard = child.sent.length;
    hub.broadcastEvent({ domain: "session", event: "session.joined", payload: { cwd: "/home/dev/other" } });
    assert.equal(child.sent.length, heard);

    parent.receive(rpc("end", "confirm", "revoke_token", { tokenId }));
    await settle();
    assert.equal(confirm.isActiveToken(confirmToken), false);
    hub.close();
  });
});
