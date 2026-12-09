import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { COMS_PEER_JOINED_CUSTOM_TYPE } from "../../../extensions/coms/coms-shared.js";
import { createComsPeerRuntime, type ComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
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

const cleanups: Array<() => Promise<void> | void> = [];

function createFakeChild(pid = 42420, spawnInstanceId?: string): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.spawnInstanceId = spawnInstanceId;
  emitter.unref = () => {};
  return emitter;
}

function createFakePi(flagOverrides: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function>();
  const sendMessageCalls: SendMessageCall[] = [];
  const flags = new Map<string, unknown>(Object.entries(flagOverrides));
  let activeTools: string[] = [];
  return {
    tools, handlers, sendMessageCalls,
    events: { on: () => () => {}, emit() {} },
    registerFlag(n: string, o: any) { if (!flags.has(n) && o && "default" in o) flags.set(n, o.default); },
    getFlag: (n: string) => flags.get(n),
    registerTool(t: any) { tools.set(t.name, t); if (t.defaultActive !== false && !activeTools.includes(t.name)) activeTools.push(t.name); },
    registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
    getAllTools: () => [...tools.values()], getActiveTools: () => [...activeTools],
    setActiveTools: (n: string[]) => { activeTools = [...n]; },
    appendEntry() {},
    on: (e: string, h: Function) => handlers.set(e, h),
    sendMessage: (msg: any, opts?: any) => sendMessageCalls.push({ msg, opts }),
  };
}

function makeCtx(cwd: string, sessionId = "sess-main") {
  return {
    cwd, hasUI: true, mode: "tui", model: { id: "test-model" },
    sessionManager: { getSessionId: () => sessionId, getEntries: () => [], getBranch: () => [] },
    ui: { setStatus() {}, setWidget() {}, notify() {}, setTheme: () => ({ success: true }), theme: { fg: (_c: string, s: string) => s } },
  } as any;
}

function makeWorkspace() {
  const workspace = makeTempDir("coms-spawn-wake-");
  const comsDir = join(workspace, "coms");
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "pi-config-settings.json"), JSON.stringify({ coms_dir: comsDir, coms_auto_start: false, coms_peer_sandbox: "off", coms_max_concurrent_peers: 5 }));
  cleanups.push(withIsolatedComsEnv(comsDir));
  return { workspace, comsDir };
}

async function makeRegistryEntry(comsDir: string, overrides: Partial<RegistryEntry> & { coms_session_id: string; name: string }): Promise<RegistryEntry> {
  const sockDir = join(comsDir, "sockets");
  mkdirSync(sockDir, { recursive: true });
  const sockPath = join(sockDir, `${overrides.coms_session_id}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(sockPath, () => { server.off("error", rej); res(); }); });
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    try { unlinkSync(sockPath); } catch { /* ignore */ }
  });
  return {
    coms_session_id: overrides.coms_session_id, name: overrides.name, purpose: overrides.purpose ?? "work",
    model: "worker-model", color: "#3b82f6", pid: process.pid, endpoint: sockPath, cwd: tmpdir(),
    started_at: new Date().toISOString(), explicit: false, version: 1, busy: false, queue_depth: 0,
    context_used_pct: 10, heartbeat_at: new Date().toISOString(),
    ...(overrides.instance_id ? { instance_id: overrides.instance_id } : {}),
  };
}

async function waitFor(predicate: () => boolean, label = "condition", timeoutMs = 5_000): Promise<void> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) { if (predicate()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (cleanups.length > 0) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
  resetSessionBridge({ all: true });
});

async function setupWrapper(opts: { project?: string; pendingSpawnTtlMs?: number; spawnProcess?: (...args: any[]) => any } = {}) {
  const { workspace, comsDir } = makeWorkspace();
  const children: FakeChild[] = [];
  const pi = createFakePi();
  let registered!: ReturnType<typeof registerComs>;
  withSubagentChildEnv(undefined, () => {
    withSupervisedComsPeerEnv(undefined, () => {
      registered = registerComs(pi as any, {
        comsDir, sessionId: "spawner-sid", registerSignalHandlers: false, pendingSpawnTtlMs: opts.pendingSpawnTtlMs,
        spawnProcess: (opts.spawnProcess ?? ((_c: string, _a: string[], sOpts?: { env?: NodeJS.ProcessEnv }) => {
          const child = createFakeChild(51000 + children.length, sOpts?.env?.PI_COMS_SPAWN_INSTANCE_ID);
          children.push(child);
          return child;
        })) as any,
        readSetting: ((_cwd: string, k: string) => (k === "coms_peer_sandbox" ? "off" : k === "coms_max_concurrent_peers" ? 5 : undefined)) as any,
      });
    });
  });
  const ctx = makeCtx(workspace, "spawner-sid");
  await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
  cleanups.push(async () => { await registered.runtime.stop({ reason: "stop" }); });
  if (opts.project) {
    const startRes = await pi.tools.get("coms_start").execute("start-1", { cname: "orchestrator", project: opts.project }, undefined, undefined, ctx);
    assert.equal(startRes.details.ok, true);
  }
  return { pi, ctx, workspace, comsDir, children, registry: new ComsRegistry(comsDir), registered };
}

describe("coms spawned-peer join wake (#1680)", () => {
  it("wakes spawner one-shot on matching instance_id (incl. cross-project & solo first peer) and stays silent on heartbeats/reconnects", async () => {
    const { pi, comsDir, children, registry } = await setupWrapper({ project: "proj-wake" });

    // Same-project spawn -> wakes once, silent on heartbeat, silent on reconnect
    await pi.tools.get("coms_peer_spawn").execute("sp-1", { cname: "worker-a", project: "proj-wake", purpose: "build PR" });
    assert.ok(children[0]?.spawnInstanceId);
    const e1 = await makeRegistryEntry(comsDir, { coms_session_id: "wa-1", name: "worker-a", instance_id: children[0]!.spawnInstanceId });
    registry.writeEntryAtomic(e1, "proj-wake");
    await waitFor(() => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE && c.msg.content?.includes("worker-a")));

    // Heartbeat does not re-emit
    registry.writeEntryAtomic({ ...e1, context_used_pct: 42, heartbeat_at: new Date(Date.now() + 1000).toISOString() }, "proj-wake");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length, 1);

    // Reconnect stays non-waking
    unlinkSync(join(registry.projectAgentsDir("proj-wake"), "wa-1.json"));
    await waitFor(() => pi.sendMessageCalls.some((c) => c.msg.customType === "coms-peer-left"));
    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "wa-2", name: "worker-a", instance_id: children[0]!.spawnInstanceId }), "proj-wake");
    await waitFor(() => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 2);
    const joined = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE);
    assert.deepEqual(joined[0]!.opts, { deliverAs: "followUp", triggerTurn: true });
    assert.deepEqual(joined[1]!.opts, { triggerTurn: false });

    // Cross-project spawn wakes spawner
    await pi.tools.get("coms_peer_spawn").execute("sp-cross", { cname: "cross-w", project: "proj-remote", purpose: "remote" });
    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "cw-1", name: "cross-w", instance_id: children[1]!.spawnInstanceId }), "proj-remote");
    await waitFor(() => pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE && c.msg.content?.includes("cross-w")));
    assert.deepEqual(pi.sendMessageCalls.find((c) => c.msg.content?.includes("cross-w"))!.opts, { deliverAs: "followUp", triggerTurn: true });

    // Solo first-peer session wakes when its first spawned peer joins
    const soloWs = makeWorkspace();
    const soloPi = createFakePi();
    const soloRt: ComsPeerRuntime = createComsPeerRuntime(soloPi as any, { deferred: true, comsDir: soloWs.comsDir, sessionId: "solo-sid", registerSignalHandlers: false, allowSubagentChild: true });
    cleanups.push(() => soloRt.stop({ reason: "stop" }));
    await soloRt.start(makeCtx(soloWs.workspace, "solo-sid"), { flags: { cname: "solo", project: "proj-solo" }, origin: "auto" });
    soloRt.markPendingSpawnedPeer("proj-solo", "first-w");
    new ComsRegistry(soloWs.comsDir).writeEntryAtomic(await makeRegistryEntry(soloWs.comsDir, { coms_session_id: "fw-1", name: "first-w" }), "proj-solo");
    await waitFor(() => soloPi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE));
    assert.deepEqual(soloPi.sendMessageCalls.find((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE)!.opts, { deliverAs: "followUp", triggerTurn: true });
  });

  it("isolates impostor/unrelated/revive joins and wakes on coms_start for pre-connected spawns", async () => {
    // 1. Pre-connect spawn wakes when coms_start runs
    const pre = await setupWrapper();
    await pre.pi.tools.get("coms_peer_spawn").execute("sp-pre", { cname: "early-w", project: "proj-pre" });
    pre.registry.writeEntryAtomic(await makeRegistryEntry(pre.comsDir, { coms_session_id: "ew-1", name: "early-w", instance_id: pre.children[0]!.spawnInstanceId }), "proj-pre");
    await pre.pi.tools.get("coms_start").execute("st-pre", { cname: "orch", project: "proj-pre" }, undefined, undefined, pre.ctx);
    assert.deepEqual(pre.pi.sendMessageCalls.find((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE)?.opts, { deliverAs: "followUp", triggerTurn: true });

    // 2. Unrelated peer, same-name impostor (marker preserved for real child), and /coms TUI revive stay non-waking
    const { pi, workspace, comsDir, children, registry, registered } = await setupWrapper({ project: "proj-iso" });
    await pi.tools.get("coms_peer_spawn").execute("sp-shared", { cname: "shared-w", project: "proj-iso" });

    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "other-1", name: "unrelated-w" }), "proj-iso");
    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "imp-1", name: "shared-w", instance_id: "wrong-inst" }), "proj-iso");
    await waitFor(() => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 2);

    // Real child still wakes
    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "real-1", name: "shared-w", instance_id: children[0]!.spawnInstanceId }), "proj-iso");
    await waitFor(() => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 3);

    // /coms TUI revive stays silent
    const revOut = await registered.revivePeer({ project: "proj-iso", name: "rev-w", pid: null, cwd: workspace, purpose: "old", endpoint: "", busy: false, queueDepth: null, contextUsedPct: null, startedAt: new Date().toISOString(), heartbeatAt: null, origin: null, createdBy: "agent", piSessionId: "prev", stopped: true });
    assert.equal(revOut.ok, true);
    registry.writeEntryAtomic(await makeRegistryEntry(comsDir, { coms_session_id: "rev-1", name: "rev-w" }), "proj-iso");
    await waitFor(() => pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 4);

    const opts = pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).map((c) => c.opts);
    assert.deepEqual(opts, [{ triggerTurn: false }, { triggerTurn: false }, { deliverAs: "followUp", triggerTurn: true }, { triggerTurn: false }]);
  });

  it("clears markers on failure, sync throw, TTL expiry, and shutdown while preserving live sibling markers", async () => {
    // 1. Overlapping spawns: failing second or exiting first preserves the other's marker
    const ov = await setupWrapper({ project: "proj-ov" });
    await ov.pi.tools.get("coms_peer_spawn").execute("sp-o1", { cname: "ov-w", project: "proj-ov" });
    await ov.pi.tools.get("coms_peer_spawn").execute("sp-o2", { cname: "ov-w", project: "proj-ov" });
    ov.children[0]!.emit("exit", 1, null);
    ov.registry.writeEntryAtomic(await makeRegistryEntry(ov.comsDir, { coms_session_id: "ov-2", name: "ov-w", instance_id: ov.children[1]!.spawnInstanceId }), "proj-ov");
    await waitFor(() => ov.pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE));
    assert.deepEqual(ov.pi.sendMessageCalls.find((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE)!.opts, { deliverAs: "followUp", triggerTurn: true });

    // 2. Child error, TTL expiry, and stop/restart all clear markers so later join is triggerTurn: false
    const clr = await setupWrapper({ project: "proj-clr", pendingSpawnTtlMs: 30 });
    await clr.pi.tools.get("coms_peer_spawn").execute("sp-err", { cname: "err-w", project: "proj-clr" });
    clr.children[0]!.emit("error", new Error("ENOENT"));
    await clr.pi.tools.get("coms_peer_spawn").execute("sp-ttl", { cname: "ttl-w", project: "proj-clr" });
    await new Promise((r) => setTimeout(r, 70));

    clr.registry.writeEntryAtomic(await makeRegistryEntry(clr.comsDir, { coms_session_id: "e1", name: "err-w", instance_id: clr.children[0]!.spawnInstanceId }), "proj-clr");
    clr.registry.writeEntryAtomic(await makeRegistryEntry(clr.comsDir, { coms_session_id: "t1", name: "ttl-w", instance_id: clr.children[1]!.spawnInstanceId }), "proj-clr");
    await waitFor(() => clr.pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 2);

    // Stop + restart clears pending spawn marker
    await clr.pi.tools.get("coms_peer_spawn").execute("sp-st", { cname: "stop-w", project: "proj-clr" });
    await clr.registered.runtime.stop({ reason: "stop" });
    await clr.registered.runtime.start(clr.ctx, { flags: { cname: "orchestrator", project: "proj-clr" }, origin: "tool" });
    clr.registry.writeEntryAtomic(await makeRegistryEntry(clr.comsDir, { coms_session_id: "s1", name: "stop-w", instance_id: clr.children[2]!.spawnInstanceId }), "proj-clr");
    await waitFor(() => clr.pi.sendMessageCalls.filter((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE).length === 3);

    for (const c of clr.pi.sendMessageCalls.filter((x) => x.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE)) {
      assert.deepEqual(c.opts, { triggerTurn: false });
    }

    // 3. Synchronous spawnProcess throw clears marker
    const thr = await setupWrapper({ project: "proj-thr", spawnProcess: () => { throw new Error("EACCES"); } });
    assert.equal((await thr.pi.tools.get("coms_peer_spawn").execute("sp-t", { cname: "boom-w", project: "proj-thr" })).details.ok, false);
    thr.registry.writeEntryAtomic(await makeRegistryEntry(thr.comsDir, { coms_session_id: "b1", name: "boom-w" }), "proj-thr");
    await waitFor(() => thr.pi.sendMessageCalls.some((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE));
    assert.deepEqual(thr.pi.sendMessageCalls.find((c) => c.msg.customType === COMS_PEER_JOINED_CUSTOM_TYPE)!.opts, { triggerTurn: false });
  });
});
