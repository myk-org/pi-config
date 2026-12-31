import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { fetchWsHubComsSnapshot } from "../../../extensions/coms/coms-registry.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.ts";
import {
  resolveImageForSpawnAsync as resolveImageForSpawnAsyncTs,
  startBackgroundPeerImageBuildAsync as startBackgroundPeerImageBuildAsyncTs,
} from "../../../extensions/coms/podman-peer-helpers.ts";
import { resolveImageForSpawnAsync } from "../../../scripts/podman-peer-image.mjs";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RegisteredToolDef {
  name: string;
  parameters?: { properties?: Record<string, unknown> };
  execute: (id: string, params: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

function makeFakePi() {
  const tools = new Map<string, RegisteredToolDef>();
  const messages: string[] = [];
  const pi: any = {
    sendMessage: ({ content }: { content: string }) => { messages.push(content); },
    registerCommand: () => {},
    registerTool: (def: RegisteredToolDef) => tools.set(def.name, def),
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
  return { pi, tools, messages };
}

function makeStoppedRow(overrides: Partial<RegistryRow>): RegistryRow {
  return {
    project: "demo", name: "stopped-peer", pid: null, cwd: "", purpose: "work", endpoint: "",
    busy: false, queueDepth: null, contextUsedPct: null, startedAt: null, heartbeatAt: null, stopped: true,
    ...overrides,
  };
}

const okImageResolver = () => async () => ({
  action: "run" as const,
  imageTag: "localhost/pi-peer:abc123def456",
  targetTag: "localhost/pi-peer:abc123def456",
  usingFallback: false,
  logPath: "/tmp/podman-build.log",
});

describe("peers that wait for the image", () => {
  const settings: Record<string, unknown> = { coms_peer_sandbox: "podman", coms_max_concurrent_peers: 0 };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

  function setUp(resolveImage: (ready: boolean) => Promise<"run" | "building">) {
    const build = { state: "building", targetTag: null, logPath: "/tmp/b.log", error: undefined as string | undefined };
    const children: EventEmitter[] = [];
    const { pi, tools, messages } = makeFakePi();
    registerComs(pi, {
      comsDir: "/nowhere/coms", registerSignalHandlers: false,
      readSetting: ((_cwd: string, key: string) => settings[key]) as any,
      readBuildStatus: () => ({ ...build }) as any,
      resolvePodmanImage: async () => ({ ...(await okImageResolver()()), action: await resolveImage(build.state === "ready") }) as any,
      spawnProcess: (() => { children.push(Object.assign(new EventEmitter(), { pid: 1, unref: () => {} })); return children.at(-1); }) as any,
    });
    const call = async (tool: string, params: Record<string, unknown>) => (await tools.get(tool)!.execute("t", { project: "demo", ...params })).content[0]!.text;
    return {
      children, messages,
      spawnPeer: (cname: string) => call("coms_peer_spawn", { cname, cwd: "/" }),
      killPeer: (name: string) => call("coms_peer_kill", { name }),
      buildStarts: () => { build.state = "building"; },
      buildEnds: async (state: string, error?: string) => {
        Object.assign(build, { state, error });
        mock.timers.tick(5000);
        await settle();
      },
    };
  }

  beforeEach(() => mock.timers.enable({ apis: ["setInterval"] }));
  afterEach(() => mock.timers.reset());

  it("start by themselves when it is ready, and what fails is reported", async () => {
    const { children, messages, spawnPeer, killPeer, buildStarts, buildEnds } = setUp(async (ready) => (ready ? "run" : "building"));
    assert.match(await spawnPeer("one"), /"one" starts by itself/);
    await spawnPeer("one");
    await spawnPeer("two");
    assert.match(await killPeer("two"), /Cancelled the start of "two"/);
    await buildEnds("ready");
    assert.deepEqual([children.length, messages], [1, []]);
    children[0]!.emit("exit", 0);
    assert.match(messages[0]!, /"one" ended before it joined.*one@demo\.log/);

    buildStarts();
    await spawnPeer("three");
    await buildEnds("error", "no space left");
    assert.match(messages[1]!, /"three" was not started: .*no space left.*b\.log/);
    assert.equal(children.length, 1);
  });

  it("can be cancelled until the last moment, and wait again when they need another image", async () => {
    const answers: Array<(action: "run" | "building") => void> = [];
    const { children, messages, spawnPeer, killPeer, buildEnds } = setUp(
      (ready) => (ready ? new Promise((resolve) => answers.push(resolve)) : Promise.resolve("building")),
    );
    await spawnPeer("one");
    await buildEnds("ready");
    answers.shift()!("building");
    await settle();
    await buildEnds("ready"); // the other image
    assert.equal(answers.length, 1);
    assert.match(await killPeer("one"), /Cancelled the start of "one"/);
    answers.shift()!("run");
    await buildEnds("ready");
    assert.deepEqual([children.length, messages], [0, []]);
  });
});

describe("Podman sandbox sole-authority enforcement (#1569)", () => {
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;
  let savedEnvSandbox: string | undefined;
  let wsServer: Awaited<ReturnType<typeof startPiWsServer>>;
  let wsHubUrl: string;

  beforeEach(async () => {
    savedEnvSandbox = process.env.PI_COMS_PEER_SANDBOX;
    delete process.env.PI_COMS_PEER_SANDBOX;
    comsDir = makeTempDir("coms-sole-auth-dir-");
    globalDir = makeTempDir("coms-sole-auth-global-");
    repoDir = makeTempDir("coms-sole-auth-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
    wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
  });

  afterEach(async () => {
    await wsServer?.stop();
    if (savedEnvSandbox === undefined) delete process.env.PI_COMS_PEER_SANDBOX;
    else process.env.PI_COMS_PEER_SANDBOX = savedEnvSandbox;
    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  function writeGlobalSettings(obj: Record<string, unknown>): void {
    fs.writeFileSync(path.join(globalDir, "pi-config-settings.json"), JSON.stringify(obj));
    clearSettingsCache();
  }

  it("omits sandbox param and ignores caller sandbox overrides under global podman, env podman, and global off", async () => {
    const spawned: string[][] = [];
    const spawnStub = ((_c: string, a: readonly string[]) => {
      spawned.push([...a]);
      return Object.assign(new EventEmitter(), { pid: 20000 + spawned.length, unref: () => {} });
    }) as any;

    // 1. Global podman: schema omits sandbox; caller sandbox='off' ignored
    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const { pi, tools } = makeFakePi();
    registerComs(pi, { comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: okImageResolver(), spawnProcess: spawnStub });
    assert.deepEqual(Object.keys(tools.get("coms_peer_spawn")!.parameters?.properties ?? {}).sort(), ["cname", "cwd", "machine", "model", "project", "purpose"]);

    const r1 = await tools.get("coms_peer_spawn")!.execute("tc-1", { cname: "p1", project: "demo", cwd: repoDir, sandbox: "off" });
    assert.equal(r1.details?.ok, true);
    assert.equal(spawned[0][spawned[0].indexOf("--sandbox") + 1], "podman");

    // 2. Env PI_COMS_PEER_SANDBOX=podman overrides global off and ignores caller sandbox='off'
    writeGlobalSettings({ coms_peer_sandbox: "off" });
    process.env.PI_COMS_PEER_SANDBOX = "podman";
    clearSettingsCache();
    const r2 = await tools.get("coms_peer_spawn")!.execute("tc-2", { cname: "p2", project: "demo", cwd: repoDir, sandbox: "off" });
    assert.equal(r2.details?.ok, true);
    assert.equal(spawned[1][spawned[1].indexOf("--sandbox") + 1], "podman");

    // 3. Global off (no env): caller sandbox='podman' ignored and image resolver never invoked
    delete process.env.PI_COMS_PEER_SANDBOX;
    clearSettingsCache();
    let resolverCalls = 0;
    const { pi: piOff, tools: toolsOff } = makeFakePi();
    registerComs(piOff, { comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: async () => { resolverCalls++; return okImageResolver()(); }, spawnProcess: spawnStub });
    const r3 = await toolsOff.get("coms_peer_spawn")!.execute("tc-3", { cname: "p3", project: "demo", cwd: repoDir, sandbox: "podman" });
    assert.equal(r3.details?.ok, true);
    assert.equal(resolverCalls, 0);
    assert.equal(spawned[2].includes("--sandbox"), false);
  });

  it("enforces current coms_peer_sandbox setting on /coms revive in both directions", async () => {
    const spawned: string[][] = [];
    const spawnStub = ((_c: string, a: readonly string[]) => {
      spawned.push([...a]);
      return Object.assign(new EventEmitter(), { pid: 30000 + spawned.length, unref: () => {} });
    }) as any;

    writeGlobalSettings({ coms_peer_sandbox: "podman" });
    const regPod = registerComs(makeFakePi().pi, { comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: okImageResolver(), spawnProcess: spawnStub });
    assert.equal((await regPod.revivePeer(makeStoppedRow({ name: "old-native", cwd: repoDir, sandbox: "off" }))).ok, true);
    assert.equal(spawned[0][spawned[0].indexOf("--sandbox") + 1], "podman");

    writeGlobalSettings({ coms_peer_sandbox: "off" });
    const regOff = registerComs(makeFakePi().pi, { comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: okImageResolver(), spawnProcess: spawnStub });
    assert.equal((await regOff.revivePeer(makeStoppedRow({ name: "old-pod", cwd: repoDir, sandbox: "podman", container: "pi-peer-demo-old-pod-12345678" }))).ok, true);
    assert.equal(spawned[1].includes("--sandbox"), false);
  });

  it("fails closed on Podman error/exception (releasing hub spawn slot) and directs cold-build/error messages to /pi-config-settings", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman", coms_max_concurrent_peers: 1 });
    let spawnCount = 0;
    const spawnStub = (() => { spawnCount++; return Object.assign(new EventEmitter(), { pid: 40001, unref: () => {} }); }) as any;

    // 1. Resolver returns error
    const p1 = makeFakePi();
    registerComs(p1.pi, {
      comsDir, wsHubUrl, registerSignalHandlers: false, spawnProcess: spawnStub,
      resolvePodmanImage: async () => ({ action: "error", imageTag: null, targetTag: null, usingFallback: false, logPath: "/tmp/b.log", error: "podman not found" }),
    });
    const rErr = await p1.tools.get("coms_peer_spawn")!.execute("tc-e", { cname: "no-pod", project: "demo", cwd: repoDir });
    assert.equal(rErr.isError, true);
    assert.equal(rErr.details?.ok, false);

    // 2. Resolver throws -> hub spawn slot released
    const p2 = makeFakePi();
    registerComs(p2.pi, {
      comsDir, wsHubUrl, registerSignalHandlers: false, spawnProcess: spawnStub,
      resolvePodmanImage: async () => { throw new Error("podman socket crashed"); },
    });
    const rThrow = await p2.tools.get("coms_peer_spawn")!.execute("tc-t", { cname: "crash-pod", project: "demo", cwd: repoDir });
    assert.equal(rThrow.isError, true);
    await new Promise((r) => setTimeout(r, 40));
    const snap = await fetchWsHubComsSnapshot({ wsHubUrl });
    assert.deepEqual(snap?.spawnSlots ?? [], []);
    assert.equal(fs.existsSync(path.join(comsDir, "peers")), false);

    // 3. Cold build omits removed sandbox='off' hint
    const p3 = makeFakePi();
    registerComs(p3.pi, {
      comsDir, wsHubUrl, registerSignalHandlers: false, spawnProcess: spawnStub,
      resolvePodmanImage: async () => ({ action: "building", imageTag: null, targetTag: "localhost/pi-peer:deadbeef0001", usingFallback: false, logPath: "/tmp/b.log" }),
    });
    const rBuild = await p3.tools.get("coms_peer_spawn")!.execute("tc-b", { cname: "cold", project: "demo", cwd: repoDir });
    assert.equal(rBuild.details?.building, true);
    assert.doesNotMatch(rBuild.content[0].text, /pass sandbox: "off"/);
    assert.match(rBuild.content[0].text, /\/pi-config-settings/);
    assert.equal(spawnCount, 0);

    // Only an older image that has `codex` may stand in for a codex-acp peer.
    let label: string | undefined;
    const p4 = makeFakePi();
    registerComs(p4.pi, {
      comsDir, wsHubUrl, registerSignalHandlers: false, spawnProcess: spawnStub,
      resolvePodmanImage: async (opts) => {
        label = opts?.fallbackLabel;
        return { action: "building", imageTag: null, targetTag: "localhost/pi-peer:deadbeef0001", usingFallback: false, logPath: "/tmp/b.log" };
      },
    });
    const spawnPeer = p4.tools.get("coms_peer_spawn")!.execute as (...args: unknown[]) => Promise<any>;
    const rCodex = await spawnPeer("tc-x", { cname: "codex", project: "demo", cwd: repoDir, model: "codex-acp/gpt-6-luna" }, undefined, undefined, {
      cwd: repoDir, hasUI: false, modelRegistry: { getAvailable: () => [{ provider: "codex-acp", id: "gpt-6-luna" }] },
    });
    assert.deepEqual([label, rCodex.details?.building, spawnCount], ["pi-peer.codex=1", true, 0]);

    // 4. Both MJS and TS missing-Podman helpers point to /pi-config-settings
    const failExec = async () => { throw new Error("ENOENT"); };
    for (const res of [
      await resolveImageForSpawnAsync({ homeDir: makeTempDir("p1569-m-"), execFile: failExec }),
      await resolveImageForSpawnAsyncTs({ homeDir: makeTempDir("p1569-t-"), execFile: failExec }),
      await startBackgroundPeerImageBuildAsyncTs({ homeDir: makeTempDir("p1569-p-"), execFile: failExec }),
    ]) {
      assert.doesNotMatch(res.error ?? "", /sandbox:\s*"off"/);
      assert.match(res.error ?? "", /coms_peer_sandbox="off"/);
      assert.match(res.error ?? "", /\/pi-config-settings/);
    }
  });

  it("honors coms_peer_sandbox updated before spawn and falls back to env when getSetting throws", async () => {
    writeGlobalSettings({ coms_peer_sandbox: "podman", coms_max_concurrent_peers: 2 });

    const spawned: string[][] = [];
    const spawnStub = ((_c: string, a: readonly string[]) => {
      spawned.push([...a]);
      return Object.assign(new EventEmitter(), { pid: 50000 + spawned.length, unref: () => {} });
    }) as any;

    const p1 = makeFakePi();
    registerComs(p1.pi, { comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: okImageResolver(), spawnProcess: spawnStub });
    const spawnRes = await p1.tools.get("coms_peer_spawn")!.execute("tc-lock", { cname: "lock-race", project: "demo", cwd: repoDir });
    assert.equal(spawnRes.details?.ok, true);
    assert.equal(spawned[0][spawned[0].indexOf("--sandbox") + 1], "podman");

    // Fallback to env when readSetting throws
    process.env.PI_COMS_PEER_SANDBOX = "podman";
    const p2 = makeFakePi();
    registerComs(p2.pi, {
      comsDir, wsHubUrl, registerSignalHandlers: false, resolvePodmanImage: okImageResolver(), spawnProcess: spawnStub,
      readSetting: (() => { throw new Error("settings read failure"); }) as any,
    });
    assert.equal((await p2.tools.get("coms_peer_spawn")!.execute("tc-env", { cname: "env-fb", project: "demo", cwd: repoDir, sandbox: "off" })).details?.ok, true);
    assert.equal(spawned[1][spawned[1].indexOf("--sandbox") + 1], "podman");
  });
});
