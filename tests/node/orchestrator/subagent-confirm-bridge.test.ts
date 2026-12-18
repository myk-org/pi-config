/**
 * Tests for the subagent parent confirmation bridge (#1879).
 * Exercises real local Unix domain sockets, token verification, FIFO queueing,
 * disconnect recovery, AFK deferral, child env scrubbing, async spawn gating,
 * and enforcement integration.
 */

import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { makeFileTempDir, makeTempDir } from "../helpers/temp-dirs.js";
import {
  CONFIRM_BRIDGE_SOCK_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
  createParentConfirmBridgeUi,
  createSubagentConfirmBridgeServer,
  type SubagentConfirmBridgeServer,
} from "../../../extensions/orchestrator/subagent-confirm-bridge.js";
import { buildSubagentChildSpec } from "../../../extensions/orchestrator/subagent-child-spec.js";
import { activateAfk, deactivateAfk } from "../../../extensions/orchestrator/afk-state.js";
import { registerAskUser } from "../../../extensions/orchestrator/ask-user.js";
import {
  clearDangerousSessionApprovals,
  handleDecisionFlaggedDangerousBash,
} from "../../../extensions/orchestrator/bash-policy.js";
import { registerEnforcement } from "../../../extensions/orchestrator/enforcement.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import {
  clearSettingsCache,
  getGlobalSettingsPath,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.js";
import { createBridgedUi, type BridgedUi } from "../../../extensions/shared/ui-bridge.js";

const openServers: SubagentConfirmBridgeServer[] = [];
const ambientEnv = new Map<string, string | undefined>();
const ISOLATED_AMBIENT_KEYS = [
  "PI_SUBAGENT_CHILD",
  "PI_COMS_SUPERVISED_PEER",
  "PI_AFK_FILE",
  CONFIRM_BRIDGE_SOCK_ENV,
  CONFIRM_BRIDGE_TOKEN_ENV,
] as const;

before(() => {
  const afkDir = makeFileTempDir("scb-ambient-afk-");
  for (const key of ISOLATED_AMBIENT_KEYS) {
    ambientEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  // Isolate from host ~/.pi/afk.json so tests pass even when the developer's session is AFK.
  process.env.PI_AFK_FILE = path.join(afkDir, "afk.json");
});

after(() => {
  for (const [key, val] of ambientEnv.entries()) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
});

afterEach(() => {
  while (openServers.length > 0) {
    openServers.pop()!.close();
  }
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
      events: {
        emit() {},
        on: () => () => {},
      },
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

describe("subagent confirmation bridge over Unix domain sockets (#1879)", () => {
  it("forwards approved select choice from interactive parent to subagent child", async () => {
    const tmpDir = makeTempDir("scb-approve-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    const seen: Array<{ title: string; options: string[]; blockedKind?: string }> = [];

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async (_c, title, options, opts) => {
        seen.push({ title, options, blockedKind: opts?.blockedKind });
        return "Allow once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "backend-developer", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    });
    assert.ok(ui);

    const chosen = await ui.select("Run sudo apt update?", ["Allow once", "No"]);
    assert.equal(chosen, "Allow once");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].title, `[Subagent: backend-developer · sync · ${tmpDir}]\nRun sudo apt update?`);
    assert.deepEqual(seen[0].options, ["Allow once", "No"]);
    assert.equal(seen[0].blockedKind, "permission");
  });

  it("includes child mode alongside cwd in parent prompt header", async () => {
    const parentDir = makeTempDir("scb-header-parent-");
    const childDir = makeTempDir("scb-header-child-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(parentDir);
    let capturedTitle = "";

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: parentDir,
      bridgedUi: createMockBridgedUi(async (_c, title) => {
        capturedTitle = title;
        return "Allow once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "async", cwd: childDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.equal(await ui.select("Run check?", ["Allow once", "No"]), "Allow once");
    assert.equal(capturedTitle, `[Subagent: worker · async · ${childDir}]\nRun check?`);
  });

  it("returns undefined fail-closed when interactive parent cancels select", async () => {
    const tmpDir = makeTempDir("scb-cancel-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    });
    assert.ok(ui);

    const chosen = await ui.select("Allow command?", ["Allow once", "No"]);
    assert.equal(chosen, undefined);
  });

  it("fails closed with afkNote when parent AFK mode is active", async () => {
    const tmpDir = makeTempDir("scb-afk-");
    const afkFile = path.join(tmpDir, "afk.json");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "afk-parent-sess");
    let selectCalled = false;

    await withIsolatedEnv({ PI_AFK_FILE: afkFile }, async () => {
      activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
      try {
        const server = createSubagentConfirmBridgeServer(pi, {
          getLiveCtx: () => ctx,
          socketDir: tmpDir,
          bridgedUi: createMockBridgedUi(async () => {
            selectCalled = true;
            return "Allow once";
          }),
        });
        openServers.push(server);

        const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
        await server.whenReady();

        let capturedAfkNote = "";
        const ui = createParentConfirmBridgeUi({
          env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
          onAfkNote: (note) => {
            capturedAfkNote = note;
          },
          selectTimeoutMs: 5_000,
        });
        assert.ok(ui);

        const chosen = await ui.select("Allow dangerous bash?", ["Allow once", "No"]);
        assert.equal(chosen, undefined);
        assert.equal(selectCalled, false);
        assert.match(capturedAfkNote, /AFK mode is active/i);
      } finally {
        deactivateAfk(pi, ctx, "test", { clearGlobal: false });
      }
    });
  });

  it("rejects select with afk when parent enters AFK while dialog is open", async () => {
    const tmpDir = makeTempDir("scb-afk-mid-");
    const afkFile = path.join(tmpDir, "afk.json");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir, "afk-mid-parent-sess");

    await withIsolatedEnv({ PI_AFK_FILE: afkFile }, async () => {
      try {
        const server = createSubagentConfirmBridgeServer(pi, {
          getLiveCtx: () => ctx,
          socketDir: tmpDir,
          bridgedUi: createMockBridgedUi(async () => {
            activateAfk(pi, ctx, "manual", undefined, { scope: "local" });
            return "Allow once";
          }),
        });
        openServers.push(server);

        const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
        await server.whenReady();

        let capturedAfkNote = "";
        const ui = createParentConfirmBridgeUi({
          env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
          onAfkNote: (note) => {
            capturedAfkNote = note;
          },
          selectTimeoutMs: 5_000,
        })!;

        const chosen = await ui.select("Allow dangerous bash?", ["Allow once", "No"]);
        assert.equal(chosen, undefined);
        assert.match(capturedAfkNote, /AFK mode is active/i);
      } finally {
        deactivateAfk(pi, ctx, "test", { clearGlobal: false });
      }
    });
  });

  it("rejects select with no_ui when parent loses interactive UI while dialog is open", async () => {
    const tmpDir = makeTempDir("scb-noui-mid-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let liveCtx: any = ctx;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => liveCtx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        liveCtx = null;
        return "Allow once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.equal(await ui.select("Allow?", ["Allow once", "No"]), undefined);
  });

  it("integrates with real createBridgedUi to resolve select prompts", async () => {
    const tmpDir = makeTempDir("scb-real-ui-");
    const { pi } = createMockPi();
    const { ctx: baseCtx } = createInteractiveCtx(tmpDir);
    const ctx = {
      ...baseCtx,
      ui: {
        ...baseCtx.ui,
        custom: (render: any) =>
          new Promise((resolve) => {
            const comp = render(
              { requestRender: () => {}, terminal: { rows: 24, columns: 80 } },
              { fg: (_c: string, s: string) => s },
              {},
              (v: any) => resolve(v),
            );
            comp.handleInput("\r");
          }),
      },
    };

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createBridgedUi(pi),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.equal(await ui.select("Allow?", ["Allow once", "No"]), "Allow once");
  });

  it("returns null adapter when bridge environment variables are absent", () => {
    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1" },
    });
    assert.equal(ui, null);
  });

  it("returns null adapter when not running inside a subagent child", () => {
    const ui = createParentConfirmBridgeUi({
      env: {
        [CONFIRM_BRIDGE_SOCK_ENV]: "/tmp/unused.sock",
        [CONFIRM_BRIDGE_TOKEN_ENV]: "a".repeat(64),
      },
    });
    assert.equal(ui, null);
  });

  it("rejects unauthorized token fail-closed without prompting parent", async () => {
    const tmpDir = makeTempDir("scb-unauth-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let prompted = false;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        prompted = true;
        return "Allow once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: {
        PI_SUBAGENT_CHILD: "1",
        [CONFIRM_BRIDGE_SOCK_ENV]: issued.env[CONFIRM_BRIDGE_SOCK_ENV],
        [CONFIRM_BRIDGE_TOKEN_ENV]: "f".repeat(64),
      },
      selectTimeoutMs: 5_000,
    });
    assert.ok(ui);

    const chosen = await ui.select("Allow?", ["Allow once", "No"]);
    assert.equal(chosen, undefined);
    assert.equal(prompted, false);
  });

  it("rejects revoked token after child exit", async () => {
    const tmpDir = makeTempDir("scb-revoke-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let promptCount = 0;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        promptCount++;
        return "Allow once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "async", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    });
    assert.ok(ui);

    assert.equal(await ui.select("First?", ["Allow once", "No"]), "Allow once");
    issued.revoke();

    assert.equal(await ui.select("After exit?", ["Allow once", "No"]), undefined);
    assert.equal(promptCount, 1);
  });

  it("serializes concurrent subagent prompts FIFO without overlapping dialogs", async () => {
    const tmpDir = makeTempDir("scb-fifo-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    let activeDialogs = 0;
    let maxOverlap = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let resolveFirstChoice!: (val: string) => void;
    const firstChoicePromise = new Promise<string>((r) => {
      resolveFirstChoice = r;
    });

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async (_c, title) => {
        activeDialogs++;
        maxOverlap = Math.max(maxOverlap, activeDialogs);
        order.push(title);
        try {
          if (title.includes("agent-a")) {
            releaseFirst();
            return await firstChoicePromise;
          }
          return "No";
        } finally {
          activeDialogs--;
        }
      }),
    });
    openServers.push(server);

    const tokenA = server.issueToken({ agentName: "agent-a", mode: "sync", cwd: tmpDir });
    const tokenB = server.issueToken({ agentName: "agent-b", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const uiA = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...tokenA.env },
      selectTimeoutMs: 5_000,
    })!;
    const uiB = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...tokenB.env },
      selectTimeoutMs: 5_000,
    })!;

    const promiseA = uiA.select("Prompt A", ["Allow once", "No"]);
    await firstEntered;
    const promiseB = uiB.select("Prompt B", ["Allow once", "No"]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(order.length, 1);

    resolveFirstChoice("Allow once");
    const [resA, resB] = await Promise.all([promiseA, promiseB]);

    assert.equal(resA, "Allow once");
    assert.equal(resB, "No");
    assert.equal(maxOverlap, 1);
    assert.equal(order.length, 2);
    assert.match(order[0], /agent-a/);
    assert.match(order[1], /agent-b/);
  });

  it("recovers queue cleanly when an active child socket disconnects mid-prompt", async () => {
    const tmpDir = makeTempDir("scb-disconnect-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    let markFirstOpen!: () => void;
    const firstOpened = new Promise<void>((r) => {
      markFirstOpen = r;
    });
    let firstAborted = false;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async (_c, title, _opts, opts) => {
        if (title.includes("agent-drop")) {
          markFirstOpen();
          return await new Promise<string | undefined>((resolve) => {
            opts?.signal?.addEventListener(
              "abort",
              () => {
                firstAborted = true;
                resolve(undefined);
              },
              { once: true },
            );
          });
        }
        return "Allow once";
      }),
    });
    openServers.push(server);

    const dropToken = server.issueToken({ agentName: "agent-drop", mode: "sync", cwd: tmpDir });
    const nextToken = server.issueToken({ agentName: "agent-next", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    // Open a raw socket for agent-drop, send select, then abruptly destroy it mid-dialog.
    const rawSock = net.createConnection(dropToken.env[CONFIRM_BRIDGE_SOCK_ENV]);
    await new Promise<void>((resolve, reject) => {
      rawSock.once("connect", resolve);
      rawSock.once("error", reject);
    });
    rawSock.write(
      `${JSON.stringify({
        token: dropToken.env[CONFIRM_BRIDGE_TOKEN_ENV],
        type: "select",
        title: "Stuck prompt?",
        options: ["Allow once", "No"],
      })}\n`,
    );
    await firstOpened;
    rawSock.destroy();

    const uiNext = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...nextToken.env },
      selectTimeoutMs: 5_000,
    })!;
    const choice = await uiNext.select("Next prompt?", ["Allow once", "No"]);

    assert.equal(firstAborted, true);
    assert.equal(choice, "Allow once");
  });

  it("forwards notify messages prefixed with subagent name to parent UI", async () => {
    const tmpDir = makeTempDir("scb-notify-");
    const { pi } = createMockPi();
    const { ctx, notifications } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "git-expert", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      notifyTimeoutMs: 5_000,
    })!;
    await ui.notify("Allowed dangerous command once", "info");

    assert.deepEqual(notifications, [
      { message: "[git-expert] Allowed dangerous command once", level: "info" },
    ]);
  });

  it("creates 0o600 Unix socket file on lazy startup", async () => {
    const tmpDir = makeTempDir("scb-perms-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const sockPath = server.getSocketPath();
    assert.ok(sockPath);
    if (process.platform !== "win32") {
      const mode = fs.statSync(sockPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }
  });

  it("unlinks Unix socket file on session_shutdown", async () => {
    const tmpDir = makeTempDir("scb-unlink-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const sockPath = server.getSocketPath();
    assert.ok(sockPath);
    for (const handler of hooks.get("session_shutdown") ?? []) {
      handler({ reason: "quit" }, ctx);
    }
    if (process.platform !== "win32") {
      assert.equal(fs.existsSync(sockPath), false);
    }
  });

  it("binds default socket under parent session .pi/run directory", async () => {
    const parentDir = makeTempDir("scb-parent-run-");
    const childDir = makeTempDir("scb-child-other-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(parentDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    server.issueToken({ agentName: "worker", mode: "sync", cwd: childDir });
    await server.whenReady();

    const sockPath = server.getSocketPath();
    assert.ok(sockPath);
    if (process.platform !== "win32") {
      const expectedParentRunDir = path.join(parentDir, ".pi", "run");
      if (Buffer.byteLength(path.join(expectedParentRunDir, "scb-12345-12345678.sock"), "utf8") <= 95) {
        assert.equal(path.dirname(sockPath), expectedParentRunDir);
      } else {
        assert.match(path.basename(path.dirname(sockPath)), /^pi-scb-/);
      }
      assert.equal(sockPath.startsWith(childDir), false);
    }
  });

  it("falls back to exclusive 0o700 pi-scb temp dir when socketDir exceeds sun_path limit", async () => {
    if (process.platform === "win32") return;
    const base = makeTempDir("scb-deep-");
    const deepDir = path.join(base, "a".repeat(35), "b".repeat(35), "c".repeat(35));
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(base);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: deepDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: base });
    await server.whenReady();

    const sockPath = server.getSocketPath()!;
    const fallbackDir = path.dirname(sockPath);
    assert.equal(path.basename(sockPath), "b.sock");
    assert.equal(path.dirname(fallbackDir), os.tmpdir());
    assert.match(path.basename(fallbackDir), /^pi-scb-/);
    assert.notEqual(
      path.basename(fallbackDir),
      `pi-scb-${typeof process.getuid === "function" ? process.getuid() : process.pid}`,
    );
    assert.equal(fs.statSync(fallbackDir).mode & 0o777, 0o700);

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    assert.equal(await ui.select("Deep path?", ["Allow once", "No"]), "Allow once");
  });

  it("removes owned fallback temp dir on session_shutdown", async () => {
    if (process.platform === "win32") return;
    const base = makeTempDir("scb-deep-rm-");
    const deepDir = path.join(base, "a".repeat(35), "b".repeat(35), "c".repeat(35));
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(base);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: deepDir,
      bridgedUi: createMockBridgedUi(async () => undefined),
    });
    openServers.push(server);

    server.issueToken({ agentName: "worker", mode: "sync", cwd: base });
    await server.whenReady();

    const fallbackDir = path.dirname(server.getSocketPath()!);
    assert.equal(fs.existsSync(fallbackDir), true);

    for (const handler of hooks.get("session_shutdown") ?? []) {
      handler({ reason: "quit" }, ctx);
    }
    assert.equal(fs.existsSync(fallbackDir), false);
  });

  it("rejects concurrent select for the same token with busy", async () => {
    const tmpDir = makeTempDir("scb-busy-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    let markFirstOpen!: () => void;
    const firstOpen = new Promise<void>((r) => {
      markFirstOpen = r;
    });
    let releaseFirst!: (v: string) => void;
    const firstResult = new Promise<string>((r) => {
      releaseFirst = r;
    });

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        markFirstOpen();
        return await firstResult;
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    const firstPending = ui.select("First?", ["Allow once", "No"]);
    await firstOpen;

    const rawResponse = await new Promise<any>((resolve, reject) => {
      const sock = net.createConnection(issued.env[CONFIRM_BRIDGE_SOCK_ENV]);
      let data = "";
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.write(
          `${JSON.stringify({
            token: issued.env[CONFIRM_BRIDGE_TOKEN_ENV],
            type: "select",
            title: "Flood?",
            options: ["Allow once", "No"],
          })}\n`,
        );
      });
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.once("close", () => {
        resolve(JSON.parse(data.trim()));
      });
    });

    assert.deepEqual(rawResponse, { ok: false, error: "busy" });
    releaseFirst("Allow once");
    assert.equal(await firstPending, "Allow once");
  });

  it("strips control characters from select titles while preserving newlines", async () => {
    const tmpDir = makeTempDir("scb-sanitize-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let capturedTitle = "";

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async (_c, title, options) => {
        capturedTitle = title;
        return options[0];
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    const dirtyTitle = "line1\x1b[31m\x07\nrm -rf /tmp/demo";
    await ui.select(dirtyTitle, ["Yes — run once", "No"]);

    const body = capturedTitle.split("\n").slice(1).join("\n");
    assert.equal(body.includes("\x1b"), false);
    assert.equal(body.includes("\x07"), false);
    assert.equal(body.includes("\n"), true);
    assert.ok(body.includes("rm -rf /tmp/demo"));
  });

  it("rejects oversized select titles fail-closed without prompting parent", async () => {
    const tmpDir = makeTempDir("scb-oversize-title-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let promptCalls = 0;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        promptCalls++;
        return "Yes — run once";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    const longTitle = `${"echo safe; ".repeat(450)}rm -rf /important`;
    const result = await ui.select(longTitle, ["Yes — run once", "No"]);
    assert.equal(result, undefined);
    assert.equal(promptCalls, 0);
  });

  it("rejects select requests exceeding option count or option length fail-closed", async () => {
    const tmpDir = makeTempDir("scb-oversize-opts-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    let promptCalls = 0;

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => {
        promptCalls++;
        return "Yes";
      }),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    const tooManyOptions = Array.from({ length: 20 }, (_, i) => `opt-${i}`);
    assert.equal(await ui.select("Allow?", tooManyOptions), undefined);
    assert.equal(await ui.select("Allow?", ["x".repeat(300)]), undefined);
    assert.equal(promptCalls, 0);
  });

  it("strips bridge credentials from process.env while preserving in-memory access", async () => {
    const tmpDir = makeTempDir("scb-strip-env-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      parentEnv: {},
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    await withIsolatedEnv(
      {
        PI_SUBAGENT_CHILD: "1",
        ...issued.env,
      },
      async () => {
        const ui = createParentConfirmBridgeUi({ selectTimeoutMs: 5_000 });
        assert.ok(ui);
        assert.equal(process.env[CONFIRM_BRIDGE_SOCK_ENV], undefined);
        assert.equal(process.env[CONFIRM_BRIDGE_TOKEN_ENV], undefined);
        assert.equal(await ui.select("First?", ["Allow once", "No"]), "Allow once");
        assert.equal(await ui.select("Second?", ["Allow once", "No"]), "Allow once");
      },
    );
  });

  it("rejects oversized request lines over 64 KiB fail-closed", async () => {
    const tmpDir = makeTempDir("scb-oversize-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    })!;
    const hugeTitle = "x".repeat(70 * 1024);
    const choice = await ui.select(hugeTitle, ["Allow once", "No"]);
    assert.equal(choice, undefined);
  });
});

describe("buildSubagentChildSpec confirmation bridge env scrubbing (#1879)", () => {
  it("scrubs inherited confirmation bridge env vars from nested children", async () => {
    const tmpDir = makeTempDir("scb-scrub-");
    await withIsolatedEnv(
      {
        [CONFIRM_BRIDGE_SOCK_ENV]: "/tmp/parent-leaked.sock",
        [CONFIRM_BRIDGE_TOKEN_ENV]: "leaked-secret-token",
      },
      () => {
        const spec = buildSubagentChildSpec({
          mode: "sync",
          agentName: "worker",
          agent: { tools: ["bash"], systemPrompt: "" },
          task: "hello",
          cwd: tmpDir,
          persistSession: false,
        });
        assert.equal(spec.env[CONFIRM_BRIDGE_SOCK_ENV], undefined);
        assert.equal(spec.env[CONFIRM_BRIDGE_TOKEN_ENV], undefined);
        assert.equal(CONFIRM_BRIDGE_SOCK_ENV in spec.env, false);
        assert.equal(CONFIRM_BRIDGE_TOKEN_ENV in spec.env, false);
      },
    );
  });

  it("attaches explicit confirmBridgeEnv when supplied by an interactive parent", () => {
    const tmpDir = makeTempDir("scb-attach-");
    const spec = buildSubagentChildSpec({
      mode: "sync",
      agentName: "worker",
      agent: { tools: ["bash"], systemPrompt: "" },
      task: "hello",
      cwd: tmpDir,
      persistSession: false,
      confirmBridgeEnv: {
        [CONFIRM_BRIDGE_SOCK_ENV]: "/tmp/fresh.sock",
        [CONFIRM_BRIDGE_TOKEN_ENV]: "fresh-token-value",
      },
    });
    assert.equal(spec.env[CONFIRM_BRIDGE_SOCK_ENV], "/tmp/fresh.sock");
    assert.equal(spec.env[CONFIRM_BRIDGE_TOKEN_ENV], "fresh-token-value");
  });
});

describe("async subagent confirmation bridge gating (#1879)", () => {
  it("attaches bridge credentials for interactive async spawns", async () => {
    const tmpDir = makeTempDir("scb-async-attach-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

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
      confirmBridge: server,
    });
    for (const h of hooks.get("session_start") ?? []) {
      h({ reason: "new" }, ctx);
    }

    const agent = { name: "backend-developer", description: "dev", systemPrompt: "", source: "package" as const, filePath: "" };
    spawnAsyncAgent("backend-developer", "run task", tmpDir, [agent]);
    await server.whenReady();

    assert.equal(spawned.length, 1);
    const childEnv = spawned[0].env;
    assert.ok(childEnv[CONFIRM_BRIDGE_SOCK_ENV]);
    assert.ok(childEnv[CONFIRM_BRIDGE_TOKEN_ENV]);

    const ui = createParentConfirmBridgeUi({ env: childEnv, selectTimeoutMs: 5_000 })!;
    assert.equal(await ui.select("Run?", ["Allow once", "No"]), "Allow once");
    for (const h of hooks.get("session_shutdown") ?? []) {
      h({ reason: "quit" }, ctx);
    }
  });

  it("revokes async bridge token on child process exit", async () => {
    const tmpDir = makeTempDir("scb-async-revoke-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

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
      confirmBridge: server,
    });
    for (const h of hooks.get("session_start") ?? []) {
      h({ reason: "new" }, ctx);
    }

    const agent = { name: "backend-developer", description: "dev", systemPrompt: "", source: "package" as const, filePath: "" };
    spawnAsyncAgent("backend-developer", "run task", tmpDir, [agent]);
    await server.whenReady();

    const ui = createParentConfirmBridgeUi({ env: spawned[0].env, selectTimeoutMs: 5_000 })!;
    spawned[0].proc.emit("exit", 0, null);
    assert.equal(await ui.select("After exit?", ["Allow once", "No"]), undefined);
    for (const h of hooks.get("session_shutdown") ?? []) {
      h({ reason: "quit" }, ctx);
    }
  });

  it("degrades async spawn to headless mode when issueToken throws", () => {
    const tmpDir = makeTempDir("scb-async-degrade-");
    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const brokenBridge: SubagentConfirmBridgeServer = {
      issueToken() {
        throw new Error("socket dir unwritable");
      },
      whenReady: async () => {},
      getSocketPath: () => null,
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
    for (const h of hooks.get("session_start") ?? []) {
      h({ reason: "new" }, ctx);
    }

    const agent = { name: "backend-developer", description: "dev", systemPrompt: "", source: "package" as const, filePath: "" };
    const result = spawnAsyncAgent("backend-developer", "run task", tmpDir, [agent]);

    assert.equal(result.error, undefined);
    assert.equal(capturedEnvs.length, 1);
    assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_SOCK_ENV], undefined);
    assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_TOKEN_ENV], undefined);
    for (const h of hooks.get("session_shutdown") ?? []) {
      h({ reason: "quit" }, ctx);
    }
  });

  it("revokes async bridge token when phantom worker failure occurs", async () => {
    const tmpDir = makeTempDir("scb-async-phantom-");
    const globalDir = makeTempDir("scb-async-phantom-global-");
    const prevGlobal = getGlobalSettingsPath();
    const globalPath = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalPath, JSON.stringify({ async_poll_interval_ms: 500, async_phantom_timeout_ms: 5000 }));
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { pi, hooks } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);
    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

    const spawned: Array<{ env: Record<string, string | undefined> }> = [];
    const fakeSpawn = ((_cmd: string, _args: string[], opts: any) => {
      const proc = new EventEmitter() as any;
      proc.stderr = null;
      spawned.push({ env: opts.env });
      return proc;
    }) as any;

    try {
      const { spawnAsyncAgent, getAsyncJobs } = registerAsyncAgents(pi, () => {}, {
        spawnProcess: fakeSpawn,
        confirmBridge: server,
      });
      for (const h of hooks.get("session_start") ?? []) {
        h({ reason: "new" }, ctx);
      }

      const agent = { name: "worker", description: "w", systemPrompt: "", source: "package" as const, filePath: "" };
      spawnAsyncAgent("worker", "phantom task", tmpDir, [agent]);
      await server.whenReady();

      const ui = createParentConfirmBridgeUi({ env: spawned[0].env, selectTimeoutMs: 5_000 })!;
      const [job] = getAsyncJobs();
      assert.ok(job);
      // Remove workerDir without writing status.json so the poller marks phantom failure.
      fs.rmSync(job.workerDir, { recursive: true, force: true });

      await new Promise((r) => setTimeout(r, 700));
      assert.equal(await ui.select("After phantom?", ["Allow once", "No"]), undefined);
    } finally {
      for (const h of hooks.get("session_shutdown") ?? []) {
        h({ reason: "quit" }, ctx);
      }
      setGlobalSettingsPath(prevGlobal);
      clearSettingsCache();
    }
  });

  for (const bg of [
    { label: "fireAndForget", agentName: "worker", opts: { fireAndForget: true } },
    { label: "cron", agentName: "worker", opts: { usageKind: "cron" as const } },
    { label: "dream", agentName: "worker", opts: { usageKind: "dream" as const } },
    { label: "pr-retro", agentName: "pr-retro", opts: {} },
  ]) {
    it(`omits bridge credentials for ${bg.label} background async spawns`, () => {
      const tmpDir = makeTempDir(`scb-async-skip-${bg.label}-`);
      const { pi, hooks } = createMockPi();
      const { ctx } = createInteractiveCtx(tmpDir);

      const server = createSubagentConfirmBridgeServer(pi, {
        getLiveCtx: () => ctx,
        socketDir: tmpDir,
        bridgedUi: createMockBridgedUi(async () => "Allow once"),
      });
      openServers.push(server);

      const capturedEnvs: Array<Record<string, string | undefined>> = [];
      const fakeSpawn = ((_cmd: string, _args: string[], opts: any) => {
        const proc = new EventEmitter() as any;
        proc.stderr = null;
        capturedEnvs.push(opts.env);
        return proc;
      }) as any;

      const { spawnAsyncAgent } = registerAsyncAgents(pi, () => {}, {
        spawnProcess: fakeSpawn,
        confirmBridge: server,
      });
      for (const h of hooks.get("session_start") ?? []) {
        h({ reason: "new" }, ctx);
      }

      const agent = { name: bg.agentName, description: bg.label, systemPrompt: "", source: "package" as const, filePath: "" };
      spawnAsyncAgent(bg.agentName, "bg", tmpDir, [agent], bg.opts);

      assert.equal(capturedEnvs.length, 1);
      assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_SOCK_ENV], undefined);
      assert.equal(capturedEnvs[0][CONFIRM_BRIDGE_TOKEN_ENV], undefined);
    });
  }
});

describe("enforcement integration with parent confirmation bridge (#1879)", () => {
  it("allows decision-flagged dangerous bash when bridged parent approves", async () => {
    const tmpDir = makeTempDir("scb-enf-dm-allow-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Yes — run once"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const bridgedChildUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    });
    assert.ok(bridgedChildUi);

    const decision = await handleDecisionFlaggedDangerousBash({
      command: "python3 -c 'import shutil; shutil.rmtree(\"/tmp/demo\")'",
      cwd: tmpDir,
      sessionId: "subagent-sess",
      ui: bridgedChildUi,
      provider: "google",
      model: "gemini-test",
      probability: 0.92,
    });
    assert.equal(decision, undefined);
  });

  it("blocks decision-flagged dangerous bash when bridged parent denies", async () => {
    const tmpDir = makeTempDir("scb-enf-dm-deny-");
    const { pi } = createMockPi();
    const { ctx } = createInteractiveCtx(tmpDir);

    const server = createSubagentConfirmBridgeServer(pi, {
      getLiveCtx: () => ctx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "No"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    const bridgedChildUi = createParentConfirmBridgeUi({
      env: { PI_SUBAGENT_CHILD: "1", ...issued.env },
      selectTimeoutMs: 5_000,
    });
    assert.ok(bridgedChildUi);

    const decision = await handleDecisionFlaggedDangerousBash({
      command: "python3 -c 'import shutil; shutil.rmtree(\"/tmp/demo\")'",
      cwd: tmpDir,
      sessionId: "subagent-sess",
      ui: bridgedChildUi,
      provider: "google",
      model: "gemini-test",
      probability: 0.92,
    });
    assert.ok(decision && "block" in decision && decision.block === true);
    assert.match(decision.reason, /Blocked by user/i);
  });

  it("appends parent AFK deferral note in registerEnforcement when bridged parent is AFK", async () => {
    const tmpDir = makeTempDir("scb-enf-afk-");
    const globalDir = makeTempDir("scb-enf-global-");
    const afkFile = path.join(tmpDir, "afk.json");
    const prevGlobal = getGlobalSettingsPath();
    const globalPath = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalPath, JSON.stringify({}));
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { pi: parentPi } = createMockPi();
    const { ctx: parentCtx } = createInteractiveCtx(tmpDir, "parent-afk-enf");
    const { pi: childPi, hooks: childHooks } = createMockPi();
    registerEnforcement(childPi, false);

    try {
      await withIsolatedEnv({ PI_AFK_FILE: afkFile }, async () => {
        activateAfk(parentPi, parentCtx, "manual", undefined, { scope: "local" });
        try {
          const server = createSubagentConfirmBridgeServer(parentPi, {
            getLiveCtx: () => parentCtx,
            socketDir: tmpDir,
            parentEnv: {},
            bridgedUi: createMockBridgedUi(async () => "Yes — run once"),
          });
          openServers.push(server);

          const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
          await server.whenReady();

          await withIsolatedEnv(
            {
              PI_SUBAGENT_CHILD: "1",
              ...issued.env,
            },
            async () => {
              const childCtx = {
                cwd: tmpDir,
                hasUI: false,
                mode: "json",
                sessionManager: { getSessionId: () => "child-sess-afk" },
                ui: { notify() {} },
              };
              const handlers = childHooks.get("tool_call") ?? [];
              let decision: any;
              for (const fn of handlers) {
                decision = await fn(
                  { type: "tool_call", toolName: "bash", input: { command: "sudo ls /root" } },
                  childCtx,
                );
                if (decision) break;
              }
              assert.ok(decision?.block);
              assert.match(decision.reason, /AFK mode is active/i);
            },
          );
        } finally {
          deactivateAfk(parentPi, parentCtx, "test", { clearGlobal: false });
        }
      });
    } finally {
      setGlobalSettingsPath(prevGlobal);
      clearSettingsCache();
    }
  });

  it("persists session grant when parent selects Allow for this session through the bridge", async () => {
    const tmpDir = makeTempDir("scb-enf-session-");
    const globalDir = makeTempDir("scb-enf-session-global-");
    const prevGlobal = getGlobalSettingsPath();
    const globalPath = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalPath, JSON.stringify({}));
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const childSessionId = "child-sess-grant-1879";
    const { pi: parentPi } = createMockPi();
    const { ctx: parentCtx } = createInteractiveCtx(tmpDir, "parent-session-grant");
    const { pi: childPi, hooks: childHooks } = createMockPi();
    let promptCount = 0;

    try {
      const server = createSubagentConfirmBridgeServer(parentPi, {
        getLiveCtx: () => parentCtx,
        socketDir: tmpDir,
        parentEnv: {},
        bridgedUi: createMockBridgedUi(async (_c, _title, opts) => {
          promptCount++;
          return opts.find((o) => o.startsWith("Allow for this session:"));
        }),
      });
      openServers.push(server);

      const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
      await server.whenReady();

      await withIsolatedEnv(
        {
          PI_SUBAGENT_CHILD: "1",
          ...issued.env,
        },
        async () => {
          registerEnforcement(childPi, false);
          assert.equal(process.env[CONFIRM_BRIDGE_SOCK_ENV], undefined);
          assert.equal(process.env[CONFIRM_BRIDGE_TOKEN_ENV], undefined);

          const childCtx = {
            cwd: tmpDir,
            hasUI: false,
            mode: "json",
            sessionManager: { getSessionId: () => childSessionId },
            ui: { notify() {} },
          };
          const handlers = childHooks.get("tool_call") ?? [];
          const runBashHook = async () => {
            for (const fn of handlers) {
              const decision = await fn(
                { type: "tool_call", toolName: "bash", input: { command: "sudo ls ." } },
                childCtx,
              );
              if (decision) return decision;
            }
            return undefined;
          };

          assert.equal(await runBashHook(), undefined);
          assert.equal(promptCount, 1);
          assert.equal(await runBashHook(), undefined);
          assert.equal(promptCount, 1);
        },
      );
    } finally {
      clearDangerousSessionApprovals(childSessionId);
      setGlobalSettingsPath(prevGlobal);
      clearSettingsCache();
    }
  });

  it("keeps ask_user blocked inside PI_SUBAGENT_CHILD even with bridge env vars present", async () => {
    const tmpDir = makeTempDir("scb-ask-user-blocked-");
    const { pi: parentPi } = createMockPi();
    const { ctx: parentCtx } = createInteractiveCtx(tmpDir);
    const server = createSubagentConfirmBridgeServer(parentPi, {
      getLiveCtx: () => parentCtx,
      socketDir: tmpDir,
      bridgedUi: createMockBridgedUi(async () => "Allow once"),
    });
    openServers.push(server);

    const issued = server.issueToken({ agentName: "worker", mode: "sync", cwd: tmpDir });
    await server.whenReady();

    await withIsolatedEnv(
      {
        PI_SUBAGENT_CHILD: "1",
        ...issued.env,
      },
      () => {
        const registeredTools: string[] = [];
        const { pi: childPi } = createMockPi();
        childPi.registerTool = (tool: any) => {
          registeredTools.push(tool.name);
        };
        registerAskUser(childPi, () => {});
        assert.equal(registeredTools.includes("ask_user"), false);
      },
    );
  });
});
