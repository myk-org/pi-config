import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  buildOrderedSpawnCandidates,
  computePeerPoolCapacity,
  formatPoolCapacityBreakdown,
  hasEligiblePoolCapacity,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  PEER_SLOT_WAITLIST_ERROR_SUFFIX,
  createPeerSlotWaitlist,
} from "../../../extensions/coms/coms-peers.ts";
import { formatComsMachinesPlainText } from "../../../extensions/coms/coms-machines-ui.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import {
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.ts";
import { collectMachines } from "../../../scripts/pidash-api.ts";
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

describe("coms_peer_placement_preference setting schema & parity (#1970)", () => {
  it("enforces global_only scope, enum validation, env precedence, and PiDash SettingsPanel payload", () => {
    const root = makeTempDir("pi-pref-schema-");
    const globalFile = path.join(root, "global-settings.json");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    fs.writeFileSync(globalFile, "{}\n", "utf8");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();

    assert.equal(getSetting(repoDir, "coms_peer_placement_preference"), "local");
    assert.equal(updateSetting(repoDir, "project", "coms_peer_placement_preference", "remote").ok, false);
    assert.equal(validateSetting("coms_peer_placement_preference", "remote").ok, true);
    assert.equal(validateSetting("coms_peer_placement_preference", "invalid").ok, false);

    assert.equal(updateSetting(repoDir, "global", "coms_peer_placement_preference", "remote").ok, true);
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "coms_peer_placement_preference"), "remote");

    const payload = buildSettingsPayload(repoDir, "global");
    const keyEntry = payload.keys.find((k) => k.key === "coms_peer_placement_preference");
    assert.ok(keyEntry, "coms_peer_placement_preference missing from PiDash SettingsPanel payload");
    assert.equal(keyEntry.effective, "remote");
    assert.deepEqual(keyEntry.enum, ["local", "remote"]);
    assert.equal(keyEntry.globalOnly, true);

    process.env.PI_COMS_PEER_PLACEMENT_PREFERENCE = "local";
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "coms_peer_placement_preference"), "local");
  });
});

describe("combined local + remote pool capacity & candidate ordering (#1970)", () => {
  it("computes total capacity as localMax + sum(enabledRemote.maxPeers)", () => {
    const machines = [
      makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true }),
      makeMachine({ alias: "offline-box", maxPeers: 10, enabled: false }),
    ];
    const cap = computePeerPoolCapacity({
      localActive: 5,
      localMax: 20,
      remoteMachinesEnabled: true,
      machines,
      remoteActiveByAlias: { mediaserver: 12 },
      placementPreference: "remote",
    });
    assert.deepEqual(cap.local, { active: 5, max: 20 });
    assert.deepEqual(cap.remote, { active: 12, max: 20 });
    assert.deepEqual(cap.total, { active: 17, max: 40 });
    assert.equal(cap.placementPreference, "remote");
    assert.equal(hasEligiblePoolCapacity(cap, true), true);
    assert.equal(
      formatPoolCapacityBreakdown(cap, true),
      "17/40 peers active: local 5/20, mediaserver 12/20",
    );

    const capDisabled = computePeerPoolCapacity({
      localActive: 20,
      localMax: 20,
      remoteMachinesEnabled: false,
      machines,
      remoteActiveByAlias: {},
      placementPreference: "remote",
    });
    assert.deepEqual(capDisabled.remote, { active: 0, max: 0 });
    assert.deepEqual(capDisabled.total, { active: 20, max: 20 });
    assert.equal(hasEligiblePoolCapacity(capDisabled, false), false);
  });

  it("handles unlimited local capacity (localMax = 0) with ∞ formatting and always-available pool", () => {
    const machines = [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })];
    const cap = computePeerPoolCapacity({
      localActive: 15,
      localMax: 0,
      remoteMachinesEnabled: true,
      machines,
      remoteActiveByAlias: { mediaserver: 20 },
      placementPreference: "local",
    });
    assert.deepEqual(cap.local, { active: 15, max: 0 });
    assert.deepEqual(cap.remote, { active: 20, max: 20 });
    assert.deepEqual(cap.total, { active: 35, max: 0 });
    assert.equal(hasEligiblePoolCapacity(cap, true), true);
    assert.equal(
      formatPoolCapacityBreakdown(cap, true),
      "35/∞ peers active: local 15/∞, mediaserver 20/20",
    );
    const plain = formatComsMachinesPlainText([], undefined, null, null, cap);
    assert.match(plain, /Peer pool: 35\/∞ active \(local 15\/∞, remote 20\/20\) · preference: local/);
  });

  it("orders enabled remote machines by most free slots descending with deterministic alias tie-break", () => {
    const machines = [
      makeMachine({ alias: "zeta", maxPeers: 10, enabled: true }),
      makeMachine({ alias: "alpha", maxPeers: 10, enabled: true }),
      makeMachine({ alias: "beta", maxPeers: 20, enabled: true }),
      makeMachine({ alias: "disabled-box", maxPeers: 50, enabled: false }),
    ];
    // Free slots: zeta=5 (10-5), alpha=5 (10-5), beta=12 (20-8) -> beta, alpha, zeta
    const remoteFirst = buildOrderedSpawnCandidates({
      localMax: 20,
      remoteMachinesEnabled: true,
      machines,
      remoteActiveByAlias: { zeta: 5, alpha: 5, beta: 8 },
      placementPreference: "remote",
    });
    assert.deepEqual(
      remoteFirst.map((c) => c.machine),
      ["beta", "alpha", "zeta", "local"],
    );

    const localFirst = buildOrderedSpawnCandidates({
      localMax: 20,
      remoteMachinesEnabled: true,
      machines,
      remoteActiveByAlias: { zeta: 5, alpha: 5, beta: 8 },
      placementPreference: "local",
    });
    assert.deepEqual(
      localFirst.map((c) => c.machine),
      ["local", "beta", "alpha", "zeta"],
    );
  });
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
      params: { name: "rem-1", project: "demo", machine: "mediaserver", maxConcurrentPeers: 2 },
    });
    assert.equal(r1.allowed, true);
    assert.equal(r1.machine, "mediaserver");
    assert.equal(r1.slot.machine, "mediaserver");

    const r2: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "r2",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-2", project: "demo", machine: "mediaserver", maxConcurrentPeers: 2 },
    });
    assert.equal(r2.allowed, true);

    const r3: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "r3",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-3", project: "demo", machine: "mediaserver", maxConcurrentPeers: 2 },
    });
    assert.equal(r3.allowed, false);
    assert.equal(r3.activeCount, 2);
    assert.equal(r3.maxPeers, 2);
    assert.match(r3.message, /mediaserver/);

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
    assert.deepEqual(snap.activePeersByMachine, { local: 1, mediaserver: 2 });

    const renew: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "renew",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "rem-1", project: "demo", machine: "mediaserver", token: r1.slot.token, maxConcurrentPeers: 2 },
    });
    assert.equal(renew.allowed, true);
    assert.equal(renew.slot.machine, "mediaserver");
  });

  it("does not count ordinary interactive remote COMS sessions against remote maxPeers", async () => {
    const fakeHub: any = {
      getSessions: () => [
        {
          sessionId: "remote-interactive-1",
          role: "peer",
          machine: "mediaserver",
          remote: true,
          supervised: false,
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
    const peerCtx: any = {
      callerRole: "peer",
      callerSessionId: "remote-interactive-1",
      isLoopback: false,
      remoteCaller: true,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };
    const hostCtx: any = {
      callerRole: "client",
      callerSessionId: "host-session",
      isLoopback: true,
      remoteCaller: false,
      broadcastEvent() {},
      callPeerRpc: async () => ({}),
      forwardToPeer: async () => ({}),
    };

    // Register an interactive (non-supervised, non-container) remote TUI session on mediaserver
    await handler.onRpc!(peerCtx, {
      type: "rpc.request",
      msgId: "reg-interactive",
      domain: "coms",
      method: "register",
      params: { name: "human-tui", project: "demo", supervised: false },
    });

    // mediaserver (max 1) must still accept a supervised peer slot!
    const res: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "slot-1",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "worker-1", project: "demo", machine: "mediaserver", maxConcurrentPeers: 1 },
    });
    assert.equal(res.allowed, true);
    assert.equal(res.activeCount, 1);

    const snap = handler.getCoordinationSnapshot();
    assert.deepEqual(snap.activePeersByMachine, { local: 0, mediaserver: 1 });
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

    // Reserve same peer name "worker" on both local and mediaserver concurrently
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
      params: { name: "worker", project: "demo", machine: "mediaserver", maxConcurrentPeers: 1 },
    });
    assert.equal(sLocal.allowed, true);
    assert.equal(sRemote.allowed, true);

    // Both slots stay visible to per-machine counts
    assert.deepEqual(handler.getCoordinationSnapshot().activePeersByMachine, { local: 1, mediaserver: 1 });

    // Local "worker" comes online — must prune ONLY local slot, preserving mediaserver's provisional slot!
    await handler.onRpc!(localPeerCtx, {
      type: "rpc.request",
      msgId: "reg-loc",
      domain: "coms",
      method: "register",
      params: { name: "worker", project: "demo", supervised: true },
    });

    const snapAfter = handler.getCoordinationSnapshot();
    assert.deepEqual(snapAfter.activePeersByMachine, { local: 1, mediaserver: 1 });
    assert.equal(snapAfter.spawnSlots.length, 1);
    assert.equal(snapAfter.spawnSlots[0]!.machine, "mediaserver");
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

    it("stops a started local peer that has not registered yet", async () => {
      const h = await setupSpawnHarness({ localMax: 2, placementPreference: "local", remoteMachinesEnabled: false, machines: [], startHub: false });
      const ac = new AbortController();
      const res = await h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir }, ac.signal);
      assert.equal(res.details.ok, true);
      const child = h.localChildren.get("p1") as any;
      const signals: string[] = [];
      child.kill = (sig: string) => {
        signals.push(sig);
        child.emit("exit", null, sig);
        return true;
      };
      ac.abort();
      await waitFor(() => signals.length === 1);
      assert.deepEqual(signals, ["SIGTERM"]);
      await assertNoSlots();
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

  it("preference='local': fills local slots first and spills over to enabled remote", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
    });

    for (const cname of ["p1", "p2"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }
    assert.deepEqual(h.localSpawns, ["p1", "p2"]);
    assert.deepEqual(h.remoteSpawns, []);

    for (const cname of ["p3", "p4"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }
    assert.deepEqual(h.remoteSpawns, [
      { cname: "p3", machine: "mediaserver" },
      { cname: "p4", machine: "mediaserver" },
    ]);
  });

  it("preference='local': rejects at combined cap with per-target breakdown and waitlist suffix", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
    });

    for (const cname of ["p1", "p2", "p3", "p4"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }

    const full = await h.spawnTool.execute("id", { cname: "p5", cwd: h.repoDir });
    assert.equal(full.isError, true);
    assert.match(full.content[0].text, /4\/4 peers active: local 2\/2, mediaserver 2\/2/);
    assert.ok(full.content[0].text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX));
  });

  it("preference='local': wakes waitlist automatically when a pool slot is released", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 1, enabled: true })],
    });

    await h.spawnTool.execute("id", { cname: "p1", cwd: h.repoDir });
    await h.spawnTool.execute("id", { cname: "p2", cwd: h.repoDir });
    const full = await h.spawnTool.execute("id", { cname: "p3", cwd: h.repoDir });
    assert.equal(full.isError, true);

    h.localChildren.get("p1")!.emit("exit", 0, null);
    await waitFor(() => h.fake.sentUserMessages.length === 1);
    assert.match(h.fake.sentUserMessages[0]!.content, /p3/);
  });

  it("preference='remote': sends peers 1..20 to mediaserver and spills 21st over to local", async () => {
    const h = await setupSpawnHarness({
      localMax: 20,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })],
    });

    for (let i = 1; i <= 20; i++) {
      const res = await h.spawnTool.execute("id", { cname: `peer-${i}`, cwd: h.repoDir });
      assert.equal(res.details.ok, true, `peer-${i} failed: ${res.content[0]?.text}`);
    }
    assert.equal(h.remoteSpawns.length, 20);
    assert.equal(h.localSpawns.length, 0);

    const res21 = await h.spawnTool.execute("id", { cname: "peer-21", cwd: h.repoDir });
    assert.equal(res21.details.ok, true);
    assert.deepEqual(h.localSpawns, ["peer-21"]);
    assert.equal(h.remoteSpawns.length, 20);
  });

  it("preference='remote' falls back transparently to local when remote_machines_enabled is false", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "remote",
      remoteMachinesEnabled: false,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })],
    });

    const res = await h.spawnTool.execute("id", { cname: "fallback-1", cwd: h.repoDir });
    assert.equal(res.details.ok, true);
    assert.deepEqual(h.localSpawns, ["fallback-1"]);
    assert.deepEqual(h.remoteSpawns, []);
  });

  it("localMax=0 spawns unlimited local peers without slot rejection", async () => {
    const h = await setupSpawnHarness({
      localMax: 0,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
    });

    for (let i = 1; i <= 7; i++) {
      const res = await h.spawnTool.execute("id", { cname: `unlim-${i}`, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }
    assert.equal(h.localSpawns.length, 7);
    assert.equal(h.remoteSpawns.length, 0);
  });

  it("explicit machine='local' pins to local and rejects at local cap without spilling to remote", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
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
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 1, enabled: true })],
    });

    // Fill local cap first
    const loc1 = await h.spawnTool.execute("id", { cname: "loc-1", cwd: h.repoDir, machine: "local" });
    assert.equal(loc1.details.ok, true);

    // Explicit mediaserver succeeds despite local being full
    const rem1 = await h.spawnTool.execute("id", { cname: "pinned-rem-1", cwd: h.repoDir, machine: "mediaserver" });
    assert.equal(rem1.details.ok, true);
    assert.deepEqual(h.remoteSpawns, [{ cname: "pinned-rem-1", machine: "mediaserver" }]);

    // 2nd explicit mediaserver rejects at mediaserver cap
    const rem2 = await h.spawnTool.execute("id", { cname: "pinned-rem-2", cwd: h.repoDir, machine: "mediaserver" });
    assert.equal(rem2.isError, true);
    assert.match(rem2.content[0].text, /mediaserver/);
  });

  it("explicit machine='<alias>' fails closed when pi-ws-server is unreachable", async () => {
    let remoteCalled = false;
    const h = await setupSpawnHarness({
      localMax: 5,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
      startHub: false,
      spawnRemotePeerImpl: async () => {
        remoteCalled = true;
        return { ok: true, pid: null, machine: "mediaserver", rexBlockId: "b", attachCommand: "rex", message: "ok" };
      },
    });

    const res = await h.spawnTool.execute("id", { cname: "offline-hub-rem", cwd: h.repoDir, machine: "mediaserver" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /pi-ws-server is unreachable/);
    assert.equal(remoteCalled, false);
  });

  it("unpinned spawn falls back to next candidate when chosen remote fails to launch", async () => {
    const attemptedRemotes: string[] = [];
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "broken-box", maxPeers: 2, enabled: true })],
      spawnRemotePeerImpl: async (args) => {
        attemptedRemotes.push(args.machineAlias);
        return { ok: false as const, pid: null, message: "Rex host unreachable" };
      },
    });

    const res = await h.spawnTool.execute("id", { cname: "resilient-1", cwd: h.repoDir });
    assert.equal(res.details.ok, true);
    assert.deepEqual(attemptedRemotes, ["broken-box"]);
    assert.deepEqual(h.localSpawns, ["resilient-1"]);
  });

  it("revivePeer pins a stopped local peer to local even when placement preference is 'remote'", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })],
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

  it("waitlist does not wake a pinned waiter when only an unrelated pool has free slots", async () => {
    const notifications: string[] = [];
    let localAvailable = false;
    let remoteAvailable = true;

    const waitlist = createPeerSlotWaitlist({
      debounceMs: 5,
      pollIntervalMs: 500,
      checkCapacity: () => ({
        available: localAvailable || remoteAvailable,
        activeCount: localAvailable ? 1 : 2,
        maxPeers: 4,
        checkTarget: (machine?: string) => {
          if (machine === "local") {
            return { available: localAvailable, activeCount: localAvailable ? 1 : 2, maxPeers: 2 };
          }
          if (machine === "mediaserver") {
            return { available: remoteAvailable, activeCount: remoteAvailable ? 0 : 2, maxPeers: 2 };
          }
          return { available: localAvailable || remoteAvailable, activeCount: 2, maxPeers: 4 };
        },
      }),
      onSlotAvailable: (ev) => {
        notifications.push(ev.message);
      },
    });
    cleanups.push(() => waitlist.dispose());

    waitlist.tagWaiting({ name: "loc-only", project: "demo", machine: "local" });
    const wokeEarly = await waitlist.checkNow("remote_open");
    assert.equal(wokeEarly, false);
    assert.equal(notifications.length, 0);
    assert.equal(waitlist.isWaiting(), true);

    localAvailable = true;
    const wokeNow = await waitlist.checkNow("local_open");
    assert.equal(wokeNow, true);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0]!, /loc-only/);
    assert.match(notifications[0]!, /machine: local/);
    assert.equal(waitlist.isWaiting(), false);
  });
});

describe("PiDash /api/machines & /coms-machines pool capacity parity (#1970)", () => {
  it("exposes local/remote/total capacity and placementPreference on collectMachines and /coms-machines plain text", () => {
    const root = makeTempDir("pi-pool-api-");
    const repoDir = path.join(root, "repo");
    const globalFile = path.join(root, "global-settings.json");
    fs.mkdirSync(repoDir, { recursive: true });
    const machines = [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })];
    fs.writeFileSync(
      globalFile,
      JSON.stringify({
        coms_max_concurrent_peers: 20,
        coms_peer_placement_preference: "remote",
        remote_machines_enabled: true,
        remote_machines: machines,
        pi_ws_hub_token: "pihub_secret_token_for_test",
      }),
      "utf8",
    );
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const deps: any = {
      defaultCwd: repoDir,
      now: () => nowMs,
      getPiClients: () => new Map(),
      getLivePeers: () => [
        {
          project: "demo",
          name: "rem-1",
          pid: 101,
          cwd: "/workspace",
          purpose: "",
          endpoint: "ws-hub://rem-1",
          busy: false,
          queueDepth: 0,
          contextUsedPct: 0,
          startedAt: nowIso,
          heartbeatAt: nowIso,
          remote: true,
          machine: "mediaserver",
        },
      ],
      getSupervisionRecords: () => [],
      getSpawnSlots: () => [
        { name: "loc-pending", project: "demo", machine: "local", token: "t1", createdAt: nowIso },
        { name: "rem-pending", project: "demo", machine: "mediaserver", token: "t2", createdAt: nowIso },
      ],
      resolvePodmanTargetImage: () => null,
      readRemoteMachineImageStatuses: () => ({}),
    };

    const localView = collectMachines(deps, repoDir, { remoteCaller: false });
    assert.deepEqual(localView.local, { active: 1, max: 20 });
    assert.deepEqual(localView.remote, { active: 2, max: 20 });
    assert.deepEqual(localView.total, { active: 3, max: 40 });
    assert.equal(localView.placementPreference, "remote");
    assert.equal(localView.hubToken, "pihub_secret_token_for_test");

    const remoteView = collectMachines(deps, repoDir, { remoteCaller: true });
    assert.deepEqual(remoteView.total, { active: 3, max: 40 });
    assert.equal(remoteView.placementPreference, "remote");
    assert.equal("hubToken" in remoteView, false);

    const plain = formatComsMachinesPlainText(
      localView.machines as any,
      undefined,
      null,
      null,
      {
        local: localView.local,
        remote: localView.remote,
        total: localView.total,
        placementPreference: localView.placementPreference,
        machines: [{ alias: "mediaserver", active: 2, max: 20, enabled: true }],
      },
    );
    assert.match(plain, /Peer pool: 3\/40 active \(local 1\/20, remote 2\/20\) · preference: remote/);
  });

  it("exposes one authoritative hub-computed poolCapacity across /api/coms/capacity, /api/coms/peers, and /api/machines on pi-ws-server", async () => {
    const root = makeTempDir("pi-pool-hub-ssot-");
    const globalFile = path.join(root, "global-settings.json");
    const machines = [makeMachine({ alias: "mediaserver", maxPeers: 20, enabled: true })];
    fs.writeFileSync(
      globalFile,
      JSON.stringify({
        coms_max_concurrent_peers: 20,
        coms_peer_placement_preference: "remote",
        remote_machines_enabled: true,
        remote_machines: machines,
      }),
      "utf8",
    );
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();

    const server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    activeServers.push(server);

    // Reserve one remote slot via autoPlace and one local slot explicitly on pi-ws-server
    const r1Res = await fetch(`http://127.0.0.1:${server.port}/api/coms/slots/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "auto-1", project: "demo", autoPlace: true }),
    });
    assert.equal(r1Res.status, 200);
    const r1 = (await r1Res.json()) as any;
    assert.equal(r1.allowed, true);
    assert.equal(r1.machine, "mediaserver");
    assert.deepEqual(r1.poolCapacity.remote, { active: 1, max: 20 });

    const l1Res = await fetch(`http://127.0.0.1:${server.port}/api/coms/slots/reserve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "loc-1", project: "demo", machine: "local", maxConcurrentPeers: 20 }),
    });
    assert.equal(l1Res.status, 200);

    const [capRes, peersRes, machRes] = await Promise.all([
      fetch(`http://127.0.0.1:${server.port}/api/coms/capacity`).then((r) => r.json() as Promise<any>),
      fetch(`http://127.0.0.1:${server.port}/api/coms/peers`).then((r) => r.json() as Promise<any>),
      fetch(`http://127.0.0.1:${server.port}/api/machines`).then((r) => r.json() as Promise<any>),
    ]);

    for (const view of [capRes, peersRes.poolCapacity, machRes]) {
      assert.deepEqual(view.local, { active: 1, max: 20 });
      assert.deepEqual(view.remote, { active: 1, max: 20 });
      assert.deepEqual(view.total, { active: 2, max: 40 });
      assert.equal(view.placementPreference, "remote");
    }
    assert.equal(machRes.machines[0].activePeers, 1);

    // PiDash collectMachines consumes the exact hub snapshot when supplied via getPoolCapacity/poolCapacity
    const pidashView = collectMachines(
      {
        defaultCwd: root,
        getPiClients: () => new Map(),
        getPoolCapacity: () => capRes,
        resolvePodmanTargetImage: () => null,
        readRemoteMachineImageStatuses: () => ({}),
      } as any,
      root,
      { remoteCaller: false },
    );
    assert.deepEqual(pidashView.local, capRes.local);
    assert.deepEqual(pidashView.remote, capRes.remote);
    assert.deepEqual(pidashView.total, capRes.total);
    assert.equal(pidashView.placementPreference, capRes.placementPreference);
    assert.equal(pidashView.machines[0].activePeers, 1);
  });
});
