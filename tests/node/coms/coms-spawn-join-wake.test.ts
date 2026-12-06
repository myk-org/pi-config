import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  COMS_PEER_JOINED_CUSTOM_TYPE,
} from "../../../extensions/coms/coms-shared.js";
import {
  createComsPeerRuntime,
  type ComsPeerRuntime,
} from "../../../extensions/coms/coms-p2p.js";
import { ComsRegistry, type RegistryEntry } from "../../../extensions/coms/coms-registry.js";
import { registerComs } from "../../../extensions/coms/coms-wrapper.js";
import { resetSessionBridge } from "../../../extensions/shared/session-bridge.js";
import { withIsolatedComsEnv } from "../helpers/isolated-env.js";
import { useSupportedPiVersion } from "../helpers/pi-version-env.js";
import { withSubagentChildEnv, withSupervisedComsPeerEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

useSupportedPiVersion();

interface SendMessageCall {
  msg: { customType?: string; content?: string; display?: boolean; details?: Record<string, unknown> };
  opts?: { deliverAs?: string; triggerTurn?: boolean };
}

interface FakeChild extends EventEmitter {
  pid: number;
  spawnInstanceId?: string;
  unref: () => void;
}

function createFakeChild(pid = 42420, spawnInstanceId?: string): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.spawnInstanceId = spawnInstanceId;
  emitter.unref = () => {};
  return emitter;
}

function createFakePi(flagOverrides: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Function>();
  const sendMessageCalls: SendMessageCall[] = [];
  const flags = new Map<string, unknown>(Object.entries(flagOverrides));
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  let activeTools: string[] = [];

  return {
    tools,
    commands,
    handlers,
    sendMessageCalls,
    flags,
    events: {
      on(channel: string, fn: (data: unknown) => void) {
        if (!listeners.has(channel)) listeners.set(channel, new Set());
        listeners.get(channel)!.add(fn);
        return () => listeners.get(channel)?.delete(fn);
      },
      emit(channel: string, data?: unknown) {
        for (const fn of listeners.get(channel) ?? []) fn(data);
      },
    },
    registerFlag(name: string, opts: any) {
      if (!flags.has(name) && opts && "default" in opts) flags.set(name, opts.default);
    },
    getFlag(name: string) {
      return flags.get(name);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
      if (tool.defaultActive !== false && !activeTools.includes(tool.name)) {
        activeTools.push(tool.name);
      }
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerMessageRenderer() {},
    registerShortcut() {},
    getAllTools() {
      return [...tools.values()];
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next: string[]) {
      activeTools = [...next];
    },
    appendEntry() {},
    on(event: string, handler: Function) {
      handlers.set(event, handler);
    },
    sendMessage(msg: any, opts?: any) {
      sendMessageCalls.push({ msg, opts });
    },
  };
}

function makeCtx(cwd: string, sessionId = "sess-main") {
  return {
    cwd,
    hasUI: true,
    mode: "tui",
    model: { id: "test-model" },
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [],
      getBranch: () => [],
    },
    ui: {
      setStatus() {},
      setWidget() {},
      notify() {},
      setTheme: () => ({ success: true }),
      theme: { fg: (_c: string, s: string) => s },
    },
  } as any;
}

const cleanups: Array<() => Promise<void> | void> = [];

function makeWorkspace(): { workspace: string; comsDir: string } {
  const workspace = makeTempDir("coms-spawn-wake-");
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(
    join(workspace, ".pi", "pi-config-settings.json"),
    JSON.stringify({ coms_dir: comsDir, coms_auto_start: false, coms_peer_sandbox: "off", coms_max_concurrent_peers: 5 }),
  );
  cleanups.push(withIsolatedComsEnv(comsDir));
  return { workspace, comsDir };
}

async function listenFakePeerSocket(comsDir: string, sessionId: string): Promise<string> {
  const sockDir = join(comsDir, "sockets");
  mkdirSync(sockDir, { recursive: true });
  const sockPath = join(sockDir, `${sessionId}.sock`);
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { unlinkSync(sockPath); } catch { /* ignore */ }
  });
  return sockPath;
}

async function makeRegistryEntry(
  comsDir: string,
  overrides: Partial<RegistryEntry> & { coms_session_id: string; name: string },
): Promise<RegistryEntry> {
  const endpoint = overrides.endpoint ?? await listenFakePeerSocket(comsDir, overrides.coms_session_id);
  return {
    coms_session_id: overrides.coms_session_id,
    name: overrides.name,
    purpose: overrides.purpose ?? "work",
    model: overrides.model ?? "worker-model",
    color: overrides.color ?? "#3b82f6",
    pid: overrides.pid ?? process.pid,
    endpoint,
    cwd: overrides.cwd ?? tmpdir(),
    started_at: overrides.started_at ?? new Date().toISOString(),
    explicit: overrides.explicit ?? false,
    version: overrides.version ?? 1,
    busy: overrides.busy ?? false,
    queue_depth: overrides.queue_depth ?? 0,
    context_used_pct: overrides.context_used_pct ?? 10,
    heartbeat_at: overrides.heartbeat_at ?? new Date().toISOString(),
    ...(overrides.instance_id ? { instance_id: overrides.instance_id } : {}),
  };
}

async function waitFor(predicate: () => boolean, label = "condition", timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch { /* best-effort */ }
  }
  resetSessionBridge({ all: true });
});

async function setupRegisteredWrapper(opts: {
  sessionId?: string;
  pendingSpawnTtlMs?: number;
  spawnProcess?: (...args: any[]) => any;
}) {
  const { workspace, comsDir } = makeWorkspace();
  const prevSubagent = process.env.PI_SUBAGENT_CHILD;
  const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_COMS_SUPERVISED_PEER;
  cleanups.push(() => {
    if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSubagent;
    if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
  });

  const children: FakeChild[] = [];
  const pi = createFakePi();
  let registered!: ReturnType<typeof registerComs>;
  withSubagentChildEnv(undefined, () => {
    withSupervisedComsPeerEnv(undefined, () => {
      registered = registerComs(pi as any, {
        comsDir,
        sessionId: opts.sessionId ?? "spawner-sid",
        registerSignalHandlers: false,
        pendingSpawnTtlMs: opts.pendingSpawnTtlMs,
        spawnProcess: (opts.spawnProcess ?? ((_cmd: string, _args: string[], spawnOpts?: { env?: NodeJS.ProcessEnv }) => {
          const child = createFakeChild(51000 + children.length, spawnOpts?.env?.PI_COMS_SPAWN_INSTANCE_ID);
          children.push(child);
          return child;
        })) as any,
        readSetting: ((_cwd: string, key: string) => {
          if (key === "coms_peer_sandbox") return "off";
          if (key === "coms_max_concurrent_peers") return 5;
          return undefined;
        }) as any,
      });
    });
  });

  const ctx = makeCtx(workspace, opts.sessionId ?? "spawner-sid");
  await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);

  cleanups.push(async () => {
    await registered.runtime.stop({ reason: "stop" });
  });

  return {
    pi,
    ctx,
    workspace,
    comsDir,
    children,
    registry: new ComsRegistry(comsDir),
    registered,
  };
}

async function startRegisteredSpawner(opts: {
  project: string;
  name?: string;
  sessionId?: string;
  pendingSpawnTtlMs?: number;
  spawnProcess?: (...args: any[]) => any;
}) {
  const setup = await setupRegisteredWrapper(opts);
  const startTool = setup.pi.tools.get("coms_start");
  assert.ok(startTool, "coms_start tool registered");
  const startRes = await startTool.execute(
    "start-1",
    { cname: opts.name ?? "orchestrator", project: opts.project },
    undefined,
    undefined,
    setup.ctx,
  );
  assert.equal(startRes.details.ok, true, `coms_start failed: ${startRes.content?.[0]?.text}`);
  assert.equal(setup.registered.runtime.getSelf()?.project, opts.project, "coms runtime started on expected project");
  return setup;
}

describe("coms spawned-peer join wake (#1680)", () => {
  it("wakes spawning session with followUp turn when its spawned peer joins", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-wake-once",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-1", {
      cname: "worker-a",
      project: "proj-wake-once",
      purpose: "build PR",
    });
    assert.equal(spawnRes.details.ok, true);
    assert.ok(children[0]?.spawnInstanceId, "spawn passes PI_COMS_SPAWN_INSTANCE_ID");

    const entry = await makeRegistryEntry(comsDir, {
      coms_session_id: "worker-a-sid-1",
      name: "worker-a",
      purpose: "build PR",
      instance_id: children[0]!.spawnInstanceId,
    });
    registry.writeEntryAtomic(entry, "proj-wake-once");

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "initial spawned peer join notification",
    );

    const joinedCalls = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joinedCalls.length, 1);
    assert.deepEqual(joinedCalls[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.match(joinedCalls[0]!.msg.content ?? "", /📡 Peer joined: worker-a/);
  });

  it("stays silent on subsequent heartbeat updates for a joined spawned peer", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-wake-hb",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-hb", { cname: "worker-hb", project: "proj-wake-hb" });

    const entry = await makeRegistryEntry(comsDir, {
      coms_session_id: "worker-hb-sid-1",
      name: "worker-hb",
      instance_id: children[0]!.spawnInstanceId,
    });
    registry.writeEntryAtomic(entry, "proj-wake-hb");

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "initial join before heartbeat",
    );

    registry.writeEntryAtomic({
      ...entry,
      context_used_pct: 42,
      heartbeat_at: new Date(Date.now() + 1000).toISOString(),
    }, "proj-wake-hb");
    await new Promise((r) => setTimeout(r, 150));

    const joinedCalls = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joinedCalls.length, 1, "heartbeat must not emit another Peer joined message");
  });

  it("consumes pending spawn marker one-shot so a reconnecting peer stays non-waking", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-wake-reconnect",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-rec", { cname: "worker-rec", project: "proj-wake-reconnect" });

    const entry1 = await makeRegistryEntry(comsDir, {
      coms_session_id: "worker-rec-sid-1",
      name: "worker-rec",
      instance_id: children[0]!.spawnInstanceId,
    });
    registry.writeEntryAtomic(entry1, "proj-wake-reconnect");

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "initial join before reconnect",
    );

    unlinkSync(join(registry.projectAgentsDir("proj-wake-reconnect"), "worker-rec-sid-1.json"));
    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === "coms-peer-left"),
      "peer left notification",
    );

    const entry2 = await makeRegistryEntry(comsDir, {
      coms_session_id: "worker-rec-sid-2",
      name: "worker-rec",
      purpose: "reconnected",
      instance_id: children[0]!.spawnInstanceId,
    });
    registry.writeEntryAtomic(entry2, "proj-wake-reconnect");

    await waitFor(
      () => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 2,
      "reconnected peer join notification",
    );

    const joinedCalls = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.deepEqual(joinedCalls[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.deepEqual(joinedCalls[1]!.opts, { triggerTurn: false });
  });

  it("keeps triggerTurn: false when an unrelated peer joins", async () => {
    const { pi, comsDir, registry } = await startRegisteredSpawner({
      project: "proj-unrelated",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-2", { cname: "expected-worker", project: "proj-unrelated" });

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, { coms_session_id: "other-sid-1", name: "unrelated-peer" }),
      "proj-unrelated",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "unrelated peer join notification",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });

  it("does not let an unrelated same-name peer steal the spawned child's wake marker", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-instance-match",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-inst", { cname: "shared-name", project: "proj-instance-match" });

    // Unrelated session with the same name (different/absent instance_id) joins first -> must NOT wake or consume marker.
    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "impostor-sid",
        name: "shared-name",
        instance_id: "unrelated-instance-id",
      }),
      "proj-instance-match",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "unrelated same-name peer join",
    );

    // Real spawned child registers with matching instance_id -> must STILL wake the spawner.
    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "real-child-sid",
        name: "shared-name",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-instance-match",
    );

    await waitFor(
      () => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 2,
      "real spawned child join",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
    assert.deepEqual(joined[1]!.opts, { deliverAs: "followUp", triggerTurn: true });
  });

  it("preserves first spawn's wake marker when an overlapping second same-name spawn fails", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-overlap-second-fails",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-o1", { cname: "overlap-worker", project: "proj-overlap-second-fails" });
    await spawnTool.execute("sp-o2", { cname: "overlap-worker", project: "proj-overlap-second-fails" });
    assert.equal(children.length, 2);

    // Second spawn fails before first child finishes starting -> must NOT clear first spawn's marker.
    children[1]!.emit("error", new Error("duplicate launch failed"));

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "overlap-child-1",
        name: "overlap-worker",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-overlap-second-fails",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "first overlapping spawn join",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
  });

  it("clears pending marker on spawn failure so a later peer with the same name stays triggerTurn: false", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-fail-clear",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-3", { cname: "flaky-worker", project: "proj-fail-clear" });
    assert.equal(spawnRes.details.ok, true);
    assert.equal(children.length, 1, "child process created");

    children[0]!.emit("error", new Error("spawn ENOENT"));

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "flaky-sid-1",
        name: "flaky-worker",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-fail-clear",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "join notification after failed spawn",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });

  it("clears pending marker when spawnProcess throws synchronously", async () => {
    const { pi, comsDir, registry } = await startRegisteredSpawner({
      project: "proj-throw-clear",
      spawnProcess: () => {
        throw new Error("EACCES");
      },
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-throw", { cname: "boom-worker", project: "proj-throw-clear" });
    assert.equal(spawnRes.details.ok, false);

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, { coms_session_id: "boom-sid-1", name: "boom-worker" }),
      "proj-throw-clear",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "join notification after synchronous spawn throw",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });

  it("does not wake the session after the pending spawn TTL expires", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-ttl-expire",
      pendingSpawnTtlMs: 30,
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-ttl", { cname: "slow-worker", project: "proj-ttl-expire" });
    assert.equal(spawnRes.details.ok, true);

    await new Promise((r) => setTimeout(r, 80));

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "slow-sid-1",
        name: "slow-worker",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-ttl-expire",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "join notification after TTL expiry",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });

  it("wakes solo first-peer session when its first spawned peer joins (welcomeShown false -> true)", async () => {
    const { workspace, comsDir } = makeWorkspace();

    const pi = createFakePi();
    const runtime: ComsPeerRuntime = createComsPeerRuntime(pi as any, {
      deferred: true,
      comsDir,
      sessionId: "solo-first-sid",
      registerSignalHandlers: false,
      allowSubagentChild: true,
    });
    cleanups.push(async () => {
      await runtime.stop({ reason: "stop" });
    });

    const self = await runtime.start(makeCtx(workspace, "solo-first-sid"), {
      flags: { cname: "solo-host", project: "proj-first-peer" },
      origin: "auto",
    });
    assert.ok(self, "solo peer started");

    const welcome = pi.sendMessageCalls.find((c) => c.msg.customType === "coms-welcome");
    assert.ok(welcome, "solo boot emits coms-welcome");
    assert.deepEqual(welcome.opts, { triggerTurn: false });
    assert.match(welcome.msg.content ?? "", /none yet — you are the first peer/);

    runtime.markPendingSpawnedPeer("proj-first-peer", "first-worker");
    const registry = new ComsRegistry(comsDir);
    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, { coms_session_id: "first-worker-sid", name: "first-worker" }),
      "proj-first-peer",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "first-peer spawned join wake notification",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.match(joined[0]!.msg.content ?? "", /📡 Peer joined: first-worker/);
  });

  it("wakes spawner on coms_start when a peer spawned before connection already registered", async () => {
    const { pi, ctx, comsDir, children, registry } = await setupRegisteredWrapper({});

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-early", { cname: "early-worker", project: "proj-pre-connect" });
    assert.equal(spawnRes.details.ok, true);

    // Child registers BEFORE this session calls coms_start.
    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "early-worker-sid",
        name: "early-worker",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-pre-connect",
    );

    const startTool = pi.tools.get("coms_start");
    const startRes = await startTool.execute(
      "start-after-spawn",
      { cname: "orchestrator", project: "proj-pre-connect" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(startRes.details.ok, true);

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.match(joined[0]!.msg.content ?? "", /📡 Peer joined: early-worker/);
  });

  it("wakes spawner when a peer spawned into another project joins", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-host-main",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const spawnRes = await spawnTool.execute("sp-cross", {
      cname: "cross-worker",
      project: "proj-remote-target",
      purpose: "cross-project job",
    });
    assert.equal(spawnRes.details.ok, true);

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "cross-worker-sid",
        name: "cross-worker",
        purpose: "cross-project job",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-remote-target",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "cross-project spawned peer join notification",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.match(joined[0]!.msg.content ?? "", /📡 Peer joined: cross-worker/);
  });

  it("clears pending spawn markers on shutdown so stop + restart does not wake for stale spawns", async () => {
    const { pi, ctx, comsDir, children, registry, registered } = await startRegisteredSpawner({
      project: "proj-shutdown-clear",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    await spawnTool.execute("sp-stop", { cname: "post-stop-worker", project: "proj-shutdown-clear" });

    await registered.runtime.stop({ reason: "stop" });
    const self = await registered.runtime.start(ctx, {
      flags: { cname: "orchestrator", project: "proj-shutdown-clear" },
      origin: "tool",
    });
    assert.ok(self, "restarted runtime");

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "post-stop-sid",
        name: "post-stop-worker",
        instance_id: children[0]!.spawnInstanceId,
      }),
      "proj-shutdown-clear",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "join notification after stop/restart",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });

  it("does not let a stale child exit clear a newer spawn marker for the same peer", async () => {
    const { pi, comsDir, children, registry } = await startRegisteredSpawner({
      project: "proj-token-safety",
    });

    const spawnTool = pi.tools.get("coms_peer_spawn");
    const firstRes = await spawnTool.execute("sp-t1", { cname: "retry-worker", project: "proj-token-safety" });
    assert.equal(firstRes.details.ok, true);
    const secondRes = await spawnTool.execute("sp-t2", { cname: "retry-worker", project: "proj-token-safety" });
    assert.equal(secondRes.details.ok, true);
    assert.equal(children.length, 2);

    children[0]!.emit("exit", 1, null);

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, {
        coms_session_id: "retry-sid-2",
        name: "retry-worker",
        instance_id: children[1]!.spawnInstanceId,
      }),
      "proj-token-safety",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "join notification for second spawn after stale first child exit",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
  });

  it("does not wake the LLM when a stopped peer is revived via the /coms TUI overlay", async () => {
    const { pi, workspace, comsDir, registry, registered } = await startRegisteredSpawner({
      project: "proj-revive-silent",
    });

    const outcome = await registered.revivePeer({
      project: "proj-revive-silent",
      name: "revived-worker",
      pid: null,
      cwd: workspace,
      purpose: "old task",
      endpoint: "",
      busy: false,
      queueDepth: null,
      contextUsedPct: null,
      startedAt: new Date().toISOString(),
      heartbeatAt: null,
      origin: null,
      createdBy: "agent",
      piSessionId: "prev-sess",
      stopped: true,
    });
    assert.equal(outcome.ok, true);

    registry.writeEntryAtomic(
      await makeRegistryEntry(comsDir, { coms_session_id: "revived-sid-1", name: "revived-worker" }),
      "proj-revive-silent",
    );

    await waitFor(
      () => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE),
      "revived peer join notification",
    );

    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.equal(joined.length, 1);
    assert.deepEqual(joined[0]!.opts, { triggerTurn: false });
  });
});
