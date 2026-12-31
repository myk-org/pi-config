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
  parseSupervisorPodmanFlags,
} from "../../../scripts/podman-peer-image.mjs";
import {
  clearSettingsCache,
  getSetting,
  resetHostResourcesCacheForTests,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import {
  type RegistryRow,
} from "../../../extensions/coms/coms-peers.ts";
import {
  fetchWsHubComsSnapshot,
  reserveWsHubSpawnSlot,
} from "../../../extensions/coms/coms-registry.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";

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

  it("lets no project change the sandbox or its limits", () => {
    fs.writeFileSync(path.join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_peer_sandbox: "podman" }));
    fs.writeFileSync(
      path.join(projectDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({ coms_peer_sandbox: "off", coms_peer_sandbox_base_image: "evil.example/base:1", coms_peer_sandbox_cpus: 32, coms_peer_sandbox_memory: "32g", coms_peer_sandbox_pids_limit: 4096, coms_max_concurrent_peers: 32 }),
    );
    clearSettingsCache();
    assert.equal(getSetting(projectDir, "coms_peer_sandbox"), "podman");
    assert.notEqual(getSetting(projectDir, "coms_peer_sandbox_base_image"), "evil.example/base:1");
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_cpus"), 4);
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_memory"), "4g");
    assert.equal(getSetting(projectDir, "coms_peer_sandbox_pids_limit"), 512);
    assert.equal(getSetting(projectDir, "coms_max_concurrent_peers"), 5);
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

  it("limits the container, also when a limit is invalid", () => {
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

describe("/coms revive forwarding & cross-process spawn cap (#1562, #1934)", () => {
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;
  let wsServer: Awaited<ReturnType<typeof startPiWsServer>>;
  let wsHubUrl: string;

  beforeEach(async () => {
    comsDir = makeTempDir("coms-revive-dir-");
    globalDir = makeTempDir("coms-revive-global-");
    repoDir = makeTempDir("coms-revive-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
  });

  afterEach(async () => {
    await wsServer?.stop();
    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  it("blocks /coms revive at cap across processes via pi-ws-server and prunes dead-PID slots", async () => {
    fs.writeFileSync(path.join(globalDir, "pi-config-settings.json"), JSON.stringify({ coms_max_concurrent_peers: 1 }));
    clearSettingsCache();

    // Seed a live slot + a dead-PID slot on pi-ws-server (zero peersDir disk files)
    const liveSlot = await reserveWsHubSpawnSlot(
      { name: "other-peer", project: "demo", ownerPid: process.pid, token: "other-session" },
      { wsHubUrl },
    );
    assert.equal(liveSlot?.allowed, true);
    await reserveWsHubSpawnSlot(
      { name: "dead", project: "demo", ownerPid: 999999999, token: "dead-slot" },
      { wsHubUrl },
    );
    const snap = await fetchWsHubComsSnapshot({ wsHubUrl });
    assert.deepEqual(snap?.spawnSlots.map((r) => r.name), ["other-peer"]);
    assert.equal(fs.existsSync(path.join(comsDir, "peers")), false);

    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      spawnProcess: (() => { spawnCalled = true; return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} }); }) as any,
    });

    const blocked = await registered.revivePeer(makeStoppedRow(repoDir, { name: "blocked-peer" }));
    assert.equal(blocked.ok, false);
    assert.equal(spawnCalled, false);
    if (!blocked.ok) assert.match(blocked.reason, /1\/1 active: other-peer/);
  });

  it("fails closed on /coms revive when pi-ws-server is unreachable", async () => {
    let spawnCalled = false;
    const registered = registerComs(makeFakePi(), {
      comsDir,
      wsHubUrl: "ws://127.0.0.1:1/ws/peer",
      registerSignalHandlers: false,
      spawnProcess: (() => { spawnCalled = true; return Object.assign(new EventEmitter(), { pid: 1, unref: () => {} }); }) as any,
    });

    const res = await registered.revivePeer(makeStoppedRow(repoDir, { name: "unreachable-peer" }));
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.reason, /pi-ws-server is unreachable/);
    assert.equal(spawnCalled, false);
  });
});
