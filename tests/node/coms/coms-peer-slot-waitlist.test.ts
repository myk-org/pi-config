import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  createPeerSlotWaitlist,
  formatPeerSlotAvailableMessage,
} from "../../../extensions/coms/coms-peers.ts";
import {
  fetchWsHubComsSnapshot,
  releaseWsHubSpawnSlot,
  reserveWsHubSpawnSlot,
} from "../../../extensions/coms/coms-registry.ts";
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
});
