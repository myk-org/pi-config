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

  const emitShutdown = async () => {
    for (const fn of handlers.get("session_shutdown") ?? []) {
      await fn({ reason: "test" }, {});
    }
  };

  return { pi, tools, sentUserMessages, emitShutdown };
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
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;

  beforeEach(() => {
    prevSup = process.env.PI_COMS_SUPERVISED_PEER;
    prevSub = process.env.PI_SUBAGENT_CHILD;
    prevMaxEnv = process.env.PI_COMS_MAX_CONCURRENT_PEERS;
    prevSandboxEnv = process.env.PI_COMS_PEER_SANDBOX;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_MAX_CONCURRENT_PEERS;
    delete process.env.PI_COMS_PEER_SANDBOX;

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

    setGlobalSettingsPath(null);
    clearSettingsCache();
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("omits hardcoded default 5 and instructs direct spawning + automatic slot notification in tool description and rules", async () => {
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
    } finally {
      await fake.emitShutdown();
    }
  });

  it("returns error + waiting notice and writes sanitized waiter marker when coms_peer_spawn hits the cap", async () => {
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

      const waiters = readActiveSpawnWaiters(peersDir);
      assert.equal(waiters.length, 1);
      assert.equal(waiters[0].ownerPid, process.pid);
      const rawMarker = fs.readFileSync(waiters[0].filePath!, "utf8");
      assert.doesNotMatch(rawMarker, /peer-2/);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("deduplicates repeated capped spawns with bounded pending names and keeps a single waiter marker", () => {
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
      waitlist.tagWaiting("peer-a");
      waitlist.tagWaiting("peer-a");
      waitlist.tagWaiting("peer-b");
      waitlist.tagWaiting("peer-c");
      waitlist.tagWaiting("peer-d"); // exceeds maxPendingNames=3

      assert.equal(waitlist.isWaiting(), true);
      assert.deepEqual(waitlist.getPendingNames(), ["peer-a", "peer-b", "peer-c"]);
      assert.equal(readActiveSpawnWaiters(peersDir).length, 1);
    } finally {
      waitlist.dispose();
    }
  });

  it("delivers one followUp notification when a slot frees via peersDir change and stops all handles", async () => {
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
      assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

      // Simulate another Pi session releasing its peer slot in peersDir
      fs.unlinkSync(slotPath);
      await waitFor(() => fake.sentUserMessages.length === 1);

      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.equal(
        fake.sentUserMessages[0].content,
        "[COMS] Peer slot available (0/1 active) — you can now spawn peer(s): peer-2 via coms_peer_spawn.",
      );
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

      // Subsequent peersDir churn must NOT emit duplicate notifications
      const churnSlot = writeActiveSlot(peersDir, "peer-3");
      fs.unlinkSync(churnSlot);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(fake.sentUserMessages.length, 1);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("delivers followUp notification immediately when coms_max_concurrent_peers is raised via settings change", async () => {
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

      // Raise setting to 0 (unlimited) and emit orchestrator:settings-changed
      fs.writeFileSync(
        path.join(globalDir, "pi-config-settings.json"),
        JSON.stringify({ coms_peer_sandbox: "off", coms_max_concurrent_peers: 0 }),
      );
      clearSettingsCache();
      fake.pi.events.emit("orchestrator:settings-changed", { key: "coms_max_concurrent_peers", cwd: repoDir });

      assert.equal(fake.sentUserMessages.length, 1);
      assert.equal(fake.sentUserMessages[0].options?.deliverAs, "followUp");
      assert.equal(
        fake.sentUserMessages[0].content,
        "[COMS] Peer slot available (1/unlimited active) — you can now spawn peer(s): peer-2 via coms_peer_spawn.",
      );
      assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
    } finally {
      await fake.emitShutdown();
    }
  });

  it("clears pending peer from waitlist when manual coms_peer_spawn succeeds before notification fires", async () => {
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

      // Slot opens and caller manually retries peer-2 before debounce fires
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

  it("stops watcher and timers cleanly when waitlist empties and on session_shutdown with zero leaked handles", async () => {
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

    // Slot frees -> clears waitlist and closes watcher/timers immediately
    available = true;
    assert.equal(waitlist.checkNow("test_free"), true);
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
    assert.equal(events.length, 1);

    // Re-tag then dispose (simulating session_shutdown while waiting)
    available = false;
    waitlist.tagWaiting("peer-y");
    assert.equal(waitlist.hasActiveHandles(), true);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

    waitlist.dispose();
    assert.equal(waitlist.isWaiting(), false);
    assert.equal(waitlist.hasActiveHandles(), false);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);

    // Disposed waitlist must never fire even if capacity opens later
    available = true;
    assert.equal(waitlist.tagWaiting("peer-z"), false);
    assert.equal(waitlist.checkNow("after_dispose"), false);
    assert.equal(events.length, 1);
  });

  it("cleans up waiter marker on registerComs session_shutdown while waiting", async () => {
    const peersDir = path.join(comsDir, "peers");
    writeActiveSlot(peersDir, "peer-1");

    const fake = makeFakePi();
    registerComs(fake.pi, {
      comsDir,
      registerSignalHandlers: false,
      slotWaitlistDebounceMs: 50,
      slotWaitlistPollMs: 5_000,
    });

    const res = await fake.tools.get("coms_peer_spawn").execute("tc-1", {
      cname: "peer-2",
      project: "demo",
      cwd: repoDir,
    });
    assert.equal(res.isError, true);
    assert.equal(readActiveSpawnWaiters(peersDir).length, 1);

    await fake.emitShutdown();
    assert.equal(readActiveSpawnWaiters(peersDir).length, 0);
  });

  it("filters dead-PID waiter markers without mutating on read-only reads and prunes when requested", () => {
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

    const pruned = readActiveSpawnWaiters(peersDir, { prune: true, isOwnerAlive: (pid) => pid === 1111 });
    assert.deepEqual(pruned.map((w) => w.token), ["live"]);
    assert.equal(fs.existsSync(deadPath), false);
    assert.equal(fs.existsSync(badPath), false);
    assert.equal(fs.existsSync(livePath), true);
  });

  it("formats slot-available notification safely and surfaces spawnWaiters/waitingForSlot on PiDash payload", () => {
    assert.equal(
      formatPeerSlotAvailableMessage({ activeCount: 2, maxPeers: 5, pendingNames: ["p1\n\x1b[31m", "p2"] }),
      "[COMS] Peer slot available (2/5 active) — you can now spawn peer(s): p1, p2 via coms_peer_spawn.",
    );
    assert.equal(
      formatPeerSlotAvailableMessage({ activeCount: 0, maxPeers: 3, pendingNames: [] }),
      "[COMS] Peer slot available (0/3 active) — you can now spawn a peer via coms_peer_spawn.",
    );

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
