import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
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
} from "../../../extensions/coms/coms-peers.ts";
import { formatComsMachinesPlainText } from "../../../extensions/coms/coms-machines-ui.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getSetting,
  setGlobalSettingsPath,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import { testMutateSetting as updateSetting } from "../helpers/settings-auth.js";
import { CATEGORIES } from "../../../extensions/orchestrator/settings-tui-helpers.ts";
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
  it("registers coms_peer_placement_preference in settings-keys.json, example config, TUI, and PiDash", () => {
    const def = SETTINGS_KEYS.coms_peer_placement_preference;
    assert.ok(def, "coms_peer_placement_preference missing from SETTINGS_KEYS");
    assert.equal(def.type, "string");
    assert.deepEqual(def.enum, ["local", "remote"]);
    assert.equal(def.default, "local");
    assert.equal(def.env, "PI_COMS_PEER_PLACEMENT_PREFERENCE");
    assert.equal(def.global_only, true);
    assert.equal(def.group, "Coms");

    const examplePath = path.join(import.meta.dirname, "../../../pi-config-settings.example.json");
    const example = JSON.parse(fs.readFileSync(examplePath, "utf8")) as Record<string, unknown>;
    assert.equal(example.coms_peer_placement_preference, "local");

    const comsCat = CATEGORIES.find((c) => c.label === "Coms");
    assert.ok(comsCat?.keys.includes("coms_peer_placement_preference"));

    const root = makeTempDir("pi-pref-schema-");
    const globalFile = path.join(root, "global-settings.json");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    fs.writeFileSync(globalFile, "{}\n", "utf8");
    setGlobalSettingsPath(globalFile);
    clearSettingsCache();

    // Default is "local"
    assert.equal(getSetting(repoDir, "coms_peer_placement_preference"), "local");

    // Project scope rejected (global_only)
    assert.equal(updateSetting(repoDir, "project", "coms_peer_placement_preference", "remote").ok, false);
    assert.equal(validateSetting("coms_peer_placement_preference", "remote").ok, true);
    assert.equal(validateSetting("coms_peer_placement_preference", "invalid").ok, false);

    // Global update persists and surfaces in PiDash SettingsPanel payload
    assert.equal(updateSetting(repoDir, "global", "coms_peer_placement_preference", "remote").ok, true);
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "coms_peer_placement_preference"), "remote");

    const payload = buildSettingsPayload(repoDir, "global");
    const keyEntry = payload.keys.find((k) => k.key === "coms_peer_placement_preference");
    assert.ok(keyEntry, "coms_peer_placement_preference missing from PiDash SettingsPanel payload");
    assert.equal(keyEntry.effective, "remote");
    assert.deepEqual(keyEntry.enum, ["local", "remote"]);
    assert.equal(keyEntry.globalOnly, true);

    // Env overrides global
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

    // Disabled remote pool drops remoteMax to 0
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
  it("tracks local and remote spawn slots independently without cross-counting", async () => {
    const fakeHub: any = {
      getSessions: () => [],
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

    // Reserve 2 remote slots on mediaserver (max 2)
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

    // 3rd remote slot on mediaserver is rejected at 2/2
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

    // Local pool (max 1) is completely unaffected by the 2 remote slots!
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

    // 2nd local slot is rejected at 1/1
    const l2: any = await handler.onRpc!(hostCtx, {
      type: "rpc.request",
      msgId: "l2",
      domain: "coms",
      method: "slot.reserve",
      params: { name: "loc-2", project: "demo", machine: "local", maxConcurrentPeers: 1 },
    });
    assert.equal(l2.allowed, false);
    assert.equal(l2.activeCount, 1);

    // Coordination snapshot reports per-machine counts cleanly
    const snap = handler.getCoordinationSnapshot();
    assert.equal(snap.activeSupervisedPeers, 3);
    assert.equal(snap.activeLocalSupervisedPeers, 1);
    assert.deepEqual(snap.activePeersByMachine, { local: 1, mediaserver: 2 });

    // Idempotent renewal preserves machine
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
});

describe("coms_peer_spawn mechanical placement, spillover & explicit override (#1970)", () => {
  async function setupSpawnHarness(cfg: {
    localMax: number;
    placementPreference: "local" | "remote";
    remoteMachinesEnabled: boolean;
    machines: RemoteMachineRecord[];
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

    const server = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    activeServers.push(server);

    const localSpawns: string[] = [];
    const remoteSpawns: Array<{ cname: string; machine: string }> = [];
    const localChildren = new Map<string, ReturnType<typeof makeFakeChild>>();
    let nextPid = 50000;

    const fake = makeFakePi();
    registerComs(fake.pi, {
      wsHubUrl: `ws://127.0.0.1:${server.port}/ws/peer`,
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
      spawnTool,
      localSpawns,
      remoteSpawns,
      localChildren,
    };
  }

  it("preference='local': fills local first, spills over to remote, rejects with combined breakdown, and wakes waitlist on release", async () => {
    const h = await setupSpawnHarness({
      localMax: 2,
      placementPreference: "local",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 2, enabled: true })],
    });

    // Peers 1-2 go local
    for (const cname of ["p1", "p2"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }
    assert.deepEqual(h.localSpawns, ["p1", "p2"]);
    assert.deepEqual(h.remoteSpawns, []);

    // Peers 3-4 spill over to mediaserver
    for (const cname of ["p3", "p4"]) {
      const res = await h.spawnTool.execute("id", { cname, cwd: h.repoDir });
      assert.equal(res.details.ok, true);
    }
    assert.deepEqual(h.remoteSpawns, [
      { cname: "p3", machine: "mediaserver" },
      { cname: "p4", machine: "mediaserver" },
    ]);

    // Peer 5 hits combined cap 4/4 (local 2/2, mediaserver 2/2) and registers on waitlist
    const full = await h.spawnTool.execute("id", { cname: "p5", cwd: h.repoDir });
    assert.equal(full.isError, true);
    assert.match(full.content[0].text, /4\/4 peers active: local 2\/2, mediaserver 2\/2/);
    assert.ok(full.content[0].text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX));

    // Releasing a local peer frees a pool slot and wakes the waitlist
    h.localChildren.get("p1")!.emit("exit", 0, null);
    await waitFor(() => h.fake.sentUserMessages.length === 1);
    assert.match(h.fake.sentUserMessages[0]!.content, /p5/);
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

    // 21st peer spills over to local!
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

  it("honors explicit machine='local' and machine='<alias>' pins without spillover", async () => {
    const h = await setupSpawnHarness({
      localMax: 1,
      placementPreference: "remote",
      remoteMachinesEnabled: true,
      machines: [makeMachine({ alias: "mediaserver", maxPeers: 1, enabled: true })],
    });

    // Explicit machine='local' bypasses preference='remote' and uses local
    const loc1 = await h.spawnTool.execute("id", { cname: "pinned-loc-1", cwd: h.repoDir, machine: "local" });
    assert.equal(loc1.details.ok, true);
    assert.deepEqual(h.localSpawns, ["pinned-loc-1"]);

    // 2nd explicit machine='local' rejects instead of spilling to mediaserver
    const loc2 = await h.spawnTool.execute("id", { cname: "pinned-loc-2", cwd: h.repoDir, machine: "local" });
    assert.equal(loc2.isError, true);
    assert.deepEqual(h.remoteSpawns, []);

    // Explicit machine='mediaserver' uses mediaserver without being blocked by full local pool
    const rem1 = await h.spawnTool.execute("id", { cname: "pinned-rem-1", cwd: h.repoDir, machine: "mediaserver" });
    assert.equal(rem1.details.ok, true);
    assert.deepEqual(h.remoteSpawns, [{ cname: "pinned-rem-1", machine: "mediaserver" }]);

    // 2nd explicit machine='mediaserver' rejects at mediaserver cap
    const rem2 = await h.spawnTool.execute("id", { cname: "pinned-rem-2", cwd: h.repoDir, machine: "mediaserver" });
    assert.equal(rem2.isError, true);
    assert.match(rem2.content[0].text, /mediaserver/);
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

    // Remote caller still sees pool capacity breakdown while hubToken stays redacted
    const remoteView = collectMachines(deps, repoDir, { remoteCaller: true });
    assert.deepEqual(remoteView.total, { active: 3, max: 40 });
    assert.equal(remoteView.placementPreference, "remote");
    assert.equal("hubToken" in remoteView, false);

    // /coms-machines plain-text summary includes combined pool capacity and placement preference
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
});
