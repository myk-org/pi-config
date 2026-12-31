import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  PEER_SLOT_WAITLIST_ERROR_SUFFIX,
} from "../../../extensions/coms/coms-peers.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";
import { createComsHandler } from "../../../scripts/ws-hub/coms-handler.ts";

const tempDirs: string[] = [];
const activeServers: Array<{ stop: () => Promise<void> }> = [];
const cleanups: Array<() => Promise<void> | void> = [];
let savedEnv: Record<string, string | undefined> = {};

const GUARDED_ENV_KEYS = [
  "PI_COMS_SUPERVISED_PEER",
  "PI_SUBAGENT_CHILD",
  "PI_COMS_MAX_CONCURRENT_PEERS",
  "PI_COMS_PEER_SANDBOX",
  "PI_COMS_PEER_PLACEMENT_PREFERENCE",
  "PI_REMOTE_MACHINES_ENABLED",
  "PI_COMS_DIR",
];

beforeEach(() => {
  savedEnv = {};
  for (const k of GUARDED_ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMachine(overrides: Partial<RemoteMachineRecord> & { alias: string }): RemoteMachineRecord {
  return {
    host: "10.0.0.10",
    port: 22,
    user: "peer",
    backend: "podman",
    maxPeers: 20,
    enabled: true,
    tokenHash: `sha256:${"a".repeat(64)}`,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const sentUserMessages: Array<{ content: string; options?: any }> = [];

  const pi: any = {
    registerCommand: () => {},
    registerTool: (def: any) => tools.set(def.name, def),
    registerFlag: () => {},
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    on: (name: string, fn: (...args: any[]) => any) => {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    events: {
      on(name: string, fn: (data: unknown) => void) {
        const list = busListeners.get(name) ?? [];
        list.push(fn);
        busListeners.set(name, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(name: string, data: unknown) {
        for (const fn of [...(busListeners.get(name) ?? [])]) fn(data);
      },
    },
    sendUserMessage: (content: string, options?: any) => {
      sentUserMessages.push({ content, options });
    },
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
    getFlag: () => undefined,
    appendEntry: () => {},
  };

  const emitSessionStart = async (cwd: string) => {
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason: "new" }, { cwd, mode: "rpc", hasUI: false });
    }
  };
  const emitShutdown = async () => {
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({ reason: "test" }, {});
    }
  };

  return { pi, tools, sentUserMessages, emitSessionStart, emitShutdown };
}

function makeFakeChild(pid: number) {
  const child: any = new EventEmitter();
  child.pid = pid;
  child.unref = () => {};
  return child;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("Timed out waiting for condition");
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.stop();
  }
  for (const k of GUARDED_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("coms-handler reserveSpawnSlot per-machine tracking (#1970)", () => {
  function makeComsHandlerHarness() {
    const fakeHub: any = {
      getSessions: () => [],
      isPeerConnected: () => false,
      invokePeerRpc: async () => ({ ok: true }),
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null });
    cleanups.push(() => handler.close?.());
    const hostCtx: any = {
      callerRole: "client",
      callerSessionId: "host-session",
      isLoopback: true,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };
    return { handler, hostCtx };
  }

  it("tracks local and remote spawn slots independently without cross-counting", async () => {
    const { handler, hostCtx } = makeComsHandlerHarness();

    const r1: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "r1",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-1", project: "demo", machine: "test-host", maxConcurrentPeers: 2 },
    });
    assert.equal(r1.allowed, true);
    assert.equal(r1.machine, "test-host");
    assert.equal(r1.slot.machine, "test-host");

    const r2: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "r2",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-2", project: "demo", machine: "test-host", maxConcurrentPeers: 2 },
    });
    assert.equal(r2.allowed, true);

    const r3: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "r3",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-3", project: "demo", machine: "test-host", maxConcurrentPeers: 2 },
    });
    assert.equal(r3.allowed, false);
    assert.equal(r3.activeCount, 2);
    assert.equal(r3.maxPeers, 2);
    assert.match(r3.message, /test-host/);

    const l1: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "l1",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "loc-1", project: "demo", machine: "local", maxConcurrentPeers: 1 },
    });
    assert.equal(l1.allowed, true);
    assert.equal(l1.machine, "local");
    assert.equal(l1.activeCount, 1);

    const l2: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "l2",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "loc-2", project: "demo", machine: "local", maxConcurrentPeers: 1 },
    });
    assert.equal(l2.allowed, false);
    assert.equal(l2.activeCount, 1);

    const snap = handler.getCoordinationSnapshot();
    assert.equal(snap.activeSupervisedPeers, 3);
    assert.equal(snap.activeLocalSupervisedPeers, 1);
    assert.deepEqual(snap.activePeersByMachine, { local: 1, "test-host": 2 });

    const renew: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "renew",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-1", project: "demo", machine: "test-host", token: r1.slot.token, maxConcurrentPeers: 2 },
    });
    assert.equal(renew.allowed, true);
    assert.equal(renew.slot.machine, "test-host");
  });

  it("keeps same-named provisional slots on distinct machines isolated during deduplication and pruning", async () => {
    const fakeHub: any = {
      getSessions: () => [
        {
          sessionId: "local-peer-1",
          role: "peer",
          machine: "local",
          remote: false,
          supervised: true,
          connected: true,
        },
      ],
      isPeerConnected: () => false,
      invokePeerRpc: async () => ({ ok: true }),
      broadcastEvent() {},
      broadcastEventToPeers() {},
    };
    const handler = createComsHandler({ hub: fakeHub, queueStorePath: null });
    cleanups.push(() => handler.close?.());
    const hostCtx: any = {
      callerRole: "client",
      callerSessionId: "host-session",
      isLoopback: true,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };
    const localPeerCtx: any = {
      callerRole: "peer",
      callerSessionId: "local-peer-1",
      isLoopback: true,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };

    // Reserve same peer name "worker" on both local and test-host concurrently
    const sLocal: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "sl",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "worker", project: "demo", machine: "local", maxConcurrentPeers: 1 },
    });
    const sRemote: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "sr",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "worker", project: "demo", machine: "test-host", maxConcurrentPeers: 1 },
    });
    assert.equal(sLocal.allowed, true);
    assert.equal(sRemote.allowed, true);

    // Both slots stay visible to per-machine counts
    assert.deepEqual(handler.getCoordinationSnapshot().activePeersByMachine, { local: 1, "test-host": 1 });

    // Local "worker" comes online — must prune ONLY local slot, preserving test-host's provisional slot!
    await handler.onRpc!(localPeerCtx, {
      type: "rpc.request",
      msgId: "reg-loc",
      domain: "coms",
      method: "register",
      params: { name: "worker", project: "demo", supervised: true },
    });

    const snapAfter = handler.getCoordinationSnapshot();
    assert.deepEqual(snapAfter.activePeersByMachine, { local: 1, "test-host": 1 });
    assert.equal(snapAfter.spawnSlots.length, 1);
    assert.equal(snapAfter.spawnSlots[0]!.machine, "test-host");
  });
});

describe("coms_peer_spawn mechanical placement, spillover & explicit override (#1970)", () => {
  async function setupSpawnHarness(cfg: {
    localMax: number;
    placementPreference: "local" | "remote";
    remoteMachinesEnabled: boolean;
    machines: RemoteMachineRecord[];
    startHub?: boolean;
    spawnRemotePeerImpl?: (args: { cname: string; machineAlias: string }) => Promise<any>;
  }) {
    const root = makeTempDir("pi-pool-e2e-");
    const repoDir = path.join(root, "repo");
    const globalFile = path.join(root, "global-settings.json");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      globalFile,
      JSON.stringify({
        coms_peer_sandbox: "off",
        coms_max_concurrent_peers: cfg.localMax,
        coms_peer_placement_preference: cfg.placementPreference,
        remote_machines_enabled: cfg.remoteMachinesEnabled,
        remote_machines: cfg.machines,
      }),
      "utf8",
    );
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();

    const server = cfg.startHub === false ? null : await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    if (server) activeServers.push(server);

    const localSpawns: string[] = [];
    const remoteSpawns: Array<{ cname: string; machine: string }> = [];
    const localChildren = new Map<string, ReturnType<typeof makeFakeChild>>();
    let nextPid = 50000;

    const fake = makeFakePi();
    const registered = registerComs(fake.pi, {
      wsHubUrl: server ? `ws://127.0.0.1:${server.port}/ws/peer` : "ws://127.0.0.1:1/ws/peer",
      slotWaitlistDebounceMs: 10,
      slotWaitlistPollMs: 40,
      spawnProcess: ((_cmd: string, args: readonly string[]) => {
        const cname = typeof args[1] === "string" && args[1] ? args[1] : `local-${nextPid}`;
        localSpawns.push(cname);
        const child = makeFakeChild(nextPid++);
        localChildren.set(cname, child);
        return child;
      }) as any,
      spawnRemotePeer: (async (args: { cname: string; machineAlias: string }) => {
        if (cfg.spawnRemotePeerImpl) {
          return await cfg.spawnRemotePeerImpl(args);
        }
        remoteSpawns.push({ cname: args.cname, machine: args.machineAlias });
        return {
          ok: true as const,
          pid: null,
          machine: args.machineAlias,
          rexBlockId: `blk-${args.cname}`,
          attachCommand: `rex -S ssh://peer@host`,
          message: `Spawned remote peer "${args.cname}" on "${args.machineAlias}" via Rex (podman).`,
        };
      }) as any,
    });
    await fake.emitSessionStart(repoDir);
    cleanups.push(() => fake.emitShutdown());

    const spawnTool = fake.tools.get("coms_peer_spawn");
    assert.ok(spawnTool, "coms_peer_spawn tool should be registered");
    return {
      repoDir,
      server,
      fake,
      registered,
      spawnTool,
      localSpawns,
      remoteSpawns,
      localChildren,
    };
  }

  describe("cancelled spawn (#2136)", () => {
    /** Answers the hub's slot calls from memory, so these tests open no port. */
    let slots: Array<{ token: string; name: string }> = [];
    let reserved = 0;
    const realRequest = http.request;
    const setRequest = (request: typeof http.request) => {
      http.request = request;
      syncBuiltinESMExports();
    };
    beforeEach(() => {
      slots = [];
      reserved = 0;
      setRequest(((opts: { path: string }, onResponse: (res: unknown) => void) => {
        let sent = "";
        return Object.assign(new EventEmitter(), {
          write: (chunk: string) => void (sent += chunk),
          destroy() {},
          end() {
            const params = sent ? JSON.parse(sent) : {};
            let body: Record<string, unknown> = { ok: true };
            if (opts.path.includes("/slots/reserve")) {
              const slot = { token: `slot-${++reserved}`, name: params.name };
              slots.push(slot);
              body = { ok: true, allowed: true, machine: params.machine ?? (params.autoPlace ? "build-host" : undefined), slot, activeCount: slots.length, maxPeers: 2 };
            } else if (opts.path.includes("/slots/release")) {
              slots = slots.filter((s) => s.token !== params.token && s.name !== params.name);
            } else if (opts.path.startsWith("/api/coms/peers")) {
              body = { ok: true, peers: [], spawnSlots: slots };
            }
            const res = Object.assign(new EventEmitter(), { statusCode: 200, setEncoding() {} });
            setImmediate(() => {
              onResponse(res);
              res.emit("data", JSON.stringify(body));
              res.emit("end");
            });
          },
        });
      }) as unknown as typeof http.request);
      cleanups.push(() => setRequest(realRequest));
    });
    const assertNoSlots = async () => {
      assert.equal(reserved, 1, "a slot must have been taken first");
      await waitFor(() => slots.length === 0);
    };

    it("starts nothing and frees the slot when cancelled while the slot is reserved", async () => {
      const h = await setupSpawnHarness({ localMax: 2, placementPreference: "local", remoteMachinesEnabled: false, machines: [], startHub: false });
      const ac = new AbortController();
      const pending = h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir }, ac.signal);
      ac.abort();
      const res = await pending;
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /cancelled/);
      assert.deepEqual(h.localSpawns, []);
      await assertNoSlots();
    });

    it("leaves a peer alone that was already reported as started", async () => {
      const h = await setupSpawnHarness({ localMax: 2, placementPreference: "local", remoteMachinesEnabled: false, machines: [], startHub: false });
      const ac = new AbortController();
      const res = await h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir }, ac.signal);
      assert.equal(res.details.ok, true);
      const child = h.localChildren.get("p1") as any;
      child.kill = () => assert.fail("stopped");
      ac.abort();
      await new Promise((r) => setTimeout(r, 30));
    });

    it("passes the signal to a remote spawn, frees its slot and does not fall back to local", async () => {
      const ac = new AbortController();
      let seen: AbortSignal | undefined;
      const h = await setupSpawnHarness({
        localMax: 2,
        placementPreference: "remote",
        remoteMachinesEnabled: true,
        machines: [makeMachine({ alias: "build-host", maxPeers: 2, enabled: true })],
        startHub: false,
        spawnRemotePeerImpl: async (args: any) => {
          seen = args.signal;
          ac.abort();
          return { ok: false, pid: null, message: "cancelled" };
        },
      });
      const res = await h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir }, ac.signal);
      assert.equal(seen, ac.signal);
      assert.equal(res.isError, true);
      assert.deepEqual(h.localSpawns, []);
      await assertNoSlots();
    });
  });

  it("preference='local': rejects at combined cap with per-target breakdown and waitlist suffix", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 2, enabled: true })],
    });

    for (const cname of ["p1", "p2", "p3", "p4"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }

    const full = await h.spawnTool.execute("id", { cname: "p5", cwd: h.repoDir });
    assert.equal(full.isError, true);
    assert.match(full.content[0].text, /4\/4 peers active: local 2\/2, test-host 2\/2/);
    assert.ok(full.content[0].text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX));
  });

  it("preference='local': wakes waitlist automatically when a pool slot is released", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 1, enabled: true })],
    });

    await h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir });
    await h.spawnTool.execute("id", { cname: "p2", cwd: h.repoDir });
    const full = await h.spawnTool.execute("id", { cname: "p3", cwd: h.repoDir });
    assert.equal(full.isError, true);

    h.localChildren.get("p1")!.emit("exit", 0, null);
    await waitFor(() => h.fake.sentUserMessages.length === 1);
    assert.match(h.fake.sentUserMessages[0]!.content, /p3/);
  });

  it("explicit machine='local' pins to local and rejects at local cap without spilling to remote", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 2, enabled: true })],
    });

    const loc1 = await h.spawnTool.execute("id", { cname: "pinned-loc-1", cwd: h.repoDir, machine: "local" });
    assert.equal(loc1.details.ok, true);
    assert.deepEqual(h.localSpawns, ["pinned-loc-1"]);

    const loc2 = await h.spawnTool.execute("id", { cname: "pinned-loc-2", cwd: h.repoDir, machine: "local" });
    assert.equal(loc2.isError, true);
    assert.deepEqual(h.remoteSpawns, []);
  });

  it("explicit machine='<alias>' pins to remote without consuming local slots and rejects at remote cap", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 1, enabled: true })],
    });

    // Fill local cap first
    const loc1 = await h.spawnTool.execute("id", { cname: "loc-1", cwd: h.repoDir, machine: "local" });
    assert.equal(loc1.details.ok, true);

    // Explicit test-host succeeds despite local being full
    const rem1 = await h.spawnTool.execute("id", { cname: "pinned-rem-1", cwd: h.repoDir, machine: "test-host" });
    assert.equal(rem1.details.ok, true);
    assert.deepEqual(h.remoteSpawns, [{ cname: "pinned-rem-1", machine: "test-host" }]);

    // 2nd explicit test-host rejects at test-host cap
    const rem2 = await h.spawnTool.execute("id", { cname: "pinned-rem-2", cwd: h.repoDir, machine: "test-host" });
    assert.equal(rem2.isError, true);
    assert.match(rem2.content[0].text, /test-host/);
  });

  it("explicit machine='<alias>' fails closed when pi-ws-server is unreachable", async () => {
    let remoteCalled = false;
    const h = await setupSpawnHarness({
      localMax: 5,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 2, enabled: true })],
      startHub: false,
      spawnRemotePeerImpl: async () => {
        remoteCalled = true;
        return { ok: true, pid: null, machine: "test-host", rexBlockId: "b", attachCommand: "rex", message: "ok" };
      },
    });

    const res = await h.spawnTool.execute("id", { cname: "offline-hub-rem", cwd: h.repoDir, machine: "test-host" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /pi-ws-server is unreachable/);
    assert.equal(remoteCalled, false);
  });

  it("revivePeer pins a stopped local peer to local even when placement preference is 'remote'", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "test-host", maxPeers: 20, enabled: true })],
    });

    const res = await h.registered.revivePeer({
      project: "demo",
      name: "saved-local",
      pid: null,
      cwd: h.repoDir,
      purpose: "resume me",
      endpoint: "ws-hub://old",
      busy: false,
      queueDepth: 0,
      contextUsedPct: 0,
      startedAt: null,
      heartbeatAt: null,
      piSessionId: "sess-local-123",
      stopped: true,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(h.localSpawns, ["saved-local"]);
    assert.deepEqual(h.remoteSpawns, []);
  });
});
