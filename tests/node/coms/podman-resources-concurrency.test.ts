import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  DEFAULT_PIDS_LIMIT,
  DEFAULT_PODMAN_CPUS,
  DEFAULT_PODMAN_MEMORY,
  buildPodmanRunArgs,
  normalizePodmanResources,
  parseSupervisorPodmanFlags,
  validatePodmanMemory,
} from "../../../scripts/podman-peer-image.mjs";
import {
  SETTINGS_KEYS,
  clearSettingsCache,
  getHostResources,
  getSetting,
  parsePodmanMemorySpec,
  resetHostResourcesCacheForTests,
  setGlobalSettingsPath,
  setHostResourcesForTests,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import { HOST_RESOURCES_HINT_KEYS, shouldShowHostResourcesHint } from "../../../extensions/orchestrator/settings-tui-helpers.ts";
import {
  buildPeerSpawn,
  checkConcurrentPeerLimit,
  listActiveSupervisedPeers,
  listStoppedSupervisedPeers,
  parsePeerSandboxResources,
  readActiveSpawnReservations,
  type RegistryRow,
  type SupervisionRecord,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import { attachSupervisionMeta, registerComs } from "../../../extensions/coms/coms-wrapper.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakePi(): any {
  return {
    registerCommand: () => {},
    registerTool: () => {},
    registerFlag: () => {},
    registerShortcut: () => {},
    registerMessageRenderer: () => {},
    on: () => {},
    events: { on: () => () => {}, emit: () => {} },
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: () => {},
    getFlag: () => undefined,
    appendEntry: () => {},
  };
}

function makeStoppedRow(repoDir: string, overrides: Partial<RegistryRow> = {}): RegistryRow {
  return {
    project: "demo",
    name: "peer",
    pid: null,
    cwd: repoDir,
    purpose: "work",
    endpoint: "",
    busy: false,
    queueDepth: null,
    contextUsedPct: null,
    startedAt: null,
    heartbeatAt: null,
    stopped: true,
    sandbox: "off",
    ...overrides,
  };
}

describe("Podman sandbox resource & concurrency settings (#1562)", () => {
  let projectDir: string;
  let globalDir: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "PI_COMS_PEER_SANDBOX_CPUS",
    "PI_COMS_PEER_SANDBOX_MEMORY",
    "PI_COMS_PEER_SANDBOX_PIDS_LIMIT",
    "PI_COMS_MAX_CONCURRENT_PEERS",
  ];

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    projectDir = makeTempDir("podman-res-proj-");
    fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(projectDir, ".pi"), { recursive: true });
    globalDir = makeTempDir("podman-res-global-");
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    setGlobalSettingsPath(null);
    resetHostResourcesCacheForTests();
    clearSettingsCache();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("enforces global_only defaults, ignores project overrides, and honors env overrides", () => {
    assert.equal(SETTINGS_KEYS.coms_peer_sandbox_pids_limit.global_only, true);
    assert.equal(SETTINGS_KEYS.coms_max_concurrent_peers.global_only, true);

    fs.writeFileSync(
      path.join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ coms_peer_sandbox_cpus: 32, coms_peer_sandbox_memory: "32g", coms_peer_sandbox_pids_limit: 4096, coms_max_concurrent_peers: 32 }),
    );
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_cpus"), 4);
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_memory"), "4g");
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_pids_limit"), 512);
    assert.equal(getSetting(projectDir, "coms_max_concurrent_peers"), 5);

    process.env.PI_COMS_PEER_SANDBOX_PIDS_LIMIT = "2048";
    process.env.PI_COMS_MAX_CONCURRENT_PEERS = "0";
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_pids_limit"), 2048);
    assert.equal(getSetting(projectDir, "coms_max_concurrent_peers"), 0);
  });

  it("validates resource ranges, normalizes memory specs, and caches defensive host resources", () => {
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 63).ok, false);
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 8193).ok, false);
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 1024).ok, true);
    assert.equal(validateSetting("coms_max_concurrent_peers", -1).ok, false);
    assert.equal(validateSetting("coms_max_concurrent_peers", 33).ok, false);
    assert.equal(validateSetting("coms_max_concurrent_peers", 0).ok, true);

    assert.equal(parsePodmanMemorySpec("4GiB"), "4g");
    assert.equal(parsePodmanMemorySpec("512MiB"), "512m");
    const mem = validateSetting("coms_peer_sandbox_memory", "16GiB");
    assert.equal(mem.ok, true);
    if (mem.ok) assert.equal(mem.value, "16g");
    for (const bad of ["", "banana", "0g", "-4g", "64m", "1024g", "4g --privileged"]) {
      assert.equal(validateSetting("coms_peer_sandbox_memory", bad).ok, false, `expected reject for ${bad}`);
    }

    setHostResourcesForTests({ cpus: 22, totalMemoryGb: 62 });
    const copy = getHostResources();
    copy.cpus = 999;
    assert.equal(getHostResources().cpus, 22);
    assert.equal(shouldShowHostResourcesHint("Coms", [], false), true);
    assert.equal(shouldShowHostResourcesHint("Git", [], false), false);
    assert.equal(shouldShowHostResourcesHint("Git", [[...HOST_RESOURCES_HINT_KEYS][0]], true), true);
    assert.equal(shouldShowHostResourcesHint("Coms", ["coms_dir"], true), false);
  });
});

describe("Podman resource validation & supervisor argv forwarding (#1562)", () => {
  const baseRunOpts = {
    imageTag: "localhost/pi-peer:abc123def456",
    piConfigDir: "/opt/host-pi-config",
    agentDir: "/tmp/sandbox/agent-dir",
    entrypointPath: "/opt/host-pi-config/scripts/podman-peer-entrypoint.sh",
    gitconfigSeedPath: "/tmp/sandbox/gitconfig.seed",
    workspacePath: "/tmp/sandbox/workspace",
    comsDir: "/tmp/coms",
    cname: "worker",
    project: "demo",
    uid: 1000,
    gid: 1000,
  };

  it("validates memory, normalizes invalid inputs to safe defaults, and wires supervisor/podman argv", () => {
    assert.deepEqual(validatePodmanMemory("4GiB"), { ok: true, value: "4g" });
    assert.equal(validatePodmanMemory("64m").ok, false);
    assert.equal(validatePodmanMemory("999g").ok, false);

    const norm = normalizePodmanResources({ cpus: 999, memory: "bad", pidsLimit: 10 });
    assert.equal(norm.cpus, DEFAULT_PODMAN_CPUS);
    assert.equal(norm.memory, DEFAULT_PODMAN_MEMORY);
    assert.equal(norm.pidsLimit, DEFAULT_PIDS_LIMIT);
    assert.equal(norm.fallbacks.length, 3);

    const validSpawn = buildPeerSpawn("/opt/pi-config/scripts/coms-peer-supervisor.mjs", {
      cname: "worker-1", project: "demo", cwd: "/tmp/repo", sandbox: "podman",
      image: "localhost/pi-peer:abc123def456", cpus: 8, memory: "16G", pidsLimit: 1024,
    });
    assert.equal(validSpawn.ok, true);
    if (validSpawn.ok) {
      assert.equal(validSpawn.command[validSpawn.command.indexOf("--cpus") + 1], "8");
      assert.equal(validSpawn.command[validSpawn.command.indexOf("--memory") + 1], "16g");
      assert.equal(validSpawn.command[validSpawn.command.indexOf("--pids-limit") + 1], "1024");
    }

    const badSpawn = buildPeerSpawn("/opt/pi-config/scripts/coms-peer-supervisor.mjs", {
      cname: "worker-1", project: "demo", sandbox: "podman",
      image: "localhost/pi-peer:abc123def456", cpus: 999, memory: "bad", pidsLimit: 12,
    });
    assert.equal(badSpawn.ok, true);
    if (badSpawn.ok) {
      assert.equal(badSpawn.command.includes("--cpus"), false);
      assert.equal(badSpawn.command.includes("--memory"), false);
      assert.equal(badSpawn.command.includes("--pids-limit"), false);
    }

    const parsedValid = parseSupervisorPodmanFlags(["--cpus", "12", "--memory", "16GiB", "--pids-limit", "2048"]);
    const argvValid = buildPodmanRunArgs({ ...baseRunOpts, ...parsedValid });
    assert.equal(argvValid[argvValid.indexOf("--cpus") + 1], "12");
    assert.equal(argvValid[argvValid.indexOf("--memory") + 1], "16g");
    assert.equal(argvValid[argvValid.indexOf("--pids-limit") + 1], "2048");

    const parsedBad = parseSupervisorPodmanFlags(["--cpus", "999", "--memory", "bad", "--pids-limit", "10"]);
    assert.equal(parsedBad.fallbacks.length, 3);
    const argvFallback = buildPodmanRunArgs({ ...baseRunOpts, ...parsedBad });
    assert.equal(argvFallback[argvFallback.indexOf("--cpus") + 1], String(DEFAULT_PODMAN_CPUS));
    assert.equal(argvFallback[argvFallback.indexOf("--memory") + 1], DEFAULT_PODMAN_MEMORY);
    assert.equal(argvFallback[argvFallback.indexOf("--pids-limit") + 1], String(DEFAULT_PIDS_LIMIT));
  });
});

describe("/coms revive forwarding & cross-process spawn cap (#1562)", () => {
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;

  beforeEach(() => {
    comsDir = makeTempDir("coms-revive-dir-");
    globalDir = makeTempDir("coms-revive-global-");
    repoDir = makeTempDir("coms-revive-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("forwards configured Podman resource settings during /coms revive", async () => {
    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_peer_sandbox: "podman", coms_peer_sandbox_cpus: 10, coms_peer_sandbox_memory: "16GiB", coms_peer_sandbox_pids_limit: 2048 }),
    );
    clearSettingsCache();

    const spawned: string[][] = [];
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => ({ action: "run", imageTag: "localhost/pi-peer:abc123def456", targetTag: "localhost/pi-peer:abc123def456", usingFallback: false, logPath: "/tmp/b.log" }),
      spawnProcess: ((_cmd: string, args: readonly string[]) => {
        spawned.push([...args]);
        return Object.assign(new EventEmitter(), { pid: 42424, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer(makeStoppedRow(repoDir, {
      name: "revived-pod", sandbox: "podman", container: "pi-peer-demo-revived-pod-12345678", piSessionId: "sess-123",
    }));
    assert.equal(outcome.ok, true);
    assert.equal(spawned.length, 1);
    const argv = spawned[0];
    assert.equal(argv[argv.indexOf("--sandbox") + 1], "podman");
    assert.equal(argv[argv.indexOf("--cpus") + 1], "10");
    assert.equal(argv[argv.indexOf("--memory") + 1], "16g");
    assert.equal(argv[argv.indexOf("--pids-limit") + 1], "2048");
    assert.equal(argv[argv.indexOf("--session") + 1], "sess-123");
  });

  it("blocks /coms revive at cap across processes and prunes dead/superseded reservations", async () => {
    fs.writeFileSync(path.join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_max_concurrent_peers: 1 }));
    clearSettingsCache();

    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    fs.writeFileSync(
      path.join(peersDir, ".slot-other-session.slot"),
      JSON.stringify({ name: "other-peer", project: "demo", ownerPid: process.pid, token: "other-session", createdAt: new Date().toISOString() }),
    );
    fs.writeFileSync(path.join(peersDir, ".slot-dead.slot"), JSON.stringify({ name: "dead", project: "demo", ownerPid: 999999, token: "d" }));
    fs.writeFileSync(path.join(peersDir, ".slot-superseded.slot"), JSON.stringify({ name: "up", project: "demo", ownerPid: process.pid, token: "s" }));

    const active = readActiveSpawnReservations(peersDir, new Set(["demo::up"]), {
      prune: true,
      isOwnerAlive: (pid) => pid === process.pid,
    });
    assert.deepEqual(active.map((r) => r.name), ["other-peer"]);
    assert.equal(fs.existsSync(path.join(peersDir, ".slot-dead.slot")), false);
    assert.equal(fs.existsSync(path.join(peersDir, ".slot-superseded.slot")), false);

    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      spawnProcess: (() => { spawnCalled = true; return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} }); }) as any,
    });

    const blocked = await registered.revivePeer(makeStoppedRow(repoDir, { name: "blocked-peer" }));
    assert.equal(blocked.ok, false);
    assert.equal(spawnCalled, false);
    if (!blocked.ok) assert.match(blocked.reason, /1\/1 active: other-peer/);
  });

  it("fails closed on cross-process cap lock timeout and unwritable peersDir", async () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    fs.writeFileSync(path.join(peersDir, ".spawn-cap.lock"), JSON.stringify({ pid: process.pid, token: "held" }));

    let spawnCalled = false;
    const mkReg = (dir: string) => registerComs(makeFakePi(), {
      comsDir: dir,
      registerSignalHandlers: false,
      spawnCapLockTimeoutMs: 30,
      spawnProcess: (() => { spawnCalled = true; return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} }); }) as any,
    });

    const timedOut = await mkReg(comsDir).revivePeer(makeStoppedRow(repoDir, { name: "timeout-peer" }));
    assert.equal(timedOut.ok, false);
    if (!timedOut.ok) assert.match(timedOut.reason, /timed out acquiring concurrent peer cap lock/);

    const badComs = makeTempDir("coms-bad-peers-");
    fs.writeFileSync(path.join(badComs, "peers"), "not-a-directory");
    const unwritable = await mkReg(badComs).revivePeer(makeStoppedRow(repoDir, { name: "unwritable-peer" }));
    assert.equal(unwritable.ok, false);
    if (!unwritable.ok) assert.match(unwritable.reason, /failed to prepare supervision directory/);
    assert.equal(spawnCalled, false);
  });
});

describe("Concurrent peer cap & supervision resource projection (#1562)", () => {
  it("counts only active supervised peers and enforces concurrent cap (with 0=unlimited and in-flight)", () => {
    const liveRows: RegistryRow[] = [
      makeStoppedRow("/tmp/repo", { name: "interactive-tui", pid: 1001, stopped: false, origin: "auto" }),
      makeStoppedRow("/tmp/repo", { name: "worker-1", pid: 2001, stopped: false }),
    ];
    const records: SupervisionRecord[] = [
      { cname: "worker-1", project: "demo", pid: 9001, childPid: 2001, startedAt: new Date().toISOString() },
      { cname: "stopped", project: "demo", pid: 9002, childPid: 2002, startedAt: "2026-11-29T00:00:00.000Z", exitedAt: "2026-11-29T00:05:00.000Z" },
    ];
    const active = listActiveSupervisedPeers(records, liveRows, { isSupervisorAlive: (pid) => pid === 9001 || pid === 9002 });
    assert.deepEqual(active.map((a) => a.name), ["worker-1"]);

    const capped = checkConcurrentPeerLimit({
      maxConcurrentPeers: 2,
      activeSupervised: [{ name: "peer-a", project: "demo" }],
      inFlightPeers: [{ name: "peer-b", project: "other" }],
      targetName: "peer-c",
      targetProject: "demo",
    });
    assert.equal(capped.allowed, false);
    if (!capped.allowed) {
      assert.match(capped.message, /2\/2 active/);
      assert.match(capped.message, /peer-a/);
      assert.match(capped.message, /peer-b·other/);
    }

    assert.equal(
      checkConcurrentPeerLimit({
        maxConcurrentPeers: 0,
        activeSupervised: Array.from({ length: 10 }, (_, i) => ({ name: `p-${i}`, project: "demo" })),
        targetName: "p-10",
        targetProject: "demo",
      }).allowed,
      true,
    );
  });

  it("parses resources, attaches only on container match, and projects to stopped peers and PiDash", () => {
    assert.deepEqual(parsePeerSandboxResources({ cpus: 8, memory: "16G", pidsLimit: 1024 }), { cpus: 8, memory: "16g", pidsLimit: 1024 });
    assert.equal(parsePeerSandboxResources({ cpus: 0, memory: "4g", pidsLimit: 512 }), null);

    const podRow = makeStoppedRow("/tmp/ws", { name: "pod-peer", pid: 1, stopped: false, container: "pi-peer-demo-pod-peer-12345678" });
    const nativeRow = makeStoppedRow("/tmp/ws", { name: "native-peer", pid: 2, stopped: false, container: null });
    const records: SupervisionRecord[] = [
      { cname: "pod-peer", project: "demo", pid: 4000, childPid: 4001, sandbox: "podman", container: "pi-peer-demo-pod-peer-12345678", resources: { cpus: 8, memory: "16g", pidsLimit: 1024 } },
      { cname: "native-peer", project: "demo", pid: 4002, childPid: 4003, sandbox: "podman", container: "pi-peer-demo-native-peer-87654321", resources: { cpus: 8, memory: "16g", pidsLimit: 1024 } },
    ];
    attachSupervisionMeta([podRow, nativeRow], records);
    assert.deepEqual(podRow.resources, { cpus: 8, memory: "16g", pidsLimit: 1024 });
    assert.equal(nativeRow.resources, undefined);

    const stopped = listStoppedSupervisedPeers(
      [{ cname: "stopped-pod", project: "demo", pid: 4000, sandbox: "podman", container: "pi-peer-demo-stopped-pod-12345678", resources: { cpus: 6, memory: "12g", pidsLimit: 1024 }, exitedAt: "2026-11-29T00:10:00.000Z" }],
      [],
    );
    assert.deepEqual(stopped[0].resources, { cpus: 6, memory: "12g", pidsLimit: 1024 });

    const payload = buildPidashComsPeersPayload({
      rows: [{ project: "demo", name: "pod-peer", cwd: "/tmp/ws", purpose: "work", endpoint: "/tmp/s1", busy: false, queueDepth: 0, contextUsedPct: 20, container: "pi-peer-demo-pod-peer-12345678", resources: { cpus: 8, memory: "16g", pidsLimit: 1024 } }],
      cards: [],
      supervisedKeys: new Set(["demo::pod-peer"]),
      self: { name: "main", project: "demo", endpoint: "/tmp/self" },
      scope: "all",
      ownProject: "demo",
      activeSupervisedPeers: 2,
      maxConcurrentPeers: 5,
    });
    assert.equal(payload.activeSupervisedPeers, 2);
    assert.equal(payload.maxConcurrentPeers, 5);
    assert.deepEqual(payload.peers[0].resources, { cpus: 8, memory: "16g", pidsLimit: 1024 });
  });
});
