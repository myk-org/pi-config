import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  PEER_SLOT_WAITLIST_ERROR_SUFFIX,
  createPeerSlotWaitlist,
  formatPeerSlotAvailableMessage,
} from "../../../extensions/coms/coms-peers.ts";
import {
  fetchWsHubComsSnapshot,
  registerWsHubSpawnWaiter,
  releaseWsHubSpawnSlot,
  reserveWsHubSpawnSlot,
} from "../../../extensions/coms/coms-registry.ts";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { startPiWsServer } from "../../../scripts/pi-ws-server.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const emittedEvents: Array<{ name: string; data: unknown }> = [];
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
          const i = list.indexOf(fn);
          if (i >= 0) list.splice(i, 1);
        };
      },
      emit(name: string, data: unknown) {
        emittedEvents.push({ name, data });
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

  const emitSessionStart = async (reason = "new", cwd = process.cwd()) => {
    for (const fn of handlers.get("session_start") ?? []) {
      await fn({ reason }, { cwd, mode: "rpc", hasUI: false });
    }
  };

  const emitShutdown = async () => {
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({ reason: "test" }, {});
    }
  };

  return { pi, tools, sentUserMessages, emittedEvents, emitSessionStart, emitShutdown };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("COMS peer spawn no-self-cap & hub-backed slot waitlist (#1832, #1934)", () => {
  let prevSup: string | undefined;
  let prevSub: string | undefined;
  let prevMaxEnv: string | undefined;
  let prevSandboxEnv: string | undefined;
  let prevComsDirEnv: string | undefined;
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;
  let wsServer: Awaited<ReturnType<typeof startPiWsServer>>;
  let wsHubUrl: string;

  beforeEach(async () => {
    prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    prevSub = process.env.PI_SUBAGENT_CHILD;
    prevMaxEnv = process.env.PI_COMS_MAX_CONCURRENT_PEERS;
    prevSandboxEnv = process.env.PI_COMS_PEER_SANDBOX;
    prevComsDirEnv = process.env.PI_COMS_DIR;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_MAX_CONCURRENT_PEERS;
    delete process.env.PI_COMS_PEER_SANDBOX;
    delete process.env.PI_COMS_DIR;

    comsDir = makeTempDir("coms-waitlist-");
    globalDir = makeTempDir("coms-waitlist-global-");
    repoDir = makeTempDir("coms-waitlist-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_peer_sandbox: "off", coms_max_concurrent_peers: 1 }),
    );
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();

    wsServer = await startPiWsServer({ port: 0, lockfilePath: null, comsQueuePath: null });
    wsHubUrl = `ws://127.0.0.1:${wsServer.port}/ws/peer`;
  });

  afterEach(async () => {
    await wsServer?.stop();
    if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
    if (prevSub === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSub;
    if (prevMaxEnv === undefined) delete process.env.PI_COMS_MAX_CONCURRENT_PEERS;
    else process.env.PI_COMS_MAX_CONCURRENT_PEERS = prevMaxEnv;
    if (prevSandboxEnv === undefined) delete process.env.PI_COMS_PEER_SANDBOX;
    else process.env.PI_COMS_PEER_SANDBOX = prevSandboxEnv;
    if (prevComsDirEnv === undefined) delete process.env.PI_COMS_DIR;
    else process.env.PI_COMS_DIR = prevComsDirEnv;

    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function seedActiveSlot(name: string, project = "demo", token = `tok-${name}`): Promise<string> {
    const res = await reserveWsHubSpawnSlot(
      { name, project, ownerPid: process.pid, token },
      { wsHubUrl },
    );
    assert.equal(res?.allowed, true);
    return token;
  }

  async function readWaitersCount(): Promise<number> {
    const snap = await fetchWsHubComsSnapshot({ wsHubUrl });
    return snap?.spawnWaiters ?? 0;
  }

  it("instructs direct spawning without default 5 in coms_peer_spawn tool description", async () => {
    const fake = makeFakePi();
    registerComs(fake.pi, { comsDir, wsHubUrl, registerSignalHandlers: false });
    try {
      const spawnTool = fake.tools.get("coms_peer_spawn");
      assert.ok(spawnTool, "expected coms_peer_spawn tool to be registered");
      const desc: string = spawnTool.description ?? "";
      assert.doesNotMatch(desc, /default\s+`?5`?/i);
      assert.match(desc, /never pre-check or self-cap/i);
      assert.match(desc, /call coms_peer_spawn directly/i);
      assert.match(desc, /coms_max_concurrent_peers/);
      assert.match(desc, /tags this session as waiting/i);
      assert.match(desc, /automatically notifies you when a peer slot opens/i);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("instructs direct spawning without default 5 in rules/56-coms-reference.md", () => {
    const rulesPath = path.resolve(import.meta.dirname, "../../../rules/56-coms-reference.md");
    const rulesContent = fs.readFileSync(rulesPath, "utf8");
    const spawnRow = rulesContent.split("\n").find((line) => line.startsWith("| Spawn a peer |"));
    assert.ok(spawnRow, "expected Spawn a peer row in rules/56-coms-reference.md");
    assert.doesNotMatch(spawnRow, /default\s+`?5`?/i);
    assert.match(spawnRow, /never pre-check or self-cap/i);
    assert.match(spawnRow, /call `coms_peer_spawn` directly/i);
    assert.match(spawnRow, /coms_max_concurrent_peers/);
    assert.match(spawnRow, /tags this session as waiting/i);
    assert.match(spawnRow, /automatically notifies this session when a slot frees up/i);
  });

  it("returns cap error with waitlist notice when coms_peer_spawn hits the cap with zero peersDir writes", async () => {
    await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
    });
    try {
      const res = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(res.isError, true);
      assert.equal(res.details.ok, false);
      const text: string = res.content[0]?.text ?? "";
      assert.match(text, /1\/1 active: peer-1/);
      assert.ok(text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX), `missing waitlist suffix in: ${text}`);
      assert.equal(fs.existsSync(path.join(comsDir, "peers")), false, "must never create peersDir on disk");
    } finally {
      await fake.emitShutdown();
    }
  });

  it("persists sanitized project, cwd, and model metadata in pi-ws-server waiter state", async () => {
    await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
    });
    try {
      const res = await fake.tools.get("coms_peer_spawn").execute(
        "tc-1",
        {
          cname: "peer-2",
          project: "demo",
          cwd: repoDir,
          model: "google/gemini-2.5-pro",
        },
        undefined,
        undefined,
        {
          cwd: repoDir,
          sessionManager: { getSessionId: () => "sess-1832-abc" },
          modelRegistry: {
            getAll: () => [{ provider: "google", id: "gemini-2.5-pro" }],
          },
        },
      );
      assert.equal(res.isError, true);

      await waitFor(async () => (await readWaitersCount()) === 1);
      const snap = await fetchWsHubComsSnapshot({ wsHubUrl });
      assert.equal(snap?.waiters.length, 1);
      assert.equal(snap?.waiters[0].ownerPid, process.pid);
      assert.equal(snap?.waiters[0].sessionId, "sess-1832-abc");
      assert.deepEqual(snap?.waiters[0].pending, [
        {
          name: "peer-2",
          project: "demo",
          cwd: repoDir,
          model: "google/gemini-2.5-pro",
        },
      ]);
      assert.equal(fs.existsSync(path.join(comsDir, "peers")), false);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("evicts oldest pending entry so the latest blocked peer stays tracked when waitlist is full", () => {
    const synced: Array<{ pending: Array<{ name: string }> }> = [];
    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available: false, activeCount: 1, maxPeers: 1 }),
      registerWaiter: (p) => { synced.push(p); },
      onSlotAvailable: () => {},
      debounceMs: 50,
      pollIntervalMs: 5_000,
      maxPendingNames: 3,
    });
    try {
      waitlist.tagWaiting({ name: "peer-a", project: "demo" });
      waitlist.tagWaiting({ name: "peer-a", project: "demo", model: "openai/gpt-5" });
      waitlist.tagWaiting({ name: "peer-b", project: "demo" });
      waitlist.tagWaiting({ name: "peer-c", project: "demo" });
      waitlist.tagWaiting({ name: "peer-d", project: "demo" });

      assert.equal(waitlist.isWaiting(), true);
      assert.deepEqual(waitlist.getPendingNames(), ["peer-b", "peer-c", "peer-d"]);
    } finally {
      waitlist.dispose();
    }
  });

  it("deduplicates repeated capped spawns for the same peer and refreshes its metadata", () => {
    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available: false, activeCount: 1, maxPeers: 1 }),
      onSlotAvailable: () => {},
      debounceMs: 50,
      pollIntervalMs: 5_000,
      maxPendingNames: 3,
    });
    try {
      waitlist.tagWaiting({ name: "peer-a", project: "demo" });
      waitlist.tagWaiting({ name: "peer-a", project: "demo", model: "openai/gpt-5" });

      assert.deepEqual(waitlist.getPendingNames(), ["peer-a"]);
      assert.equal(waitlist.getPendingRequests()[0]?.model, "openai/gpt-5");
    } finally {
      waitlist.dispose();
    }
  });

  it("delivers one followUp notification when a hub slot frees", async () => {
    const slotToken = await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 40,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);
      assert.equal(fake.sentUserMessages.length, 0);

      await releaseWsHubSpawnSlot({ token: slotToken }, { wsHubUrl });
      await waitFor(() => fake.sentUserMessages.length === 1);

      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.equal(
        fake.sentUserMessages[0].content,
        `[COMS] Peer slot available (0/1 active) — you can now spawn peer(s): peer-2 (project: demo, cwd: ${repoDir}) via coms_peer_spawn.`,
      );
      await waitFor(async () => (await readWaitersCount()) === 0);

      // Subsequent hub slot churn must not emit duplicate notifications
      const churn = await seedActiveSlot("peer-3");
      await releaseWsHubSpawnSlot({ token: churn }, { wsHubUrl });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fake.sentUserMessages.length, 1);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("delivers followUp notification immediately when coms_max_concurrent_peers is raised", async () => {
    await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 50,
      slotWaitlistPollMs: 5_000,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);

      fs.writeFileSync(
        path.join(globalDir, "pi-config-settings.json"),
        JSON.stringify({ coms_peer_sandbox: "off", coms_max_concurrent_peers: 0 }),
      );
      clearSettingsCache();
      fake.pi.events.emit("orchestrator:settings-changed", { key: "coms_max_concurrent_peers", cwd: repoDir });

      await waitFor(() => fake.sentUserMessages.length === 1);
      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.match(fake.sentUserMessages[0].content, /1\/unlimited active/);
      assert.match(fake.sentUserMessages[0].content, /peer-2/);
      await waitFor(async () => (await readWaitersCount()) === 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("continues notifying on capped spawns in a new session after session_shutdown", async () => {
    const slotToken = await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 40,
    });

    const first = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
      cname: "old-peer",
      project: "demo",
      cwd: repoDir,
    });
    assert.equal(first.isError, true);
    await waitFor(async () => (await readWaitersCount()) === 1);

    await fake.emitShutdown();
    await waitFor(async () => (await readWaitersCount()) === 0);
    await fake.emitSessionStart("new", repoDir);

    const second = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
      cname: "new-peer",
      project: "demo",
      cwd: repoDir,
    });
    assert.equal(second.isError, true);
    assert.ok(second.content[0]?.text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX));
    await waitFor(async () => (await readWaitersCount()) === 1);

    await releaseWsHubSpawnSlot({ token: slotToken }, { wsHubUrl });
    await waitFor(() => fake.sentUserMessages.length === 1);
    assert.match(fake.sentUserMessages[0].content, /new-peer/);
    assert.doesNotMatch(fake.sentUserMessages[0].content, /old-peer/);

    await fake.emitShutdown();
  });

  it("clears pending peer from waitlist when manual coms_peer_spawn succeeds", async () => {
    const slotToken = await seedActiveSlot("peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 250,
      slotWaitlistPollMs: 5_000,
      spawnProcess: (() => Object.assign(new EventEmitter(), { pid: 4242, unref: () => {} })) as any,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);

      await releaseWsHubSpawnSlot({ token: slotToken }, { wsHubUrl });
      const ok = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(ok.details.ok, true);
      await waitFor(async () => (await readWaitersCount()) === 0);

      await new Promise((r) => setTimeout(r, 320));
      assert.equal(fake.sentUserMessages.length, 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("re-tags waitlist if a retried spawn child emits startup error while cap is full", async () => {
    const slotToken = await seedActiveSlot("peer-1");
    let spawnedChild: EventEmitter | null = null;

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      wsHubUrl,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 40,
      spawnProcess: (() => {
        spawnedChild = Object.assign(new EventEmitter(), { pid: 4242, unref: () => {} });
        return spawnedChild;
      }) as any,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);

      await releaseWsHubSpawnSlot({ token: slotToken }, { wsHubUrl });
      const retry = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(retry.details.ok, true);
      await waitFor(async () => (await readWaitersCount()) === 0);

      const competitor = await seedActiveSlot("peer-competitor");
      spawnedChild!.emit("error", new Error("spawn ENOENT"));
      await waitFor(async () => (await readWaitersCount()) === 1);

      await releaseWsHubSpawnSlot({ token: competitor }, { wsHubUrl });
      await waitFor(() => fake.sentUserMessages.length === 1);
      assert.match(fake.sentUserMessages[0].content, /peer-2/);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("stops timers and cancels hub waiter when waitlist empties after slot notification", async () => {
    let available = false;
    const events: string[] = [];
    let cancelled = 0;

    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available, activeCount: available ? 0 : 1, maxPeers: 1 }),
      registerWaiter: () => {},
      cancelWaiter: () => { cancelled++; },
      onSlotAvailable: (ev) => events.push(ev.message),
      debounceMs: 20,
      pollIntervalMs: 5_000,
    });

    assert.equal(waitlist.hasActiveHandles(), false);
    waitlist.tagWaiting("peer-x");
    assert.equal(waitlist.hasActiveHandles(), true);

    available = true;
    assert.equal(await waitlist.checkNow("test_free"), true);
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    await waitFor(() => cancelled === 1);
    assert.equal(events.length, 1);
  });

  it("stops timers and blocks future notifications once disposed", async () => {
    let available = false;
    const events: string[] = [];
    let cancelled = 0;

    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available, activeCount: available ? 0 : 1, maxPeers: 1 }),
      registerWaiter: () => {},
      cancelWaiter: () => { cancelled++; },
      onSlotAvailable: (ev) => events.push(ev.message),
      debounceMs: 20,
      pollIntervalMs: 5_000,
    });

    waitlist.tagWaiting("peer-y");
    assert.equal(waitlist.hasActiveHandles(), true);
    waitlist.dispose();
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    await waitFor(() => cancelled === 1);

    available = true;
    assert.equal(waitlist.tagWaiting("peer-z"), false);
    assert.equal(await waitlist.checkNow("after_dispose"), false);
    assert.equal(events.length, 0);
  });

  it("expires abandoned waitlist entries silently after TTL", async () => {
    let nowMs = 10_000;
    let available = false;
    const events: string[] = [];

    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available, activeCount: available ? 0 : 1, maxPeers: 1 }),
      onSlotAvailable: (ev) => events.push(ev.message),
      debounceMs: 50,
      pollIntervalMs: 5_000,
      entryTtlMs: 500,
      now: () => nowMs,
    });
    try {
      waitlist.tagWaiting("abandoned-peer");
      assert.equal(waitlist.isWaiting(), true);

      nowMs += 600;
      available = true;
      assert.equal(await waitlist.checkNow("poll"), false);
      assert.equal(waitlist.isWaiting(), false);
      assert.equal(waitlist.hasActiveHandles(), false);
      assert.equal(events.length, 0);
    } finally {
      waitlist.dispose();
    }
  });

  it("reports hub-registered external waiters in PiDash coms-peers snapshots", async () => {
    const fake = makeFakePi();
    registerComs(fake.pi, { comsDir, wsHubUrl, registerSignalHandlers: false });
    try {
      fake.pi.events.emit("pidash:coms-peers-request", { scope: "all", requestId: "req-1" });
      await waitFor(() => fake.emittedEvents.some((e) => e.name === "pidash:coms-peers"), 2_000);
      assert.equal((fake.emittedEvents.find((e) => e.name === "pidash:coms-peers")!.data as any).spawnWaiters, 0);

      await registerWsHubSpawnWaiter(
        { token: "external", ownerPid: process.pid, pending: [{ name: "peer-ext", project: "demo" }] },
        { wsHubUrl },
      );

      fake.pi.events.emit("pidash:coms-peers-request", { scope: "all", requestId: "req-2" });
      await waitFor(
        () => fake.emittedEvents.some((e) => e.name === "pidash:coms-peers" && (e.data as any).spawnWaiters === 1),
        2_000,
      );
    } finally {
      await fake.emitShutdown();
    }
  });

  it("sanitizes slot-available notification text against control characters", () => {
    assert.equal(
      formatPeerSlotAvailableMessage({
        activeCount: 2,
        maxPeers: 5,
        pendingRequests: [
          { name: "p1\n\x1b[31m", project: "demo", model: "google/gemini-4-neon" },
          { name: "p2" },
        ],
      }),
      "[COMS] Peer slot available (2/5 active) — you can now spawn peer(s): p1 (project: demo, model: google/gemini-4-neon), p2 via coms_peer_spawn.",
    );
    assert.equal(
      formatPeerSlotAvailableMessage({ activeCount: 0, maxPeers: 3, pendingNames: [] }),
      "[COMS] Peer slot available (0/3 active) — you can now spawn a peer via coms_peer_spawn.",
    );
  });

  it("serializes hub register and cancel so a slow register cannot leave an abandoned waiter", async () => {
    const ops: string[] = [];
    let releaseSlowRegister!: () => void;
    const slowRegisterGate = new Promise<void>((r) => { releaseSlowRegister = r; });

    const waitlist = createPeerSlotWaitlist({
      checkCapacity: () => ({ available: false, activeCount: 1, maxPeers: 1 }),
      registerWaiter: async () => {
        ops.push("register:start");
        await slowRegisterGate;
        ops.push("register:end");
      },
      cancelWaiter: async () => {
        ops.push("cancel");
      },
      onSlotAvailable: () => {},
      debounceMs: 50,
      pollIntervalMs: 5_000,
    });

    waitlist.tagWaiting("peer-race");
    // Let registerWaiter start before clearing
    await new Promise((r) => setTimeout(r, 15));
    waitlist.clear();
    releaseSlowRegister();
    await waitFor(() => ops.includes("cancel"));
    assert.deepEqual(ops, ["register:start", "register:end", "cancel"]);
    waitlist.dispose();
  });

  it("includes spawnWaiters and waitingForSlot fields on buildPidashComsPeersPayload", () => {
    const payload = buildPidashComsPeersPayload({
      rows: [],
      cards: [],
      supervisedKeys: new Set(),
      self: null,
      scope: "all",
      ownProject: "demo",
      activeSupervisedPeers: 2,
      maxConcurrentPeers: 2,
      spawnWaiters: 2,
      waitingForSlot: true,
    });
    assert.equal(payload.spawnWaiters, 2);
    assert.equal(payload.waitingForSlot, true);
  });
});
