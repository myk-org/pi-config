/**
 * Tests for the subagent parent confirmation bridge over `pi-ws-server` (#1879, #1891).
 * Verifies real `confirm.*` RPC round-trips, token revocation, FIFO queueing,
 * AFK deferral, zero UDS fallback, child env scrubbing, and async spawn gating.
 */

import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedChildEnv, isolatedGitEnv } from "../helpers/isolated-env.js";
import { makeFileTempDir, makeTempDir } from "../helpers/temp-dirs.js";
import {
  CONFIRM_BRIDGE_URL_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
  createParentConfirmBridgeUi,
  createSubagentConfirmBridgeServer,
  type SelectPersistResult,
  type SubagentConfirmBridgeServer,
} from "../../../extensions/orchestrator/subagent-confirm-bridge.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { activateAfk, deactivateAfk } from "../../../extensions/orchestrator/afk-state.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { clearTrackedSettingsCache, evaluateBashPolicy } from "../../../extensions/orchestrator/bash-policy.js";
import {
  clearSettingsCache,
  getGlobalSettingsPath,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import type { BridgedUi } from "../../../extensions/shared/ui-bridge.js";
import { createWsHubClient, type WsHubClient } from "../../../extensions/shared/ws-hub-client.js";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";

let wsServer: PiWsServerHandle;
let wsBaseUrl = "";
const openBridges: SubagentConfirmBridgeServer[] = [];
const openClients: WsHubClient[] = [];
const ambientEnv = new Map<string, string | undefined>();
const ISOLATED_AMBIENT_KEYS = [
  "PI_SUBAGENT_CHILD",
  "PI_COMS_SUPERVISED_PEER",
  "PI_AFK_FILE",
  CONFIRM_BRIDGE_URL_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
] as const;

before(async () => {
  const afkDir = makeFileTempDir("scb-ambient-afk-");
  for (const key of ISOLATED_AMBIENT_KEYS) {
    ambientEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PI_AFK_FILE = path.join(afkDir, "afk.json");
  wsServer = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: path.join(afkDir, "pi-ws-server.lock"),
    registerSignalHandlers: false,
  });
  wsBaseUrl = `ws://127.0.0.1:${wsServer.port}`;
});

after(async () => {
  await wsServer?.stop();
  for (const [key, val] of ambientEnv.entries()) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

afterEach(() => {
  while (openBridges.length > 0) openBridges.pop()!.close();
  while (openClients.length > 0) openClients.pop()!.close();
});

function createMockPi() {
  const hooks = new Map<string, Array<(...args: any[]) => any>>();
  return {
    hooks,
    pi: {
      on(event: string, fn: (...args: any[]) => any) {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
      },
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      getAllTools: () => [{ name: "bash", annotations: { destructiveHint: true } }],
      events: { emit() {}, on: () => () => {} },
    } as any,
  };
}

function createInteractiveCtx(cwd: string, sessionId = "parent-sess-1879") {
  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      setStatus() {},
      setWidget() {},
    },
  };
  return { ctx, notifications };
}

function createMockBridgedUi(
  selectImpl: (
    ctx: any,
    title: string,
    options: string[],
    opts?: { blockedKind?: string; signal?: AbortSignal },
  ) => Promise<string | undefined>,
): BridgedUi {
  return {
    select: selectImpl as BridgedUi["select"],
    confirm: async () => false,
    input: async () => undefined,
  };
}

async function connectParentPeer(sessionId: string, cwd: string): Promise<WsHubClient> {
  const client = createWsHubClient({
    url: `${wsBaseUrl}/ws/peer`,
    reconnect: false,
    unrefSocket: true,
    hello: { sessionId, project: "test-proj", cwd, capabilities: ["session", "confirm"] },
  });
  openClients.push(client);
  const welcomed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("parent peer welcome timeout")), 5_000);
    client.onWelcome(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  client.connect();
  await welcomed;
  return client;
}

function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) {
    saved.set(key, process.env[key]);
    const val = overrides[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, prev] of saved.entries()) {
        if (prev === undefined) delete process.env[key];
        else process.env[key] = prev;
      }
    });
}

describe("subagent confirmation bridge over pi-ws-server (#1879, #1891)", () => {
  it("forwards approved select choice and notify messages from interactive parent to child", async () => {
    const tmpDir = makeTempDir("scb-ws-approve-");
    const { pi } = createMockPi();
    const { ctx, notifications } = createInteractiveCtx(tmpDir, "parent-approve");
    const wsClient = await connectParentPeer("parent-approve", tmpDir);
    const seen: Array<{ title: string; options: string[]; blockedKind?: string }> = [];

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, title, options, opts) => {
        seen.push({ title, options, blockedKind: opts?.blockedKind });
        return "Allow once";
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "backend-developer", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    assert.equal(issued.env[CONFIRM_BRIDGE_URL_ENV], `${wsBaseUrl}/ws/client`);
    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.ok(ui);

    const choice = await ui.select("Run destructive command?", ["Allow once", "No"]);
    assert.equal(choice, "Allow once");
    assert.equal(seen.length, 1);
    assert.match(seen[0].title, /^\[Subagent: backend-developer · sync · /);
    assert.equal(seen[0].blockedKind, "permission");

    await ui.notify("Allowed dangerous command once", "info");
    assert.deepEqual(notifications, [
      { message: "[backend-developer] Allowed dangerous command once", level: "info" },
    ]);
  });

  it("strips leading blank lines before prefixing subagent header", async () => {
    const tmpDir = makeTempDir("scb-ws-compact-title-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-compact-title");
    const wsClient = await connectParentPeer("parent-compact-title", tmpDir);
    let capturedTitle = "";

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, title) => {
        capturedTitle = title;
        return "Yes — run once";
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "git-expert", mode: "async", cwd: tmpDir });
    await bridge.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.ok(ui);

    const choice = await ui.select(
      "\n\n⚠️ Dangerous statement (of the full command):\n  git reset --hard HEAD",
      ["Yes — run once", "No"],
    );
    assert.equal(choice, "Yes — run once");
    assert.equal(
      capturedTitle,
      `[Subagent: git-expert · async · ${tmpDir}]\n⚠️ Dangerous statement (of the full command):\n  git reset --hard HEAD`,
    );
  });

  it("fails closed on revoked, unknown, or non-WS (legacy .sock) credentials", async () => {
    const tmpDir = makeTempDir("scb-ws-fail-closed-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-revoke");
    const wsClient = await connectParentPeer("parent-revoke", tmpDir);

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openBridges.push(bridge);

    // Legacy Unix socket path and legacy env var name are rejected outright (zero UDS fallback).
    assert.equal(
      createParentConfirmBridgeUi({
        env: {
          PI_SUBAGENT_CHILD: "1",
          [CONFIRM_BRIDGE_URL_ENV]: "/tmp/legacy.sock",
          [CONFIRM_BRIDGE_TOKEN_ENV]: "a".repeat(64),
        },
      }),
      null,
    );
    assert.equal(
      createParentConfirmBridgeUi({
        env: {
          PI_SUBAGENT_CHILD: "1",
          __PI_CONFIRM_BRIDGE_SOCK: `${wsBaseUrl}/ws/client`,
          [CONFIRM_BRIDGE_TOKEN_ENV]: "a".repeat(64),
        },
      }),
      null,
    );

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const badUi = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_URL_ENV]: `${wsBaseUrl}/ws/client`,
        [CONFIRM_BRIDGE_TOKEN_ENV]: "f".repeat(64),
      },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await badUi.select("Allow?", ["Allow once", "No"]), undefined);

    issued.revoke();
    await bridge.whenReady();

    const revokedUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await revokedUi.select("After revoke?", ["Allow once", "No"]), undefined);
  });

  it("defers with AFK note when parent session is AFK", async () => {
    const tmpDir = makeTempDir("scb-ws-afk-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-afk");
    const wsClient = await connectParentPeer("parent-afk", tmpDir);
    let prompted = false;

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => {
        prompted = true;
        return "Allow once";
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
    try {
      let afkNote = "";
      const ui = createParentConfirmBridgeUi({
        env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
        selectTimeoutMs: 5_000,
        onAfkNote: (note) => {
          afkNote = note;
        },
      })!;
      assert.equal(await ui.select("Delete?", ["Allow once", "No"]), undefined);
      assert.equal(prompted, false);
      assert.match(afkNote, /AFK/i);
    } finally {
      deactivateAfk(pi, ctx, "user_input", { clearGlobal: true });
    }
  });

  it("serializes concurrent subagent select dialogs in FIFO order", async () => {
    const tmpDir = makeTempDir("scb-ws-fifo-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-fifo");
    const wsClient = await connectParentPeer("parent-fifo", tmpDir);

    let activeDialogs = 0;
    let maxOverlap = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let resolveFirstChoice!: (val: string) => void;
    const firstChoice = new Promise<string>((r) => {
      resolveFirstChoice = r;
    });

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, title) => {
        activeDialogs++;
        maxOverlap = Math.max(maxOverlap, activeDialogs);
        order.push(title);
        try {
          if (title.includes("agent-a")) {
            releaseFirst();
            return await firstChoice;
          }
          return "No";
        } finally {
          activeDialogs--;
        }
      }),
    });
    openBridges.push(bridge);

    const tokenA = bridge.issueToken({ agentName: "agent-a", mode: "sync", cwd: tmpDir });
    const tokenB = bridge.issueToken({ agentName: "agent-b", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const uiA = createParentConfirmBridgeUi({ env: { PI_SUBAGENT_CHILD: "1", ...tokenA.env }, selectTimeoutMs: 5_000 })!;
    const uiB = createParentConfirmBridgeUi({ env: { PI_SUBAGENT_CHILD: "1", ...tokenB.env }, selectTimeoutMs: 5_000 })!;

    const pA = uiA.select("Prompt A", ["Allow once", "No"]);
    await firstEntered;
    const pB = uiB.select("Prompt B", ["Allow once", "No"]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(order.length, 1);

    resolveFirstChoice("Allow once");
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA, "Allow once");
    assert.equal(resB, "No");
    assert.equal(maxOverlap, 1);
    assert.match(order[0], /agent-a/);
    assert.match(order[1], /agent-b/);
  });

  it("strips control characters and rejects oversized titles/options fail-closed", async () => {
    const tmpDir = makeTempDir("scb-ws-sanitize-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-sanitize");
    const wsClient = await connectParentPeer("parent-sanitize", tmpDir);
    let capturedTitle = "";
    let calls = 0;

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, title, options) => {
        calls++;
        capturedTitle = title;
        return options[0];
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const ui = createParentConfirmBridgeUi({ env: { PI_SUBAGENT_CHILD: "1", ...issued.env }, selectTimeoutMs: 5_000 })!;
    assert.equal(await ui.select("line1\x1b[31m\x07\nrm -rf /tmp/demo", ["Yes", "No"]), "Yes");
    const body = capturedTitle.split("\n").slice(1).join("\n");
    assert.equal(body.includes("\x1b"), false);
    assert.equal(body.includes("\x07"), false);
    assert.ok(body.includes("rm -rf /tmp/demo"));

    const callsBefore = calls;
    assert.equal(await ui.select("x".repeat(5000), ["Yes", "No"]), undefined);
    assert.equal(await ui.select("Allow?", Array.from({ length: 20 }, (_, i) => `opt-${i}`)), undefined);
    assert.equal(calls, callsBefore);
  });

  it("strips bridge credentials from process.env while retaining closure access", async () => {
    const tmpDir = makeTempDir("scb-ws-strip-env-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-strip-env");
    const wsClient = await connectParentPeer("parent-strip-env", tmpDir);

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    await withIsolatedEnv({ PI_SUBAGENT_CHILD: "1", ...issued.env }, async () => {
      const ui = createParentConfirmBridgeUi({ selectTimeoutMs: 5_000 });
      assert.ok(ui);
      assert.equal(process.env[CONFIRM_BRIDGE_URL_ENV], undefined);
      assert.equal(process.env[CONFIRM_BRIDGE_TOKEN_ENV], undefined);
      assert.equal(await ui.select("First?", ["Allow once", "No"]), "Allow once");
      assert.equal(await ui.select("Second?", ["Allow once", "No"]), "Allow once");
    });
  });
});

describe("buildSubagentChildSpec confirmation bridge env scrubbing (#1879)", () => {
  it("scrubs inherited credentials from nested children and attaches explicit confirmBridgeEnv", async () => {
    const tmpDir = makeTempDir("scb-scrub-");
    await withIsolatedEnv(
      {
        [CONFIRM_BRIDGE_URL_ENV]: "ws://127.0.0.1:19192/ws/client",
        [CONFIRM_BRIDGE_TOKEN_ENV]: "leaked-secret-token",
      },
      () => {
        const scrubbed = buildSubagentChildSpec({
          mode: "sync",
          agentName: "worker",
          agent: { tools: ["bash"], systemPrompt: "" },
          task: "hello",
          cwd: tmpDir,
          persistSession: false,
        });
        assert.equal(CONFIRM_BRIDGE_URL_ENV in scrubbed.env, false);
        assert.equal(CONFIRM_BRIDGE_TOKEN_ENV in scrubbed.env, false);

        const attached = buildSubagentChildSpec({
          mode: "sync",
          agentName: "worker",
          agent: { tools: ["bash"], systemPrompt: "" },
          task: "hello",
          cwd: tmpDir,
          persistSession: false,
          confirmBridgeEnv: {
            [CONFIRM_BRIDGE_URL_ENV]: "ws://127.0.0.1:19192/ws/client",
            [CONFIRM_BRIDGE_TOKEN_ENV]: "fresh-token-value",
          },
        });
        assert.equal(attached.env[CONFIRM_BRIDGE_URL_ENV], "ws://127.0.0.1:19192/ws/client");
        assert.equal(attached.env[CONFIRM_BRIDGE_TOKEN_ENV], "fresh-token-value");
      },
    );
  });
});

describe("async subagent confirmation bridge gating (#1879)", () => {
  it("attaches bridge credentials for interactive async spawns and revokes on child exit", async () => {
    const tmpDir = makeTempDir("scb-ws-async-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-async");
    const wsClient = await connectParentPeer("parent-async", tmpDir);

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openBridges.push(bridge);

    const spawned: Array<{ env: Record<string, string | undefined>; proc: EventEmitter }> = [];
    const fakeSpawn = ((_cmd: string, _args: string[], opts: any) => {
      const proc = new EventEmitter() as any;
      proc.stderr = null;
      proc.pid = 99999;
      spawned.push({ env: opts.env, proc });
      return proc;
    }) as any;

    const { spawnAsyncAgent } = registerAsyncAgents(pi, () => {}, {
      spawnProcess: fakeSpawn,
      confirmBridge: bridge,
    });
    for (const h of hooks.get("session_start") ?? []) h({ reason: "new" }, ctx);

    const agent = { name: "backend-developer", description: "dev", systemPrompt: "", source: "package" as const, filePath: "" };
    spawnAsyncAgent("backend-developer", "run task", tmpDir, [agent]);
    await bridge.whenReady();

    assert.equal(spawned.length, 1);
    const ui = createParentConfirmBridgeUi({ env: spawned[0].env, selectTimeoutMs: 5_000 })!;
    assert.equal(await ui.select("Run?", ["Allow once", "No"]), "Allow once");

    spawned[0].proc.emit("exit", 0, null);
    await bridge.whenReady();
    assert.equal(await ui.select("After exit?", ["Allow once", "No"]), undefined);

    for (const h of hooks.get("session_shutdown") ?? []) h({ reason: "quit" }, ctx);
  });

  it("degrades async spawn cleanly when pi-ws-server confirmation bridge is unavailable", () => {
    const tmpDir = makeTempDir("scb-ws-degrade-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-degrade");

    const brokenBridge: SubagentConfirmBridgeServer = {
      issueToken() {
        throw new Error("pi-ws-server confirmation bridge unavailable");
      },
      whenReady: async () => {},
      close() {},
    };

    const capturedEnvs: Array<Record<string, string | undefined>> = [];
    const fakeSpawn = ((_cmd: string, _args: string[], opts: any) => {
      const proc = new EventEmitter() as any;
      proc.stderr = null;
      capturedEnvs.push(opts.env);
      return proc;
    }) as any;

    const { spawnAsyncAgent } = registerAsyncAgents(pi, () => {}, {
      spawnProcess: fakeSpawn,
      confirmBridge: brokenBridge,
    });
    for (const h of hooks.get("session_start") ?? []) h({ reason: "new" }, ctx);

    const agent = { name: "backend-developer", description: "dev", systemPrompt: "", source: "package" as const, filePath: "" };
    const result = spawnAsyncAgent("backend-developer", "run task", tmpDir, [agent]);
    assert.equal(result.error, undefined);
    assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_URL_ENV], undefined);
    assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_TOKEN_ENV], undefined);

    for (const h of hooks.get("session_shutdown") ?? []) h({ reason: "quit" }, ctx);
  });

  it("never attaches bridge credentials for fireAndForget, cron, dream, or pr-retro workers", () => {
    const tmpDir = makeTempDir("scb-ws-bg-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-bg");

    let issued = 0;
    const spyBridge: SubagentConfirmBridgeServer = {
      issueToken() {
        issued++;
        throw new Error("should not be called");
      },
      whenReady: async () => {},
      close() {},
    };

    const fakeSpawn = ((_cmd: string, _args: string[], _opts: any) => {
      const proc = new EventEmitter() as any;
      proc.stderr = null;
      return proc;
    }) as any;

    const { spawnAsyncAgent } = registerAsyncAgents(pi, () => {}, {
      spawnProcess: fakeSpawn,
      confirmBridge: spyBridge,
    });
    for (const h of hooks.get("session_start") ?? []) h({ reason: "new" }, ctx);

    const mkAgent = (name: string) => ({ name, description: name, systemPrompt: "", source: "package" as const, filePath: "" });
    spawnAsyncAgent("worker", "bg", tmpDir, [mkAgent("worker")], { fireAndForget: true });
    spawnAsyncAgent("worker", "cron", tmpDir, [mkAgent("worker")], { usageKind: "cron" });
    spawnAsyncAgent("worker", "dream", tmpDir, [mkAgent("worker")], { usageKind: "dream" });
    spawnAsyncAgent("pr-retro", "retro", tmpDir, [mkAgent("pr-retro")]);
    assert.equal(issued, 0);

    for (const h of hooks.get("session_shutdown") ?? []) h({ reason: "quit" }, ctx);
  });

  it("exposes tokenReady promise on issueToken that resolves once hub registration completes", async () => {
    const tmpDir = makeTempDir("scb-ws-ready-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-token-ready");
    const wsClient = await connectParentPeer("parent-token-ready", tmpDir);

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      bridgedUi: createMockBridgedUi(async (_c, _t, opts) => opts[0]),
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "sync-child", mode: "sync", cwd: tmpDir });
    assert.ok(issued.tokenReady instanceof Promise);
    await issued.tokenReady;

    const childUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await childUi.select("Proceed?", ["Allow", "Deny"]), "Allow");
    issued.revoke();
  });

  it("retries once after 100ms when child confirm.request hits initial unauthorized registration race", async () => {
    const tmpDir = makeTempDir("scb-ws-auth-retry-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-auth-retry");
    const wsClient = await connectParentPeer("parent-auth-retry", tmpDir);

    // Delay the parent's confirm.issue_token RPC by 50ms to simulate a fast async child
    // calling confirm.request before the hub finishes registering the token.
    const rawRpc = wsClient.rpc.bind(wsClient);
    const delayedClient: WsHubClient = {
      ...wsClient,
      rpc: (<T = unknown>(domain: any, method: string, params?: Record<string, unknown>, rpcOpts?: any): Promise<T> => {
        if (domain === "confirm" && method === "issue_token") {
          return new Promise<T>((resolve, reject) => {
            setTimeout(() => {
              rawRpc<T>(domain, method, params, rpcOpts).then(resolve, reject);
            }, 50);
          });
        }
        return rawRpc<T>(domain, method, params, rpcOpts);
      }) as WsHubClient["rpc"],
    };

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      bridgedUi: createMockBridgedUi(async (_c, _t, opts) => opts[0]),
      parentEnv: {},
      wsClient: delayedClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "fast-async", mode: "async", cwd: tmpDir });
    // Immediately invoke child select BEFORE waiting for issued.tokenReady.
    const childUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 3_000,
    })!;
    assert.equal(await childUi.select("Fast child?", ["Allow", "Deny"]), "Allow");
    issued.revoke();
  });

  it("skips displaying queued confirm.prompt requests whose expiresAt passed while waiting", async () => {
    const tmpDir = makeTempDir("scb-ws-expiry-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-expiry");
    const wsClient = await connectParentPeer("parent-expiry", tmpDir);

    const shownTitles: string[] = [];
    let notifyFirstShown!: () => void;
    const firstShown = new Promise<void>((r) => { notifyFirstShown = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      bridgedUi: createMockBridgedUi(async (_c, title, opts) => {
        shownTitles.push(title);
        if (title.includes("first-blocking")) {
          notifyFirstShown();
          await firstGate;
        }
        return opts[0];
      }),
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
    });
    openBridges.push(bridge);

    const tok1 = bridge.issueToken({ agentName: "child-1", mode: "async", cwd: tmpDir });
    const tok2 = bridge.issueToken({ agentName: "child-2", mode: "async", cwd: tmpDir });
    await Promise.all([tok1.tokenReady, tok2.tokenReady]);

    const ui1 = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...tok1.env },
      selectTimeoutMs: 5_000,
    })!;
    const ui2 = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...tok2.env },
      selectTimeoutMs: 120,
    })!;

    const p1 = ui1.select("first-blocking", ["Allow", "Deny"]);
    await firstShown;
    const p2 = ui2.select("expired-second", ["Allow", "Deny"]);
    await new Promise((r) => setTimeout(r, 220));
    releaseFirst();

    assert.equal(await p1, "Allow");
    assert.equal(await p2, undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(shownTitles.some((t) => t.includes("first-blocking")), true);
    assert.equal(shownTitles.some((t) => t.includes("expired-second")), false);
    tok1.revoke();
    tok2.revoke();
  });

  it("persists dangerous_command_allowlist on interactive parent TUI for project and global clicks (#1991)", async () => {
    const tmpDir = makeTempDir("scb-persist-danger-");
    const globalDir = makeTempDir("scb-persist-global-");
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });

    const prevGlobal = getGlobalSettingsPath();
    const isolatedGlobalFile = path.join(globalDir, "pi-config-settings.json");
    setGlobalSettingsPath(isolatedGlobalFile);
    clearSettingsCache();
    clearTrackedSettingsCache();

    try {
      const { pi } = createMockPi();
      const { ctx } = createInteractiveCtx(tmpDir, "parent-persist-danger");
      const wsClient = await connectParentPeer("parent-persist-danger", tmpDir);

      let nextChoice = "Always allow (this project): sudo reboot";
      const bridge = createSubagentConfirmBridgeServer(pi, {
        getLiveCtx: () => ctx,
        parentEnv: {},
        wsClient,
        wsClientUrl: `${wsBaseUrl}/ws/client`,
        bridgedUi: createMockBridgedUi(async () => nextChoice),
      });
      openBridges.push(bridge);

      const issued = bridge.issueToken({ agentName: "git-expert", mode: "sync", cwd: tmpDir });
      await bridge.whenReady();

      const childUi = createParentConfirmBridgeUi({
        env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
        selectTimeoutMs: 5_000,
      })!;

      // 1. Project-scope persistence
      let persistedProject: SelectPersistResult | null = null;
      const choiceProject = await childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        [
          "Yes — run once",
          "Always allow (this project): sudo reboot",
          "Always allow (everywhere): sudo reboot",
          "No",
        ],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo reboot": { scope: "project", entry: "sudo reboot" },
              "Always allow (everywhere): sudo reboot": { scope: "global", entry: "sudo reboot" },
            },
          },
          onPersisted: (res) => {
            persistedProject = res;
          },
        },
      );
      assert.equal(choiceProject, "Always allow (this project): sudo reboot");
      assert.deepEqual(persistedProject, { attempted: true, ok: true, scope: "project" });
      const projectSettings = JSON.parse(
        fs.readFileSync(path.join(tmpDir, ".pi", "pi-config-settings.json"), "utf8"),
      );
      assert.ok(projectSettings.dangerous_command_allowlist.includes("sudo reboot"));

      // 2. Global-scope persistence
      nextChoice = "Always allow (everywhere): sudo shutdown -h now";
      let persistedGlobal: SelectPersistResult | null = null;
      const choiceGlobal = await childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo shutdown -h now\n```",
        [
          "Yes — run once",
          "Always allow (this project): sudo shutdown -h now",
          "Always allow (everywhere): sudo shutdown -h now",
          "No",
        ],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo shutdown -h now": {
                scope: "project",
                entry: "sudo shutdown -h now",
              },
              "Always allow (everywhere): sudo shutdown -h now": {
                scope: "global",
                entry: "sudo shutdown -h now",
              },
            },
          },
          onPersisted: (res) => {
            persistedGlobal = res;
          },
        },
      );
      assert.equal(choiceGlobal, "Always allow (everywhere): sudo shutdown -h now");
      assert.deepEqual(persistedGlobal, { attempted: true, ok: true, scope: "global" });
      const globalSettings = JSON.parse(fs.readFileSync(isolatedGlobalFile, "utf8"));
      assert.ok(globalSettings.dangerous_command_allowlist.includes("sudo shutdown -h now"));
      issued.revoke();
    } finally {
      setGlobalSettingsPath(prevGlobal);
      clearSettingsCache();
      clearTrackedSettingsCache();
    }
  });

  it("persists outside_cwd_allowlist and outside_symlinks_cwd_allowlist via parent TUI authority (#1991)", async () => {
    const tmpDir = makeTempDir("scb-persist-cwd-");
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });

    clearSettingsCache();
    clearTrackedSettingsCache();

    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-persist-cwd");
    const wsClient = await connectParentPeer("parent-persist-cwd", tmpDir);

    let nextChoice = "Always Allow Path (add to outside_cwd_allowlist)";
    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => nextChoice),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const childUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;

    let persistedPath: SelectPersistResult | null = null;
    const outsidePath = "/tmp/outside-bridge-target/file.txt";
    const choice1 = await childUi.select(
      `🔒 Outside working directory access\nTool: read\nTarget: ${outsidePath}\nWorking dir: ${tmpDir}`,
      ["Deny", "Allow Once", "Always Allow Path (add to outside_cwd_allowlist)"],
      {
        persistAllowlist: {
          key: "outside_cwd_allowlist",
          options: {
            "Always Allow Path (add to outside_cwd_allowlist)": {
              scope: "project",
              entry: outsidePath,
            },
          },
        },
        onPersisted: (res) => {
          persistedPath = res;
        },
      },
    );
    assert.equal(choice1, "Always Allow Path (add to outside_cwd_allowlist)");
    assert.deepEqual(persistedPath, { attempted: true, ok: true, scope: "project" });

    nextChoice = "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)";
    let persistedLink: SelectPersistResult | null = null;
    const pinnedLink = "docs/ext-link -> /tmp/outside-link-target";
    const choice2 = await childUi.select(
      `🔒 Symlink inside cwd points outside working directory\nTool: read\nSymlink: ${pinnedLink}\nTarget: /tmp/outside-link-target/a.md\nWorking dir: ${tmpDir}`,
      ["Deny", "Allow Once", "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)"],
      {
        persistAllowlist: {
          key: "outside_symlinks_cwd_allowlist",
          options: {
            "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)": {
              scope: "project",
              entry: pinnedLink,
            },
          },
        },
        onPersisted: (res) => {
          persistedLink = res;
        },
      },
    );
    assert.equal(choice2, "Always Allow Symlink (add to outside_symlinks_cwd_allowlist)");
    assert.deepEqual(persistedLink, { attempted: true, ok: true, scope: "project" });

    const saved = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".pi", "pi-config-settings.json"), "utf8"),
    );
    assert.ok(saved.outside_cwd_allowlist.includes(outsidePath));
    assert.ok(saved.outside_symlinks_cwd_allowlist.includes(pinnedLink));
    issued.revoke();
  });

  it("never triggers parent persistence when user selects an unmapped option like Allow once or Deny (#1991)", async () => {
    const tmpDir = makeTempDir("scb-persist-unmapped-");
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });

    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "parent-persist-unmapped");
    const wsClient = await connectParentPeer("parent-persist-unmapped", tmpDir);

    let nextChoice = "Allow once";
    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async () => nextChoice),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "git-expert", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const childUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;

    let persistedCalls = 0;
    for (const selected of ["Allow once", "Deny"]) {
      nextChoice = selected;
      const choice = await childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Allow once", "Always allow (this project): sudo reboot", "Deny"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo reboot": { scope: "project", entry: "sudo reboot" },
            },
          },
          onPersisted: () => {
            persistedCalls++;
          },
        },
      );
      assert.equal(choice, selected);
    }

    assert.equal(persistedCalls, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, ".pi", "pi-config-settings.json")), false);
    issued.revoke();
  });

  async function setupPersistBridgeFixture(
    prefix: string,
    sessionId: string,
    pickChoice: (title: string, options: string[]) => string | undefined,
  ) {
    const tmpDir = makeTempDir(prefix);
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    clearSettingsCache();
    clearTrackedSettingsCache();

    const { pi } = createMockPi();
    const { ctx, notifications } = createInteractiveCtx(tmpDir, sessionId);
    const wsClient = await connectParentPeer(sessionId, tmpDir);

    let dialogCount = 0;
    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, title, opts) => {
        dialogCount++;
        return pickChoice(title, opts);
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const childUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;

    return {
      tmpDir,
      gitEnv,
      notifications,
      issued,
      childUi,
      getDialogCount: () => dialogCount,
    };
  }

  it("rejects disallowed setting key in persistAllowlist fail-closed (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-key-", "parent-rej-key", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Always allow (this project): sudo reboot", "No"],
        {
          persistAllowlist: {
            key: "tool_permissions" as any,
            options: {
              "Always allow (this project): sudo reboot": { scope: "project", entry: "sudo reboot" },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects spoofed persistAllowlist entry absent from prompt title fail-closed (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-spoof-", "parent-rej-spoof", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\ngit reset --hard HEAD~1\n```",
        ["Always allow (this project): git reset --hard HEAD~1", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): git reset --hard HEAD~1": {
                scope: "project",
                entry: "rm -rf /",
              },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects persistAllowlist option label missing from displayed options fail-closed (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-opt-", "parent-rej-opt", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Yes — run once", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo reboot": { scope: "project", entry: "sudo reboot" },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects persistAllowlist attached to non-permanent options like run-once or Deny (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-nonperm-", "parent-rej-nonperm", (_t, opts) => opts[0]);
    try {
      const runOnceChoice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Yes — run once", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Yes — run once": { scope: "project", entry: "sudo reboot" },
            },
          },
        },
      );
      assert.equal(runOnceChoice, undefined);

      const denyChoice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Yes — run once", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              No: { scope: "global", entry: "sudo reboot" },
            },
          },
        },
      );
      assert.equal(denyChoice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects persistAllowlist when option label scope disagrees with target scope (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-scope-", "parent-rej-scope", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Always allow (this project): sudo reboot", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo reboot": { scope: "global", entry: "sudo reboot" },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects command-prefix substitution narrower than the displayed command (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-prefix-", "parent-rej-prefix", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statement:\n```sh\nsudo reboot\n```",
        ["Always allow (this project): sudo reboot", "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              "Always allow (this project): sudo reboot": { scope: "project", entry: "sudo" },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects parent-directory substitution on Always Allow Path option (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-rej-parentdir-", "parent-rej-parentdir", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        `🔒 Outside working directory access\nTool: read\nTarget: /tmp/outside-dir/file.txt\nWorking dir: ${fixture.tmpDir}`,
        ["Deny", "Allow Once", "Always Allow Path (add to outside_cwd_allowlist)"],
        {
          persistAllowlist: {
            key: "outside_cwd_allowlist",
            options: {
              "Always Allow Path (add to outside_cwd_allowlist)": {
                scope: "project",
                entry: "/tmp/outside-dir",
              },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
      assert.equal(fs.existsSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json")), false);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("persists batch dangerous_command_allowlist entries for Always allow all of the above (#1991)", async () => {
    const batchOpt = "Always allow all of the above (this project)";
    const fixture = await setupPersistBridgeFixture("scb-batch-ok-", "parent-batch-ok", () => batchOpt);
    try {
      let persisted: SelectPersistResult | null = null;
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statements:\n```sh\nsudo reboot\nsudo halt\n```",
        ["Yes — run once", batchOpt, "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              [batchOpt]: { scope: "project", entries: ["sudo reboot", "sudo halt"] },
            },
          },
          onPersisted: (res) => {
            persisted = res;
          },
        },
      );
      assert.equal(choice, batchOpt);
      assert.deepEqual(persisted, {
        attempted: true,
        ok: true,
        scope: "project",
        savedCount: 2,
        failedCount: 0,
      });
      const saved = JSON.parse(
        fs.readFileSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json"), "utf8"),
      );
      assert.ok(saved.dangerous_command_allowlist.includes("sudo reboot"));
      assert.ok(saved.dangerous_command_allowlist.includes("sudo halt"));
    } finally {
      fixture.issued.revoke();
    }
  });

  it("reports failedCount and first failure reason when batch dangerous_command_allowlist persistence fails (#1991)", async () => {
    const batchOpt = "Always allow all of the above (this project)";
    const fixture = await setupPersistBridgeFixture("scb-batch-fail-", "parent-batch-fail", () => batchOpt);
    try {
      // Git-track .pi/pi-config-settings.json so project-scope persistence fails with project_untrusted.
      const gitEnv = isolatedGitEnv();
      fs.mkdirSync(path.join(fixture.tmpDir, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(fixture.tmpDir, ".pi", "pi-config-settings.json"), "{}");
      execFileSync("git", ["add", ".pi/pi-config-settings.json"], {
        cwd: fixture.tmpDir,
        env: gitEnv,
        stdio: "ignore",
      });
      execFileSync("git", ["commit", "-m", "track settings"], {
        cwd: fixture.tmpDir,
        env: gitEnv,
        stdio: "ignore",
      });
      clearTrackedSettingsCache();

      let persisted: SelectPersistResult | null = null;
      const choice = await fixture.childUi.select(
        "⚠️ Dangerous statements:\n```sh\nsudo reboot\nsudo halt\n```",
        ["Yes — run once", batchOpt, "No"],
        {
          persistAllowlist: {
            key: "dangerous_command_allowlist",
            options: {
              [batchOpt]: { scope: "project", entries: ["sudo reboot", "sudo halt"] },
            },
          },
          onPersisted: (res) => {
            persisted = res;
          },
        },
      );
      assert.equal(choice, batchOpt);
      assert.deepEqual(persisted, {
        attempted: true,
        ok: false,
        reason: "project_untrusted",
        savedCount: 0,
        failedCount: 2,
      });
    } finally {
      fixture.issued.revoke();
    }
  });

  it("rejects batch entries array on outside_cwd_allowlist fail-closed (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture("scb-batch-cwd-", "parent-batch-cwd", (_t, opts) => opts[0]);
    try {
      const choice = await fixture.childUi.select(
        `🔒 Outside working directory access\nTool: read\nTarget: /tmp/outside-dir/file.txt\nWorking dir: ${fixture.tmpDir}`,
        ["Deny", "Allow Once", "Always Allow Path (add to outside_cwd_allowlist)"],
        {
          persistAllowlist: {
            key: "outside_cwd_allowlist",
            options: {
              "Always Allow Path (add to outside_cwd_allowlist)": {
                scope: "project",
                entries: ["/tmp/outside-dir/file.txt"],
              },
            },
          },
        },
      );
      assert.equal(choice, undefined);
      assert.equal(fixture.getDialogCount(), 0);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("still renders run-once confirmation when dangerous command contains control characters (#1991)", async () => {
    const fixture = await setupPersistBridgeFixture(
      "scb-ctrl-runonce-",
      "parent-ctrl-runonce",
      () => "Yes — run once",
    );
    try {
      const decision = await evaluateBashPolicy({
        command: "sudo\treboot",
        cwd: fixture.tmpDir,
        isSubagentChild: true,
        agentName: "worker",
        ui: fixture.childUi,
      });
      assert.equal(decision.action, "allow");
      assert.equal(fixture.getDialogCount(), 1);
    } finally {
      fixture.issued.revoke();
    }
  });

  it("end-to-end evaluateBashPolicy in real PI_SUBAGENT_CHILD=1 subprocess persists via parent without child warning (#1991)", async () => {
    const tmpDir = makeTempDir("scb-e2e-bash-");
    const childHome = makeTempDir("scb-e2e-home-");
    const gitEnv = isolatedGitEnv();
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, env: gitEnv, stdio: "ignore" });
    clearSettingsCache();
    clearTrackedSettingsCache();

    const { pi } = createMockPi();
    const { ctx, notifications } = createInteractiveCtx(tmpDir, "parent-e2e-bash");
    const wsClient = await connectParentPeer("parent-e2e-bash", tmpDir);

    const bridge = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      parentEnv: {},
      wsClient,
      wsClientUrl: `${wsBaseUrl}/ws/client`,
      bridgedUi: createMockBridgedUi(async (_c, _t, opts) => {
        return opts.find((o) => o.startsWith("Always allow (this project): "));
      }),
    });
    openBridges.push(bridge);

    const issued = bridge.issueToken({ agentName: "git-expert", mode: "sync", cwd: tmpDir });
    await bridge.whenReady();

    const bashPolicyUrl = pathToFileURL(path.resolve("extensions/orchestrator/bash-policy.ts")).href;
    const bridgeUrl = pathToFileURL(path.resolve("extensions/orchestrator/subagent-confirm-bridge.ts")).href;
    const childScript = `
      import { addDangerousAllowlistEntry, evaluateBashPolicy } from ${JSON.stringify(bashPolicyUrl)};
      import { createParentConfirmBridgeUi } from ${JSON.stringify(bridgeUrl)};
      const keepAlive = setInterval(() => {}, 1000);
      try {
        const ui = createParentConfirmBridgeUi({ selectTimeoutMs: 5000 });
        if (!ui) throw new Error("bridge ui missing");
        const decision = await evaluateBashPolicy({
          command: "sudo reboot",
          cwd: ${JSON.stringify(tmpDir)},
          isSubagentChild: true,
          agentName: "git-expert",
          ui,
        });
        const direct = addDangerousAllowlistEntry(${JSON.stringify(tmpDir)}, "sudo halt", "project");
        process.stdout.write(JSON.stringify({ decision, direct }) + "\\n");
      } finally {
        clearInterval(keepAlive);
      }
    `;

    const tsxImport = import.meta.resolve("tsx");
    const childResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const proc = spawn(process.execPath, ["--import", tsxImport, "--input-type=module", "-e", childScript], {
          cwd: process.cwd(),
          env: isolatedChildEnv(childHome, {
            PI_SUBAGENT_CHILD: "1",
            ...issued.env,
          }),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (d) => { stdout += d.toString(); });
        proc.stderr.on("data", (d) => { stderr += d.toString(); });
        proc.on("error", reject);
        proc.on("close", (code) => resolve({ code, stdout, stderr }));
      },
    );

    assert.equal(childResult.code, 0, `child failed: ${childResult.stderr}`);
    const parsed = JSON.parse(childResult.stdout.trim());
    assert.equal(parsed.decision.action, "allow");
    assert.equal(parsed.direct.ok, false);
    assert.equal(parsed.direct.reason, "forbidden");

    const saved = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".pi", "pi-config-settings.json"), "utf8"),
    );
    assert.ok(saved.dangerous_command_allowlist.includes("sudo reboot"));
    assert.equal(saved.dangerous_command_allowlist.includes("sudo halt"), false);
    assert.equal(
      notifications.some((n) => n.level === "warning"),
      false,
      `Expected zero warning notifications, got: ${JSON.stringify(notifications)}`,
    );
    issued.revoke();
  });
});
