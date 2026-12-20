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
  readActiveSpawnWaiters,
} from "../../../extensions/coms/coms-peers.ts";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";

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

function writeActiveSlot(peersDir: string, name: string, project = "demo", token = `tok-${name}`): string {
  fs.mkdirSync(peersDir, { recursive: true });
  const slotPath = path.join(peersDir, `.slot-${token}.slot`);
  fs.writeFileSync(
    slotPath,
    JSON.stringify({ name, project, ownerPid: process.pid, token, createdAt: new Date().toISOString() }),
  );
  return slotPath;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("COMS peer spawn no-self-cap & automatic slot waitlist (#1832)", () => {
  let prevSup: string | undefined;
  let prevSub: string | undefined;
  let prevMaxEnv: string | undefined;
  let prevSandboxEnv: string | undefined;
  let prevComsDirEnv: string | undefined;
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;

  beforeEach(() => {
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
  });

  afterEach(() => {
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

  it("instructs direct spawning without default 5 in coms_peer_spawn tool description", async () => {
    const fake = makeFakePi();
    registerComs(fake.pi, { comsDir, registerSignalHandlers: false });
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

  it("returns cap error with waitlist notice when coms_peer_spawn hits the cap", async () => {
    const peersDir = path.join(comsDir, "peers");
    writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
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
    } finally {
      await fake.emitShutdown();
    }
  });

  it("persists sanitized project, cwd, and model metadata in atomic waiter markers", async () => {
    const peersDir = path.join(comsDir, "peers");
    writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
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

      const files = fs.readdirSync(peersDir);
      assert.equal(files.some((f) => f.endsWith(".tmp")), false, "no leftover atomic temp files");

      const waiters = readActiveSpawnWaiters(peersDir);
      assert.equal(waiters.length, 1);
      assert.equal(waiters[0].ownerPid, process.pid);
      assert.equal(waiters[0].sessionId, "sess-1832-abc");
      assert.deepEqual(waiters[0].pending, [
        {
          name: "peer-2",
          project: "demo",
          cwd: repoDir,
          model: "google/gemini-2.5-pro",
        },
      ]);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("evicts oldest pending entry so the latest blocked peer stays tracked when waitlist is full", () => {
    const peersDir = path.join(comsDir, "peers");
    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => peersDir,
      checkCapacity: () => ({ available: false, activeCount: 1, maxPeers: 1 }),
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
      assert.equal(readActiveSpawnWaiters(peersDir).length, 1);
      assert.deepEqual(
        readActiveSpawnWaiters(peersDir)[0].pending.map((p) => p.name),
        ["peer-b", "peer-c", "peer-d"],
      );
    } finally {
      waitlist.dispose();
    }
  });

  it("deduplicates repeated capped spawns for the same peer and refreshes its metadata", () => {
    const peersDir = path.join(comsDir, "peers");
    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => peersDir,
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
      assert.equal(readActiveSpawnWaiters(peersDir).length, 1);
    } finally {
      waitlist.dispose();
    }
  });

  it("delivers one followUp notification when a slot frees via peersDir change", async () => {
    const peersDir = path.join(comsDir, "peers");
    const slotPath = writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);
      assert.equal(fake.sentUserMessages.length, 0);

      fs.unlinkSync(slotPath);
      await waitFor(() => fake.sentUserMessages.length === 1);

      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.equal(
        fake.sentUserMessages[0].content,
        `[COMS] Peer slot available (0/1 active) — you can now spawn peer(s): peer-2 (project: demo, cwd: ${repoDir}) via coms_peer_spawn.`,
      );
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

      // Subsequent peersDir churn must not emit duplicate notifications
      const churnSlot = writeActiveSlot(peersDir, "peer-3");
      fs.unlinkSync(churnSlot);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fake.sentUserMessages.length, 1);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("delivers followUp notification immediately when coms_max_concurrent_peers is raised", async () => {
    const peersDir = path.join(comsDir, "peers");
    writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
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

      assert.equal(fake.sentUserMessages.length, 1);
      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.match(fake.sentUserMessages[0].content, /1\/unlimited active/);
      assert.match(fake.sentUserMessages[0].content, /peer-2/);
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("continues notifying on capped spawns in a new session after session_shutdown", async () => {
    const peersDir = path.join(comsDir, "peers");
    const slotPath = writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
    });

    const first = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
      cname: "old-peer",
      project: "demo",
      cwd: repoDir,
    });
    assert.equal(first.isError, true);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

    // Simulate /new: shutdown old session, then start a new session in the same extension instance
    await fake.emitShutdown();
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
    await fake.emitSessionStart("new", repoDir);

    const second = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
      cname: "new-peer",
      project: "demo",
      cwd: repoDir,
    });
    assert.equal(second.isError, true);
    assert.ok(second.content[0]?.text.includes(PEER_SLOT_WAITLIST_ERROR_SUFFIX));
    assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

    fs.unlinkSync(slotPath);
    await waitFor(() => fake.sentUserMessages.length === 1);
    assert.match(fake.sentUserMessages[0].content, /new-peer/);
    assert.doesNotMatch(fake.sentUserMessages[0].content, /old-peer/);

    await fake.emitShutdown();
  });

  it("clears pending peer from waitlist when manual coms_peer_spawn succeeds", async () => {
    const peersDir = path.join(comsDir, "peers");
    const slotPath = writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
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

      fs.unlinkSync(slotPath);
      const ok = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(ok.details.ok, true);
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

      await new Promise((r) => setTimeout(r, 320));
      assert.equal(fake.sentUserMessages.length, 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("re-tags waitlist if a retried spawn child emits startup error while cap is full", async () => {
    const peersDir = path.join(comsDir, "peers");
    const slotPath = writeActiveSlot(peersDir, "peer-1");
    let spawnedChild: EventEmitter | null = null;

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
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

      // Slot opens, retry launches, another session fills the slot before child emits startup error
      fs.unlinkSync(slotPath);
      const retry = await fake.tools.get("coms_peer_spawn").execute("tc-2", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(retry.details.ok, true);
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

      const competitorSlot = writeActiveSlot(peersDir, "peer-competitor");
      spawnedChild!.emit("error", new Error("spawn ENOENT"));
      assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

      // Once competitor frees its slot, the re-tagged session gets notified
      fs.unlinkSync(competitorSlot);
      await waitFor(() => fake.sentUserMessages.length === 1);
      assert.match(fake.sentUserMessages[0].content, /peer-2/);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("stops watcher and timers when waitlist empties after slot notification", () => {
    const peersDir = path.join(comsDir, "peers");
    let available = false;
    const events: string[] = [];

    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => peersDir,
      checkCapacity: () => ({ available, activeCount: available ? 0 : 1, maxPeers: 1 }),
      onSlotAvailable: (ev) => events.push(ev.message),
      debounceMs: 20,
      pollIntervalMs: 5_000,
    });

    assert.equal(waitlist.hasActiveHandles(), false);
    waitlist.tagWaiting("peer-x");
    assert.equal(waitlist.hasActiveHandles(), true);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

    available = true;
    assert.equal(waitlist.checkNow("test_free"), true);
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
    assert.equal(events.length, 1);
  });

  it("stops watcher and blocks future notifications once disposed", () => {
    const peersDir = path.join(comsDir, "peers");
    let available = false;
    const events: string[] = [];

    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => peersDir,
      checkCapacity: () => ({ available, activeCount: available ? 0 : 1, maxPeers: 1 }),
      onSlotAvailable: (ev) => events.push(ev.message),
      debounceMs: 20,
      pollIntervalMs: 5_000,
    });

    waitlist.tagWaiting("peer-y");
    assert.equal(waitlist.hasActiveHandles(), true);
    waitlist.dispose();
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

    available = true;
    assert.equal(waitlist.tagWaiting("peer-z"), false);
    assert.equal(waitlist.checkNow("after_dispose"), false);
    assert.equal(events.length, 0);
  });

  it("expires abandoned waitlist entries silently after TTL", () => {
    const peersDir = path.join(comsDir, "peers");
    let nowMs = 10_000;
    let available = false;
    const events: string[] = [];

    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => peersDir,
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

      // Advance clock past TTL and free a slot -> must expire silently with zero notifications
      nowMs += 600;
      available = true;
      assert.equal(waitlist.checkNow("poll"), false);
      assert.equal(waitlist.isWaiting(), false);
      assert.equal(waitlist.hasActiveHandles(), false);
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
      assert.equal(events.length, 0);
    } finally {
      waitlist.dispose();
    }
  });

  it("refreshes PiDash coms-peers snapshot when another session writes a waiter marker", async () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });

    const fake = makeFakePi();
    registerComs(fake.pi, { comsDir, registerSignalHandlers: false });
    try {
      // Simulate PiDash ComsPanel subscribing to peer updates
      fake.pi.events.emit("pidash:coms-peers-request", { scope: "all", requestId: "req-1" });
      await waitFor(
        () => fake.emittedEvents.some((e) => e.name === "pidash:coms-peers"),
        2_000,
      );
      const initialSnapshots = fake.emittedEvents.filter((e) => e.name === "pidash:coms-peers");
      assert.equal(initialSnapshots.length, 1);
      assert.equal((initialSnapshots[0].data as any).spawnWaiters, 0);

      // Simulate another Pi process writing a waiter marker
      const externalMarker = path.join(peersDir, ".waiter-external.waiter");
      fs.writeFileSync(
        externalMarker,
        JSON.stringify({ token: "external", ownerPid: process.pid, createdAt: new Date().toISOString(), pending: [] }),
      );

      await waitFor(
        () =>
          fake.emittedEvents.filter((e) => e.name === "pidash:coms-peers" && (e.data as any).spawnWaiters === 1)
            .length >= 1,
        2_000,
      );
    } finally {
      await fake.emitShutdown();
    }
  });

  it("rebinds PiDash peersDir watcher when coms_dir changes while subscribed", async () => {
    const comsDirA = makeTempDir("coms-dir-a-");
    const comsDirB = makeTempDir("coms-dir-b-");
    fs.mkdirSync(path.join(comsDirA, "peers"), { recursive: true });
    fs.mkdirSync(path.join(comsDirB, "peers"), { recursive: true });

    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_dir: comsDirA, coms_peer_sandbox: "off", coms_max_concurrent_peers: 1 }),
    );
    clearSettingsCache();

    const fake = makeFakePi();
    registerComs(fake.pi, { registerSignalHandlers: false });
    try {
      fake.pi.events.emit("pidash:coms-peers-request", { scope: "all", requestId: "req-a" });

      // Switch active coms_dir setting to comsDirB and notify settings-changed
      fs.writeFileSync(
        path.join(globalDir, "pi-config-settings.json"),
        JSON.stringify({ coms_dir: comsDirB, coms_peer_sandbox: "off", coms_max_concurrent_peers: 1 }),
      );
      clearSettingsCache();
      fake.pi.events.emit("orchestrator:settings-changed", { key: "coms_dir", cwd: repoDir });

      // Writing a waiter marker in the NEW comsDirB must trigger a refreshed snapshot
      fs.writeFileSync(
        path.join(comsDirB, "peers", ".waiter-dir-b.waiter"),
        JSON.stringify({ token: "dir-b", ownerPid: process.pid, createdAt: new Date().toISOString(), pending: [] }),
      );

      await waitFor(
        () =>
          fake.emittedEvents.filter((e) => e.name === "pidash:coms-peers" && (e.data as any).spawnWaiters === 1)
            .length >= 1,
        2_000,
      );
    } finally {
      await fake.emitShutdown();
    }
  });

  it("moves waiter marker and rebinds waitlist watcher when coms_dir changes", async () => {
    const comsDirA = makeTempDir("coms-wl-dir-a-");
    const comsDirB = makeTempDir("coms-wl-dir-b-");
    const peersDirA = path.join(comsDirA, "peers");
    const peersDirB = path.join(comsDirB, "peers");
    writeActiveSlot(peersDirA, "peer-a1");
    const slotB = writeActiveSlot(peersDirB, "peer-b1");

    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_dir: comsDirA, coms_peer_sandbox: "off", coms_max_concurrent_peers: 1 }),
    );
    clearSettingsCache();

    const fake = makeFakePi();
    registerComs(fake.pi, {
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 25,
      slotWaitlistPollMs: 5_000,
    });
    try {
      const capped = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
        cname: "peer-2",
        project: "demo",
        cwd: repoDir,
      });
      assert.equal(capped.isError, true);
      assert.equal(readActiveSpawnWaiters(peersDirA).length, 1);
      assert.equal(readActiveSpawnWaiters(peersDirB).length, 0);

      // Switch coms_dir to comsDirB -> marker moves from A to B and watcher rebinds to B
      fs.writeFileSync(
        path.join(globalDir, "pi-config-settings.json"),
        JSON.stringify({ coms_dir: comsDirB, coms_peer_sandbox: "off", coms_max_concurrent_peers: 1 }),
      );
      clearSettingsCache();
      fake.pi.events.emit("orchestrator:settings-changed", { key: "coms_dir", cwd: repoDir });

      assert.equal(readActiveSpawnWaiters(peersDirA).length, 0);
      assert.equal(readActiveSpawnWaiters(peersDirB).length, 1);
      assert.equal(fake.sentUserMessages.length, 0);

      // Freeing the slot in comsDirB triggers immediate fs.watch notification
      fs.unlinkSync(slotB);
      await waitFor(() => fake.sentUserMessages.length === 1);
      assert.match(fake.sentUserMessages[0].content, /peer-2/);
      assert.equal(readActiveSpawnWaiters(peersDirB).length, 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("preserves old waiter marker if directory move fails and retries on next check", () => {
    const dirA = path.join(makeTempDir("coms-move-a-"), "peers");
    const blockedRoot = makeTempDir("coms-move-blocked-");
    const blockedPeers = path.join(blockedRoot, "peers");
    // Create a regular file at `peers` so mkdirSync/write to blockedPeers fails
    fs.writeFileSync(blockedPeers, "not-a-directory");

    let activeDir = dirA;
    const waitlist = createPeerSlotWaitlist({
      getPeersDir: () => activeDir,
      checkCapacity: () => ({ available: false, activeCount: 1, maxPeers: 1 }),
      onSlotAvailable: () => {},
      debounceMs: 50,
      pollIntervalMs: 5_000,
    });
    try {
      waitlist.tagWaiting("peer-1");
      assert.equal(readActiveSpawnWaiters(dirA).length, 1);

      // Attempt move to unwritable path -> old marker in dirA must remain intact
      activeDir = blockedPeers;
      waitlist.syncPeersDir();
      assert.equal(readActiveSpawnWaiters(dirA).length, 1);

      // Once destination becomes a writable directory, next check moves marker cleanly
      fs.unlinkSync(blockedPeers);
      fs.mkdirSync(blockedPeers, { recursive: true });
      waitlist.checkNow("poll");
      assert.equal(readActiveSpawnWaiters(dirA).length, 0);
      assert.equal(readActiveSpawnWaiters(blockedPeers).length, 1);
    } finally {
      waitlist.dispose();
    }
  });

  it("ignores dead-PID waiter markers without mutating on read-only reads", () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const livePath = path.join(peersDir, ".waiter-live.waiter");
    const deadPath = path.join(peersDir, ".waiter-dead.waiter");
    const badPath = path.join(peersDir, ".waiter-bad.waiter");
    fs.writeFileSync(livePath, JSON.stringify({ token: "live", ownerPid: 1111, createdAt: new Date().toISOString() }));
    fs.writeFileSync(deadPath, JSON.stringify({ token: "dead", ownerPid: 9999, createdAt: new Date().toISOString() }));
    fs.writeFileSync(badPath, "{not-json");

    const ro = readActiveSpawnWaiters(peersDir, { prune: false, isOwnerAlive: (pid) => pid === 1111 });
    assert.deepEqual(ro.map((w) => w.token), ["live"]);
    assert.equal(fs.existsSync(deadPath), true);
    assert.equal(fs.existsSync(badPath), true);
  });

  it("prunes dead-PID and corrupt waiter markers when prune is enabled", () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const livePath = path.join(peersDir, ".waiter-live.waiter");
    const deadPath = path.join(peersDir, ".waiter-dead.waiter");
    const badPath = path.join(peersDir, ".waiter-bad.waiter");
    fs.writeFileSync(livePath, JSON.stringify({ token: "live", ownerPid: 1111, createdAt: new Date().toISOString() }));
    fs.writeFileSync(deadPath, JSON.stringify({ token: "dead", ownerPid: 9999, createdAt: new Date().toISOString() }));
    fs.writeFileSync(badPath, "{not-json");

    const pruned = readActiveSpawnWaiters(peersDir, { prune: true, isOwnerAlive: (pid) => pid === 1111 });
    assert.deepEqual(pruned.map((w) => w.token), ["live"]);
    assert.equal(fs.existsSync(deadPath), false);
    assert.equal(fs.existsSync(badPath), false);
    assert.equal(fs.existsSync(livePath), true);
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

  it("includes spawnWaiters and waitingForSlot fields on buildPidashComsPeersPayload", () => {
    const payload = buildPidashComsPeersPayload({
      rows: [],
      cards: [],
      supervisedKeys: new Set(),
      self: { name: "main", project: "demo" },
      scope: "all",
      ownProject: "demo",
      activeSupervisedPeers: 5,
      maxConcurrentPeers: 5,
      spawnWaiters: 2,
      waitingForSlot: true,
    });
    assert.equal(payload.spawnWaiters, 2);
    assert.equal(payload.waitingForSlot, true);
  });
});
