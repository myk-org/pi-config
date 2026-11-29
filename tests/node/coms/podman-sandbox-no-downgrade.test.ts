import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.ts";
import {
  resolveImageForSpawnAsync as resolveImageForSpawnAsyncTs,
  startBackgroundPeerImageBuildAsync as startBackgroundPeerImageBuildAsyncTs,
} from "../../../extensions/coms/podman-peer-helpers.ts";
import { resolveImageForSpawnAsync } from "../../../scripts/podman-peer-image.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RegisteredToolDef {
  name: string;
  description?: string;
  parameters?: { properties?: Record<string, { description?: string }> };
  execute: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<{
    content: Array<{ type: string; text: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function makeFakePi() {
  const tools = new Map<string, RegisteredToolDef>();
  const pi: any = {
    registerCommand: () => {},
    registerTool: (def: RegisteredToolDef) => {
      tools.set(def.name, def);
    },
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
  return { pi, tools };
}

function makeStoppedRow(overrides: Partial<RegistryRow>): RegistryRow {
  return {
    project: "demo",
    name: "stopped-peer",
    pid: null,
    cwd: "",
    purpose: "work",
    endpoint: "",
    busy: false,
    queueDepth: null,
    contextUsedPct: null,
    startedAt: null,
    heartbeatAt: null,
    stopped: true,
    ...overrides,
  };
}

describe("Podman sandbox sole-authority enforcement (#1569)", () => {
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;
  let savedEnvSandbox: string | undefined;

  beforeEach(() => {
    savedEnvSandbox = process.env.PI_COMS_PEER_SANDBOX;
    delete process.env.PI_COMS_PEER_SANDBOX;
    comsDir = makeTempDir("coms-sole-auth-dir-");
    globalDir = makeTempDir("coms-sole-auth-global-");
    repoDir = makeTempDir("coms-sole-auth-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  afterEach(() => {
    if (savedEnvSandbox === undefined) delete process.env.PI_COMS_PEER_SANDBOX;
    else process.env.PI_COMS_PEER_SANDBOX = savedEnvSandbox;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function writeGlobalSettings(obj: Record<string, unknown>): void {
    fs.writeFileSync(path.join(globalDir, "pi-config-settings.json"), JSON.stringify(obj));
    clearSettingsCache();
  }

  function okImageResolver() {
    return async () => ({
      action: "run" as const,
      imageTag: "localhost/pi-peer:abc123def456",
      targetTag: "localhost/pi-peer:abc123def456",
      usingFallback: false,
      logPath: "/tmp/podman-build.log",
    });
  }

  it("omits sandbox parameter from coms_peer_spawn tool schema", () => {
    const { pi, tools } = makeFakePi();
    registerComs(pi, { comsDir, registerSignalHandlers: false });
    const spawnTool = tools.get("coms_peer_spawn")!;
    const propNames = Object.keys(spawnTool.parameters?.properties ?? {}).sort();

    assert.equal("sandbox" in (spawnTool.parameters?.properties ?? {}), false);
    assert.deepEqual(propNames, ["cname", "cwd", "project", "purpose"]);
  });

  it("documents coms_peer_sandbox as sole authority in coms_peer_spawn description", () => {
    const { pi, tools } = makeFakePi();
    registerComs(pi, { comsDir, registerSignalHandlers: false });
    const spawnTool = tools.get("coms_peer_spawn")!;

    assert.match(spawnTool.description ?? "", /controlled exclusively by the global `coms_peer_sandbox` setting/);
    assert.match(spawnTool.description ?? "", /cannot be overridden/);
  });

  it("spawns Podman container when coms_peer_sandbox='podman' with sandbox omitted", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 20001, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-1", {
      cname: "default-pod",
      project: "demo",
      cwd: repoDir,
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--image") + 1], "localhost/pi-peer:abc123def456");
  });

  it("ignores caller sandbox='off' when global coms_peer_sandbox='podman'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 20002, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-2", {
      cname: "override-off",
      project: "demo",
      cwd: repoDir,
      sandbox: "off",
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--image") + 1], "localhost/pi-peer:abc123def456");
  });

  it("ignores caller sandbox='off' when PI_COMS_PEER_SANDBOX=podman is set in env", async () => {
    process.env.PI_COMS_PEER_SANDBOX = "podman";
    clearSettingsCache();
    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 20003, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-3", {
      cname: "env-pod",
      project: "demo",
      cwd: repoDir,
      sandbox: "off",
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
  });

  it("ignores caller sandbox='podman' when global coms_peer_sandbox='off'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "off" });
    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let resolverCalls = 0;

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => {
        resolverCalls++;
        return {
          action: "run",
          imageTag: "localhost/pi-peer:abc123def456",
          targetTag: "localhost/pi-peer:abc123def456",
          usingFallback: false,
          logPath: "/tmp/podman-build.log",
        };
      },
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 20004, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-4", {
      cname: "override-podman",
      project: "demo",
      cwd: repoDir,
      sandbox: "podman",
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(resolverCalls, 0);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args.includes("--sandbox"), false);
  });

  it("revives previously native peer under Podman when coms_peer_sandbox='podman'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    const registered = registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 30001, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer(
      makeStoppedRow({ name: "old-native", cwd: repoDir, sandbox: "off" }),
    );

    assert.equal(outcome.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
  });

  it("revives previously Podman peer natively when coms_peer_sandbox='off'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "off" });
    const { pi } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let resolverCalls = 0;

    const registered = registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => {
        resolverCalls++;
        return {
          action: "run",
          imageTag: "localhost/pi-peer:abc123def456",
          targetTag: "localhost/pi-peer:abc123def456",
          usingFallback: false,
          logPath: "/tmp/podman-build.log",
        };
      },
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 30002, unref: () => {} });
      }) as any,
    });

    const outcome = await registered.revivePeer(
      makeStoppedRow({
        name: "old-pod",
        cwd: repoDir,
        sandbox: "podman",
        container: "pi-peer-demo-old-pod-12345678",
      }),
    );

    assert.equal(outcome.ok, true);
    assert.equal(resolverCalls, 0);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args.includes("--sandbox"), false);
  });

  it("fails closed when Podman is unavailable under coms_peer_sandbox='podman'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi, tools } = makeFakePi();
    let spawnCount = 0;

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => ({
        action: "error",
        imageTag: null,
        targetTag: null,
        usingFallback: false,
        logPath: "/tmp/podman-build.log",
        error: "podman not found on PATH",
      }),
      spawnProcess: (() => {
        spawnCount++;
        return Object.assign(new EventEmitter(), { pid: 40001, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-5", {
      cname: "no-podman",
      project: "demo",
      cwd: repoDir,
    });

    assert.equal(res.isError, true);
    assert.equal(res.details?.ok, false);
    assert.equal(res.details?.pid, null);
    assert.match(res.content[0].text, /podman not found on PATH/);
    assert.equal(spawnCount, 0);
  });

  it("fails closed releasing spawn slot when Podman image resolution throws", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman", coms_max_concurrent_peers: 1 });
    const { pi, tools } = makeFakePi();
    let spawnCount = 0;

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => {
        throw new Error("podman socket crashed");
      },
      spawnProcess: (() => {
        spawnCount++;
        return Object.assign(new EventEmitter(), { pid: 40002, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-6", {
      cname: "crash-podman",
      project: "demo",
      cwd: repoDir,
    });

    assert.equal(res.isError, true);
    assert.equal(res.details?.ok, false);
    assert.match(res.content[0].text, /podman socket crashed/);
    assert.equal(spawnCount, 0);

    const peersDir = path.join(comsDir, "peers");
    const lingeringSlots = fs.existsSync(peersDir)
      ? fs.readdirSync(peersDir).filter((f) => f.endsWith(".slot"))
      : [];
    assert.deepEqual(lingeringSlots, []);
  });

  it("omits sandbox='off' hint in cold-build message when coms_peer_sandbox='podman'", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi, tools } = makeFakePi();
    let spawnCount = 0;

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      resolvePodmanImage: async () => ({
        action: "building",
        imageTag: null,
        targetTag: "localhost/pi-peer:deadbeef0001",
        usingFallback: false,
        logPath: "/tmp/podman-build.log",
      }),
      spawnProcess: (() => {
        spawnCount++;
        return Object.assign(new EventEmitter(), { pid: 40003, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-7", {
      cname: "cold-build",
      project: "demo",
      cwd: repoDir,
    });

    assert.equal(res.details?.ok, true);
    assert.equal(res.details?.building, true);
    assert.equal(spawnCount, 0);
    assert.doesNotMatch(res.content[0].text, /pass sandbox: "off"/);
    assert.match(res.content[0].text, /\/pi-config-settings/);
  });

  it("honors coms_peer_sandbox flipped to podman while awaiting cap lock", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "off", coms_max_concurrent_peers: 2 });
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const lockPath = path.join(peersDir, ".spawn-cap.lock");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "contender" }));

    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      spawnCapLockTimeoutMs: 2_000,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 50001, unref: () => {} });
      }) as any,
    });

    const spawnPromise = tools.get("coms_peer_spawn")!.execute("tc-8", {
      cname: "lock-race-peer",
      project: "demo",
      cwd: repoDir,
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    writeGlobalSettings({ coms_peer_sandbox: "podman", coms_max_concurrent_peers: 2 });
    fs.rmSync(lockPath, { force: true });

    const res = await spawnPromise;
    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
  });

  it("falls back to PI_COMS_PEER_SANDBOX=podman when getSetting throws", async () => {
    process.env.PI_COMS_PEER_SANDBOX = "podman";
    const { pi, tools } = makeFakePi();
    const spawned: Array<{ cmd: string; args: string[] }> = [];

    registerComs(pi, {
      comsDir,
      registerSignalHandlers: false,
      readSetting: (() => {
        throw new Error("simulated settings read failure");
      }) as any,
      resolvePodmanImage: okImageResolver(),
      spawnProcess: ((cmd: string, args: readonly string[]) => {
        spawned.push({ cmd, args: [...args] });
        return Object.assign(new EventEmitter(), { pid: 50002, unref: () => {} });
      }) as any,
    });

    const res = await tools.get("coms_peer_spawn")!.execute("tc-9", {
      cname: "fallback-env-pod",
      project: "demo",
      cwd: repoDir,
      sandbox: "off",
    });

    assert.equal(res.isError, undefined);
    assert.equal(res.details?.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].args[spawned[0].args.indexOf("--sandbox") + 1], "podman");
  });

  it("directs missing-Podman errors to /pi-config-settings instead of removed sandbox param", async () => {
    const res = await resolveImageForSpawnAsync({
      homeDir: makeTempDir("pi-1569-spawn-mjs-"),
      execFile: async () => {
        throw new Error("ENOENT");
      },
    });

    assert.equal(res.action, "error");
    assert.doesNotMatch(res.error ?? "", /sandbox:\s*"off"/);
    assert.match(res.error ?? "", /coms_peer_sandbox="off"/);
    assert.match(res.error ?? "", /\/pi-config-settings/);
  });

  it("directs missing-Podman spawn errors from podman-peer-helpers.ts to /pi-config-settings", async () => {
    const res = await resolveImageForSpawnAsyncTs({
      homeDir: makeTempDir("pi-1569-spawn-ts-"),
      execFile: async () => {
        throw new Error("ENOENT");
      },
    });

    assert.equal(res.action, "error");
    assert.doesNotMatch(res.error ?? "", /sandbox:\s*"off"/);
    assert.match(res.error ?? "", /coms_peer_sandbox="off"/);
    assert.match(res.error ?? "", /\/pi-config-settings/);
  });

  it("directs missing-Podman prewarm errors from podman-peer-helpers.ts to /pi-config-settings", async () => {
    const res = await startBackgroundPeerImageBuildAsyncTs({
      homeDir: makeTempDir("pi-1569-prewarm-"),
      execFile: async () => {
        throw new Error("ENOENT");
      },
    });

    assert.equal(res.status, "error");
    assert.doesNotMatch(res.error ?? "", /sandbox:\s*"off"/);
    assert.match(res.error ?? "", /coms_peer_sandbox="off"/);
    assert.match(res.error ?? "", /\/pi-config-settings/);
  });
});
