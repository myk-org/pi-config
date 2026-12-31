/** The hub runs PiDash, PiDiff and the Status Page (#2379). Processes, the clock and HTTP are fakes. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { askHubForServer, type WebServerName, type WebServerStates } from "../../../extensions/shared/web-servers.ts";
import { createWebServers, listeningSockets, type WebServersDeps } from "../../../scripts/ws-hub/web-servers.ts";
import { settle, startHubWithoutPort } from "../helpers/hub-without-port.js";

const HUB = { port: 19192, bind: "0.0.0.0" };
const PORTS: Record<WebServerName, number> = { pidash: 19190, pidiff: 19290, statuspage: 47145 };

function setup(t: any, off: WebServerName[] = []) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const started: string[] = [];
  const running = new Map<WebServerName, EventEmitter>();
  const turnedOff = new Set(off);
  const ports = { ...PORTS };
  const failures = { spawn: 0 };
  const deps: WebServersDeps = {
    portOf: (name) => ports[name],
    now: () => Date.now(),
    isTurnedOff: (name) => turnedOff.has(name),
    setTurnedOff: (name, value) => { if (value) turnedOff.add(name); else turnedOff.delete(name); },
    stopLeftovers: async () => {},
    spawnServer(name, port, hub) {
      if (failures.spawn > 0) { failures.spawn--; throw new Error("no jiti"); }
      assert.equal(running.has(name), false, `${name} runs twice`);
      started.push(`${name} ${hub.bind}:${port}`);
      const child: any = new EventEmitter();
      const end = (code: number | null) => { running.delete(name); child.emit("exit", code, null); };
      Object.assign(child, { pid: started.length, crash: () => end(1), kill: () => { queueMicrotask(() => end(0)); return true; } });
      running.set(name, child);
      return child;
    },
  };
  const servers = createWebServers(HUB, deps);
  return {
    servers, started, running, turnedOff, ports, failures,
    crash: (name: WebServerName) => (running.get(name) as any).crash(),
    async pass(ms: number) { t.mock.timers.tick(ms); await settle(); },
  };
}

describe("the servers of the hub", () => {
  it("start with the hub on its address, each on its own port, and stop with it", async (t) => {
    const { servers, started, running } = setup(t);
    await servers.startAll();
    assert.deepEqual(started, ["pidash 0.0.0.0:19190", "pidiff 0.0.0.0:19290", "statuspage 0.0.0.0:47145"]);
    await servers.stopAll();
    assert.equal(running.size, 0);
    await servers.run("pidash", "start");
    assert.equal(running.size, 0, "nothing starts in a hub that ends");
  });

  it("a crashed server starts again, later each time, and the others keep running", async (t) => {
    const { servers, started, crash, pass } = setup(t);
    await servers.startAll();
    for (const [crashes, waitMs] of [1_000, 2_000, 4_000].entries()) {
      crash("pidiff");
      assert.equal(servers.states().pidiff.state, "restarting");
      assert.equal(servers.states().pidash.state, "running");
      await pass(waitMs - 1);
      assert.equal(started.length, 3 + crashes);
      await pass(1);
      assert.equal(started.length, 4 + crashes);
    }
    // It ran for a while: not a server that fails at its start.
    await pass(60_000);
    crash("pidiff");
    await pass(1_000);
    assert.equal(servers.states().pidiff.state, "running");
  });

  it("tries again when a server cannot be started, and tells the user", async (t) => {
    const { servers, failures, pass } = setup(t);
    failures.spawn = 1;
    await assert.rejects(servers.run("pidash", "start"), /no jiti/);
    await pass(1_000);
    assert.equal(servers.states().pidash.state, "running");
  });

  it("what the user stopped stays off over a new hub and a changed setting, until the user starts it", async (t) => {
    const { servers, turnedOff, started, pass } = setup(t, ["statuspage"]);
    await servers.startAll();
    assert.equal(servers.states().statuspage.state, "stopped");
    await servers.run("statuspage", "restart", { remember: false });
    assert.equal(servers.states().statuspage.state, "stopped");
    await servers.run("pidash", "stop");
    await pass(120_000);
    assert.equal(servers.states().pidash.state, "stopped");
    assert.deepEqual([...turnedOff].sort(), ["pidash", "statuspage"]);
    await servers.run("statuspage", "start");
    assert.equal(servers.states().statuspage.state, "running");
    assert.deepEqual([...turnedOff], ["pidash"]);
    assert.equal(started.length, 3);
  });

  it("a restart takes the changed port, and two at once do not start it twice", async (t) => {
    const { servers, ports, started, running } = setup(t);
    await servers.startAll();
    ports.pidash = 19491;
    await Promise.all([servers.run("pidash", "restart", { remember: false }), servers.run("pidash", "restart")]);
    assert.equal(servers.states().pidash.port, 19491);
    assert.deepEqual(started.slice(3), ["pidash 0.0.0.0:19491", "pidash 0.0.0.0:19491"]);
    assert.equal(running.size, 3);
  });
});

it("finds who listens on a port, not who only talks to it", () => {
  const table = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    "   0: 0100007F:4AF6 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 501 1",
    "   1: 0100007F:4AF6 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 502 1",
    "   2: 0100007F:C350 0100007F:4AF6 01 00000000:00000000 00:00000000 00000000  1000        0 503 1",
    "   0: 00000000000000000000000000000000:4AF6 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 504 1",
  ].join("\n");
  assert.deepEqual([...listeningSockets(table, 19190)], ["socket:[501]", "socket:[504]"]);
  assert.equal(listeningSockets(table, 19290).size, 0);
});

describe("a session asks the hub", () => {
  const HUB_TOKEN = "pihub_static_2379"; // pragma: allowlist secret

  it("a connected machine manages the servers; a peer and a stranger do not", async (t) => {
    const calls: unknown[] = [];
    let problem = "";
    const run = async (...args: unknown[]) => {
      if (problem) throw new Error(problem);
      calls.push(args);
    };
    const { call } = await startHubWithoutPort(t, {
      hubToken: HUB_TOKEN,
      webServers: { startAll: async () => {}, stopAll: async () => {}, states: () => ({}) as WebServerStates, run },
    });
    const { token: peer } = (await call("POST", "/api/tokens", HUB_TOKEN, { role: "peer", label: "worker" })).body;
    const body = { name: "pidash", action: "stop" };
    assert.equal((await call("POST", "/api/servers", HUB_TOKEN, body)).status, 200);
    assert.deepEqual(calls, [["pidash", "stop", { remember: true }]]);
    for (const token of [peer, "wrong", ""]) assert.ok([401, 403].includes((await call("POST", "/api/servers", token, body)).status));
    for (const wrong of [{ name: "sshd", action: "stop" }, { name: "pidash", action: "delete" }]) {
      assert.equal((await call("POST", "/api/servers", HUB_TOKEN, wrong)).status, 400);
    }
    assert.equal(calls.length, 1);
    problem = "jiti-cli.mjs was not found";
    const failed = await call("POST", "/api/servers", HUB_TOKEN, body);
    assert.equal(failed.status, 500);
    assert.match(failed.body.error, /jiti-cli/);
  });

  it("names only the pages that run, for the links between them", async (t) => {
    const states = { pidash: { state: "running", port: 19190, pid: 1 }, pidiff: { state: "stopped", port: 19290, pid: null }, statuspage: { state: "restarting", port: 47145, pid: null } } as const;
    const { call } = await startHubWithoutPort(t, {
      hubToken: HUB_TOKEN,
      webServers: { startAll: async () => {}, stopAll: async () => {}, states: () => states, run: async () => {} },
    });
    assert.deepEqual((await call("GET", "/api/health", HUB_TOKEN)).body.runningPages, { pidash: 19190 });
  });

  it("gets the reason when a server does not start", async () => {
    const target = { httpBaseUrl: "http://127.0.0.1:19192", token: HUB_TOKEN };
    assert.match(String(await askHubForServer("pidash", "start", { hub: target, request: fakeRequest(500, { error: "jiti-cli.mjs was not found" }) })), /jiti-cli/);
    assert.match(String(await askHubForServer("pidash", "start", { hub: target, request: fakeRequest(404, {}) })), /older version, use \/pi-ws restart/);
    assert.equal(await askHubForServer("pidash", "start", { hub: target, request: fakeRequest(200, {}) }), null);
    assert.match(String(await askHubForServer("pidash", "start", { hub: null })), /\/pi-ws start/);
  });
});

/** `http.request` with one fixed answer. */
function fakeRequest(statusCode: number, body: unknown): any {
  return (_url: string, _options: unknown, onResponse: (res: any) => void) => {
    const req: any = new EventEmitter();
    req.end = () => {
      const res: any = Object.assign(new EventEmitter(), { statusCode, setEncoding: () => {} });
      onResponse(res);
      res.emit("data", JSON.stringify(body));
      res.emit("end");
    };
    return req;
  };
}
