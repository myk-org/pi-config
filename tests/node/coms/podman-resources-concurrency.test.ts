import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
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
  formatHostResourcesHint,
  getHostResources,
  getSetting,
  parsePodmanMemorySpec,
  resetHostResourcesCacheForTests,
  setGlobalSettingsPath,
  setHostResourcesForTests,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  CATEGORIES,
  HOST_RESOURCES_HINT_KEYS,
  shouldShowHostResourcesHint,
} from "../../../extensions/orchestrator/settings-tui-helpers.ts";
import { SettingsOverlay } from "../../../extensions/orchestrator/settings-tui.ts";
import {
  buildPeerSpawn,
  checkConcurrentPeerLimit,
  formatPeerDetailLines,
  listActiveSupervisedPeers,
  listStoppedSupervisedPeers,
  parsePeerSandboxResources,
  readActiveSpawnReservations,
  type RegistryRow,
  type SupervisionRecord,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import { attachSupervisionMeta, registerComs } from "../../../extensions/coms/coms-wrapper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const recordingTheme: any = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  bg: (_color: string, text: string) => text,
};

function makeFakeTui(rows = 30): any {
  return {
    terminal: { rows, columns: 120 },
    requestRender: () => {},
  };
}

describe("Podman sandbox resource & concurrency settings schema (#1562)", () => {
  const exampleSettings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "pi-config-settings.example.json"), "utf8"),
  );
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
    setHostResourcesForTests(null);
    clearSettingsCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("defaults coms_peer_sandbox_pids_limit to 512 as global_only", () => {
    assert.equal(SETTINGS_KEYS.coms_peer_sandbox_pids_limit.default, 512);
    assert.equal(SETTINGS_KEYS.coms_peer_sandbox_pids_limit.min, 64);
    assert.equal(SETTINGS_KEYS.coms_peer_sandbox_pids_limit.max, 8192);
    assert.equal(SETTINGS_KEYS.coms_peer_sandbox_pids_limit.global_only, true);
    assert.equal(exampleSettings.coms_peer_sandbox_pids_limit, 512);
  });

  it("defaults coms_max_concurrent_peers to 5 as global_only", () => {
    assert.equal(SETTINGS_KEYS.coms_max_concurrent_peers.default, 5);
    assert.equal(SETTINGS_KEYS.coms_max_concurrent_peers.min, 0);
    assert.equal(SETTINGS_KEYS.coms_max_concurrent_peers.max, 32);
    assert.equal(SETTINGS_KEYS.coms_max_concurrent_peers.global_only, true);
    assert.equal(exampleSettings.coms_max_concurrent_peers, 5);
  });

  it("ignores project overrides for global_only podman resource settings", () => {
    fs.writeFileSync(
      path.join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        coms_peer_sandbox_cpus: 32,
        coms_peer_sandbox_memory: "32g",
        coms_peer_sandbox_pids_limit: 4096,
        coms_max_concurrent_peers: 32,
      }),
    );
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_cpus"), 4);
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_memory"), "4g");
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_pids_limit"), 512);
    assert.equal(getSetting(projectDir, "coms_max_concurrent_peers"), 5);
  });

  it("resolves env overrides for coms_peer_sandbox_pids_limit", () => {
    process.env.PI_COMS_PEER_SANDBOX_PIDS_LIMIT = "2048";
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_pids_limit"), 2048);
  });

  it("resolves env override 0 as unlimited for coms_max_concurrent_peers", () => {
    process.env.PI_COMS_MAX_CONCURRENT_PEERS = "0";
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_max_concurrent_peers"), 0);
  });

  it("rejects out-of-range coms_peer_sandbox_pids_limit values", () => {
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 63).ok, false);
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 8193).ok, false);
    assert.equal(validateSetting("coms_peer_sandbox_pids_limit", 1024).ok, true);
  });

  it("rejects out-of-range coms_max_concurrent_peers values", () => {
    assert.equal(validateSetting("coms_max_concurrent_peers", -1).ok, false);
    assert.equal(validateSetting("coms_max_concurrent_peers", 33).ok, false);
    assert.equal(validateSetting("coms_max_concurrent_peers", 0).ok, true);
    assert.equal(validateSetting("coms_max_concurrent_peers", 12).ok, true);
  });

  it("normalizes valid coms_peer_sandbox_memory strings to lowercase", () => {
    assert.equal(parsePodmanMemorySpec("8G"), "8g");
    assert.equal(parsePodmanMemorySpec("4gb"), "4g");
    assert.equal(parsePodmanMemorySpec("4GiB"), "4g");
    assert.equal(parsePodmanMemorySpec("8192MB"), "8192m");
    assert.equal(parsePodmanMemorySpec("512MiB"), "512m");
    const res = validateSetting("coms_peer_sandbox_memory", "16GiB");
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.value, "16g");
  });

  it("rejects malformed or out-of-range coms_peer_sandbox_memory strings", () => {
    for (const bad of ["", "banana", "0g", "-4g", "64m", "1024g", "4g --privileged"]) {
      assert.equal(validateSetting("coms_peer_sandbox_memory", bad).ok, false, `expected reject for ${bad}`);
    }
  });
});

describe("Cached host resources helper (#1562)", () => {
  afterEach(() => {
    resetHostResourcesCacheForTests();
  });

  it("returns positive integer CPU count from getHostResources", () => {
    const res = getHostResources();
    assert.ok(Number.isInteger(res.cpus) && res.cpus >= 1);
    assert.ok(Number.isInteger(res.totalMemoryGb) && res.totalMemoryGb >= 1);
  });

  it("returns defensive copy so caller mutation does not corrupt cache", () => {
    setHostResourcesForTests({ cpus: 22, totalMemoryGb: 62 });
    const first = getHostResources();
    first.cpus = 999;
    assert.equal(getHostResources().cpus, 22);
  });

  it("formats plural host resources hint string", () => {
    assert.equal(formatHostResourcesHint({ cpus: 22, totalMemoryGb: 62 }), "Host: 22 CPUs · 62 GiB RAM");
  });

  it("formats singular CPU label when host has 1 CPU", () => {
    assert.equal(formatHostResourcesHint({ cpus: 1, totalMemoryGb: 4 }), "Host: 1 CPU · 4 GiB RAM");
  });

  it("shows host resources hint for Coms category", () => {
    assert.equal(shouldShowHostResourcesHint("Coms", [], false), true);
    assert.equal(shouldShowHostResourcesHint("Git", [], false), false);
  });

  it("shows host resources hint in search mode only for resource keys", () => {
    for (const key of HOST_RESOURCES_HINT_KEYS) {
      assert.equal(shouldShowHostResourcesHint("Git", [key], true), true);
    }
    assert.equal(shouldShowHostResourcesHint("Coms", ["coms_dir"], true), false);
  });

  it("renders host hardware hint line inside SettingsOverlay when viewing Coms category", () => {
    initTheme();
    const projectDir = makeTempDir("tui-host-res-");
    fs.mkdirSync(path.join(projectDir, ".git"), { recursive: true });
    setHostResourcesForTests({ cpus: 22, totalMemoryGb: 62 });
    const comsCat = CATEGORIES.find((c) => c.label === "Coms")!;
    const overlay = new SettingsOverlay(
      makeFakeTui(30),
      recordingTheme,
      projectDir,
      undefined,
      "global",
      () => {},
      () => {},
      undefined,
      { categories: [comsCat] },
    );
    const rendered = overlay.render(120).join("\n");
    assert.match(rendered, /Host: 22 CPUs · 62 GiB RAM/);
    fs.rmSync(projectDir, { recursive: true, force: true });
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

  it("validates memory strings within 128m to 512g", () => {
    assert.deepEqual(validatePodmanMemory("4G"), { ok: true, value: "4g" });
    assert.deepEqual(validatePodmanMemory("4gb"), { ok: true, value: "4g" });
    assert.deepEqual(validatePodmanMemory("4GiB"), { ok: true, value: "4g" });
    assert.deepEqual(validatePodmanMemory("128m"), { ok: true, value: "128m" });
    assert.equal(validatePodmanMemory("64m").ok, false);
    assert.equal(validatePodmanMemory("999g").ok, false);
    assert.equal(validatePodmanMemory("bogus").ok, false);
  });

  it("falls back to safe defaults on invalid resource inputs", () => {
    const res = normalizePodmanResources({ cpus: 999, memory: "bad", pidsLimit: 10 });
    assert.equal(res.cpus, DEFAULT_PODMAN_CPUS);
    assert.equal(res.memory, DEFAULT_PODMAN_MEMORY);
    assert.equal(res.pidsLimit, DEFAULT_PIDS_LIMIT);
    assert.equal(res.fallbacks.length, 3);
  });

  it("passes custom cpus, memory, pidsLimit to buildPodmanRunArgs", () => {
    const argv = buildPodmanRunArgs({
      ...baseRunOpts,
      cpus: 8,
      memory: "16g",
      pidsLimit: 2048,
    });
    assert.equal(argv[argv.indexOf("--cpus") + 1], "8");
    assert.equal(argv[argv.indexOf("--memory") + 1], "16g");
    assert.equal(argv[argv.indexOf("--pids-limit") + 1], "2048");
  });

  it("forwards --cpus, --memory, --pids-limit in buildPeerSpawn for podman sandbox", () => {
    const res = buildPeerSpawn("/opt/pi-config/scripts/coms-peer-supervisor.mjs", {
      cname: "worker-1",
      project: "demo",
      cwd: "/tmp/repo",
      sandbox: "podman",
      image: "localhost/pi-peer:abc123def456",
      cpus: 8,
      memory: "16G",
      pidsLimit: 1024,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.command[res.command.indexOf("--cpus") + 1], "8");
    assert.equal(res.command[res.command.indexOf("--memory") + 1], "16g");
    assert.equal(res.command[res.command.indexOf("--pids-limit") + 1], "1024");
  });

  it("omits out-of-range resource flags in buildPeerSpawn", () => {
    const res = buildPeerSpawn("/opt/pi-config/scripts/coms-peer-supervisor.mjs", {
      cname: "worker-1",
      project: "demo",
      sandbox: "podman",
      image: "localhost/pi-peer:abc123def456",
      cpus: 999,
      memory: "invalid-mem",
      pidsLimit: 12,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.command.includes("--cpus"), false);
    assert.equal(res.command.includes("--memory"), false);
    assert.equal(res.command.includes("--pids-limit"), false);
  });

  it("parses valid supervisor resource flags into buildPodmanRunArgs", () => {
    const parsed = parseSupervisorPodmanFlags(["--cpus", "12", "--memory", "16GiB", "--pids-limit", "2048"]);
    assert.equal(parsed.fallbacks.length, 0);
    const argv = buildPodmanRunArgs({ ...baseRunOpts, ...parsed });
    assert.equal(argv[argv.indexOf("--cpus") + 1], "12");
    assert.equal(argv[argv.indexOf("--memory") + 1], "16g");
    assert.equal(argv[argv.indexOf("--pids-limit") + 1], "2048");
  });

  it("falls back to safe defaults when supervisor resource flags are out of range", () => {
    const parsed = parseSupervisorPodmanFlags(["--cpus", "999", "--memory", "bad", "--pids-limit", "10"]);
    assert.equal(parsed.fallbacks.length, 3);
    const argv = buildPodmanRunArgs({ ...baseRunOpts, ...parsed });
    assert.equal(argv[argv.indexOf("--cpus") + 1], String(DEFAULT_PODMAN_CPUS));
    assert.equal(argv[argv.indexOf("--memory") + 1], DEFAULT_PODMAN_MEMORY);
    assert.equal(argv[argv.indexOf("--pids-limit") + 1], String(DEFAULT_PIDS_LIMIT));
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
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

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

  it("forwards configured Podman resource settings during /coms revive", async () => {
    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({
        coms_peer_sandbox: "podman",
        coms_peer_sandbox_cpus: 10,
        coms_peer_sandbox_memory: "16GiB",
        coms_peer_sandbox_pids_limit: 2048,
      }),
    );
    clearSettingsCache();

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => ({
        action: "run",
        imageTag: "localhost/pi-peer:abc123def456",
        targetTag: "localhost/pi-peer:abc123def456",
        usingFallback: false,
        logPath: "/tmp/build.log",
      }),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        const fakeChild: any = Object.assign(new EventEmitter(), { pid: 42424, unref: () => {} });
        return fakeChild;
      }) as any,
    });

    const outcome = await registered.revivePeer({
      project: "demo",
      name: "revived-pod",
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
      sandbox: "podman",
      container: "pi-peer-demo-revived-pod-12345678",
      piSessionId: "sess-123",
    });

    assert.equal(outcome.ok, true);
    assert.equal(spawned.length, 1);
    const argv = spawned[0].args;
    assert.equal(argv[argv.indexOf("--sandbox") + 1], "podman");
    assert.equal(argv[argv.indexOf("--cpus") + 1], "10");
    assert.equal(argv[argv.indexOf("--memory") + 1], "16g");
    assert.equal(argv[argv.indexOf("--pids-limit") + 1], "2048");
    assert.equal(argv[argv.indexOf("--session") + 1], "sess-123");
  });

  it("blocks /coms revive when another Pi process holds a cross-process spawn slot at cap", async () => {
    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_max_concurrent_peers: 1 }),
    );
    clearSettingsCache();

    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    fs.writeFileSync(
      path.join(peersDir, ".slot-other-session.slot"),
      JSON.stringify({
        name: "other-peer",
        project: "demo",
        ownerPid: process.pid,
        token: "other-session",
        createdAt: new Date().toISOString(),
      }),
    );

    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      spawnProcess: (() => {
        spawnCalled = true;
        return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer({
      project: "demo",
      name: "blocked-peer",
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
    });

    assert.equal(outcome.ok, false);
    assert.equal(spawnCalled, false);
    if (!outcome.ok) {
      assert.match(outcome.reason, /1\/1 active: other-peer/);
    }
  });

  it("prunes dead-owner cross-process spawn reservations", () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const deadSlot = path.join(peersDir, ".slot-dead.slot");
    const liveSlot = path.join(peersDir, ".slot-live.slot");
    fs.writeFileSync(deadSlot, JSON.stringify({ name: "dead", project: "demo", ownerPid: 999999, token: "d" }));
    fs.writeFileSync(liveSlot, JSON.stringify({ name: "starting", project: "demo", ownerPid: process.pid, token: "l" }));

    const active = readActiveSpawnReservations(peersDir, new Set(), {
      prune: true,
      isOwnerAlive: (pid) => pid === process.pid,
    });
    assert.equal(active.length, 1);
    assert.equal(active[0].name, "starting");
    assert.equal(fs.existsSync(deadSlot), false);
    assert.equal(fs.existsSync(liveSlot), true);
  });

  it("prunes superseded cross-process spawn reservations once peer is active", () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const supersededSlot = path.join(peersDir, ".slot-superseded.slot");
    fs.writeFileSync(supersededSlot, JSON.stringify({ name: "already-up", project: "demo", ownerPid: process.pid, token: "s" }));

    const active = readActiveSpawnReservations(peersDir, new Set(["demo::already-up"]), {
      prune: true,
      isOwnerAlive: (pid) => pid === process.pid,
    });
    assert.equal(active.length, 0);
    assert.equal(fs.existsSync(supersededSlot), false);
  });

  it("fails closed when cross-process cap lock acquisition times out", async () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    // Hold the cap lock with a live owner PID (process.pid) so acquisition times out.
    fs.writeFileSync(
      path.join(peersDir, ".spawn-cap.lock"),
      JSON.stringify({ pid: process.pid, token: "held-by-other" }),
    );

    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      spawnCapLockTimeoutMs: 30,
      spawnProcess: (() => {
        spawnCalled = true;
        return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer({
      project: "demo",
      name: "timeout-peer",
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
    });

    assert.equal(outcome.ok, false);
    assert.equal(spawnCalled, false);
    if (!outcome.ok) {
      assert.match(outcome.reason, /timed out acquiring concurrent peer cap lock/);
    }
  });

  it("fails closed when peersDir cannot be created as a directory", async () => {
    // Make `peers` a regular file so mkdirSync/slot reservation cannot succeed.
    fs.writeFileSync(path.join(comsDir, "peers"), "not-a-directory");

    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      registerSignalHandlers: false,
      spawnCapLockTimeoutMs: 30,
      spawnProcess: (() => {
        spawnCalled = true;
        return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer({
      project: "demo",
      name: "unwritable-peer",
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
    });

    assert.equal(outcome.ok, false);
    assert.equal(spawnCalled, false);
    if (!outcome.ok) {
      assert.match(outcome.reason, /failed to prepare supervision directory/);
    }
  });
});

describe("Concurrent supervised peer limit enforcement (#1562)", () => {
  it("excludes interactive user TUI sessions without supervision records", () => {
    const liveRows: RegistryRow[] = [
      {
        project: "demo",
        name: "interactive-tui",
        pid: 1001,
        cwd: "/tmp/repo",
        purpose: "",
        endpoint: "/tmp/s1",
        busy: false,
        queueDepth: 0,
        contextUsedPct: 10,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
        origin: "auto",
      },
      {
        project: "demo",
        name: "worker-1",
        pid: 2001,
        cwd: "/tmp/repo",
        purpose: "work",
        endpoint: "/tmp/s2",
        busy: false,
        queueDepth: 0,
        contextUsedPct: 10,
        startedAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      },
    ];
    const records: SupervisionRecord[] = [
      { cname: "worker-1", project: "demo", pid: 9001, childPid: 2001, startedAt: new Date().toISOString() },
    ];
    const active = listActiveSupervisedPeers(records, liveRows, { isSupervisorAlive: (pid) => pid === 9001 });
    assert.equal(active.length, 1);
    assert.equal(active[0].name, "worker-1");
  });

  it("ignores retired supervision records when counting active supervised peers", () => {
    const records: SupervisionRecord[] = [
      {
        cname: "stopped-peer",
        project: "demo",
        pid: 9001,
        childPid: 2001,
        startedAt: "2026-11-29T00:00:00.000Z",
        exitedAt: "2026-11-29T00:05:00.000Z",
      },
    ];
    const active = listActiveSupervisedPeers(records, [], { isSupervisorAlive: () => true });
    assert.equal(active.length, 0);
  });

  it("blocks spawn when active supervised peers reach cap", () => {
    const check = checkConcurrentPeerLimit({
      maxConcurrentPeers: 2,
      activeSupervised: [
        { name: "peer-a", project: "demo" },
        { name: "peer-b", project: "other" },
      ],
      targetName: "peer-c",
      targetProject: "demo",
    });
    assert.equal(check.allowed, false);
    if (check.allowed) return;
    assert.match(check.message, /2\/2 active/);
    assert.match(check.message, /peer-a/);
    assert.match(check.message, /peer-b·other/);
    assert.match(check.message, /coms_peer_kill/);
    assert.match(check.message, /coms_max_concurrent_peers/);
  });

  it("allows unlimited spawns when coms_max_concurrent_peers is 0", () => {
    const check = checkConcurrentPeerLimit({
      maxConcurrentPeers: 0,
      activeSupervised: Array.from({ length: 10 }, (_, i) => ({ name: `peer-${i}`, project: "demo" })),
      targetName: "peer-10",
      targetProject: "demo",
    });
    assert.equal(check.allowed, true);
  });

  it("counts in-flight spawns against concurrent peer cap", () => {
    const check = checkConcurrentPeerLimit({
      maxConcurrentPeers: 2,
      activeSupervised: [{ name: "peer-1", project: "demo" }],
      inFlightPeers: [{ name: "peer-2", project: "demo" }],
      targetName: "peer-3",
      targetProject: "demo",
    });
    assert.equal(check.allowed, false);
  });
});

describe("Supervision resource attachment & TUI/PiDash projection (#1562)", () => {
  it("parses valid persisted PeerSandboxResources objects", () => {
    assert.deepEqual(
      parsePeerSandboxResources({ cpus: 8, memory: "16G", pidsLimit: 1024 }),
      { cpus: 8, memory: "16g", pidsLimit: 1024 },
    );
    assert.equal(parsePeerSandboxResources({ cpus: 0, memory: "4g", pidsLimit: 512 }), null);
    assert.equal(parsePeerSandboxResources(null), null);
  });

  it("attaches resources only when container identity matches supervision record", () => {
    const podRow: RegistryRow = {
      project: "demo",
      name: "pod-peer",
      pid: 1,
      cwd: "/tmp/ws",
      purpose: "work",
      endpoint: "/tmp/s1",
      busy: false,
      queueDepth: 0,
      contextUsedPct: 12,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      container: "pi-peer-demo-pod-peer-12345678",
    };
    const nativeRow: RegistryRow = {
      ...podRow,
      name: "native-peer",
      container: null,
    };
    const records: SupervisionRecord[] = [
      {
        cname: "pod-peer",
        project: "demo",
        pid: 4000,
        childPid: 4001,
        sandbox: "podman",
        container: "pi-peer-demo-pod-peer-12345678",
        resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
      },
      {
        cname: "native-peer",
        project: "demo",
        pid: 4002,
        childPid: 4003,
        sandbox: "podman",
        container: "pi-peer-demo-native-peer-87654321",
        resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
      },
    ];
    attachSupervisionMeta([podRow, nativeRow], records);
    assert.deepEqual(podRow.resources, { cpus: 8, memory: "16g", pidsLimit: 1024 });
    assert.equal(nativeRow.resources, undefined);
  });

  it("preserves resources on stopped Podman peers from listStoppedSupervisedPeers", () => {
    const stopped = listStoppedSupervisedPeers(
      [
        {
          cname: "stopped-pod",
          project: "demo",
          pid: 4000,
          sandbox: "podman",
          container: "pi-peer-demo-stopped-pod-12345678",
          resources: { cpus: 6, memory: "12g", pidsLimit: 1024 },
          startedAt: "2026-11-29T00:00:00.000Z",
          exitedAt: "2026-11-29T00:10:00.000Z",
        },
      ],
      [],
    );
    assert.equal(stopped.length, 1);
    assert.deepEqual(stopped[0].resources, { cpus: 6, memory: "12g", pidsLimit: 1024 });
    assert.match(formatPeerDetailLines(stopped[0]).join("\n"), /resources 6 CPUs · 12g RAM · 1024 PIDs/);
  });

  it("renders resources line in formatPeerDetailLines when present", () => {
    const row: RegistryRow = {
      project: "demo",
      name: "pod-peer",
      pid: 1,
      cwd: "/tmp/ws",
      purpose: "work",
      endpoint: "/tmp/s1",
      busy: false,
      queueDepth: 0,
      contextUsedPct: 12,
      startedAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      container: "pi-peer-demo-pod-peer-12345678",
      resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
    };
    const detail = formatPeerDetailLines(row).join("\n");
    assert.match(detail, /resources 8 CPUs · 16g RAM · 1024 PIDs/);
  });

  it("propagates resources, activeSupervisedPeers, maxConcurrentPeers in buildPidashComsPeersPayload", () => {
    const payload = buildPidashComsPeersPayload({
      rows: [
        {
          project: "demo",
          name: "pod-peer",
          cwd: "/tmp/ws",
          purpose: "work",
          endpoint: "/tmp/s1",
          busy: false,
          queueDepth: 0,
          contextUsedPct: 20,
          container: "pi-peer-demo-pod-peer-12345678",
          resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
        },
      ],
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
