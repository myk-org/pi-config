/**
 * Direct unit tests for PiDash WebSocket turn/session control handlers (#1845):
 * `prompt` (`delivery: "steer"` / `"followUp"`), `new-session` (canonical model match,
 * `modelNotFound`, initial prompt success/rejection, `new-session-result`), and
 * `undo`/`redo` guards (missing live context, streaming).
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { publishWsHubClient } from "../../../extensions/shared/session-bridge.ts";
import { setGlobalSettingsPath, SETTINGS_LAYER_CACHE_SYMBOL } from "../../../extensions/orchestrator/project-settings.ts";

const PROJECT_DIR = "/nonexistent/project";
const SETTINGS_FILE = "/nonexistent/settings.json";

/** Global settings that exist only in the settings cache: no file is read or written. */
function useMemorySettings(parsed: Record<string, unknown>): void {
  setGlobalSettingsPath(SETTINGS_FILE);
  const { layerCache } = (globalThis as any)[SETTINGS_LAYER_CACHE_SYMBOL] as { layerCache: Map<string, unknown> };
  layerCache.set(`global-file\0${SETTINGS_FILE}`, { checkedAt: Infinity, file: SETTINGS_FILE, parsed, migrated: true });
}

/** The hub end of a peer connection, without a network. */
class FakeSocket extends EventEmitter {
  readyState = 1;
  constructor(private readonly onFrame: (raw: string) => void) {
    super();
    setImmediate(() => this.emit("open"));
  }
  send(raw: string): void { this.onFrame(raw); }
  ping(): void { this.emit("pong"); }
  pong(): void {}
  terminate(): void { this.close(); }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", 1000);
  }
}

function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (predicate()) { resolve(); return; }
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${label}`));
      }
    }, 5);
  });
}

interface HarnessResult {
  events: EventEmitter;
  emitPi: (name: string, event: unknown, overrideCtx?: unknown) => void;
  sendToPi: (payload: Record<string, unknown>) => void;
  frames: Array<Record<string, unknown>>;
  sentUserMessages: Array<{ content: unknown; opts: unknown }>;
  ctx: Record<string, unknown>;
  /** Load PiDash again, as Pi does for a new session. */
  registerNewInstance: () => void;
}

async function withPidashControlHarness(
  run: (h: HarnessResult) => Promise<void>,
  opts: {
    ctxExtras?: Record<string, unknown>;
    /** What Pi gives only to the handler of a command, such as `newSession`. */
    commandCtx?: Record<string, unknown>;
    sendSessionStart?: boolean;
    /** Connect through the hub client of the session with this id, as a real session does. */
    sharedHubSessionId?: string;
  } = {},
): Promise<void> {
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousSupervised = process.env.PI_COMS_SUPERVISED_PEER;
  const previousPidashHost = process.env.PI_PIDASH_HOST;
  const previousPidashPort = process.env.PI_PIDASH_PORT;
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const events = new EventEmitter();
  const frames: Array<Record<string, unknown>> = [];
  const sentUserMessages: Array<{ content: unknown; opts: unknown }> = [];
  const commands = new Map<string, (args: string, ctx: unknown) => unknown>();
  let activeSocket: FakeSocket | null = null;

  const pi = {
    events,
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => unknown }) => { commands.set(name, options.handler); },
    getThinkingLevel: () => "medium",
    sendUserMessage: (content: unknown, sendOpts: { expandPromptTemplates?: boolean } | undefined) => {
      const [name, ...args] = sendOpts?.expandPromptTemplates && typeof content === "string" ? content.slice(1).split(" ") : [""];
      const command = commands.get(name);
      if (command) void command(args.join(" "), { ...ctx, ...opts.commandCtx });
      else sentUserMessages.push({ content, opts: sendOpts });
    },
  } as unknown as ExtensionAPI;

  const ctx: Record<string, unknown> = {
    mode: "tui",
    hasUI: true,
    cwd: PROJECT_DIR,
    model: null,
    sessionManager: { getEntries: () => [], getSessionFile: () => "", getSessionId: () => "pi-sess-1" },
    ...(opts.ctxExtras ?? {}),
  };
  const emitPi = (name: string, event: unknown, overrideCtx: unknown = ctx) => {
    for (const h of handlers.get(name) ?? []) h(event, overrideCtx);
  };

  const onFrame = (outer: Record<string, unknown>) => {
    const isFrame = outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame";
    frames.push(isFrame && outer.payload && typeof outer.payload === "object" ? (outer.payload as Record<string, unknown>) : outer);
  };
  let onHubRpc: ((params: Record<string, unknown>) => unknown) | null = null;
  const unpublish = opts.sharedHubSessionId && publishWsHubClient(() => ({
    isConnected: () => true,
    getSessionId: () => opts.sharedHubSessionId,
    handleRpc: (_domain: string, _method: string, handler: typeof onHubRpc) => { onHubRpc = handler; return () => {}; },
    onWelcome: () => () => {},
    onDisconnect: () => () => {},
    addCapabilities: () => {},
    updateSession: () => {},
    send: onFrame,
  }) as any, "pi-sess-1");

  const register = () => registerPidash(pi, {
    probeHealthFn: async () => true,
    fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
    fetchWorktreeSummary: async () => null,
    ...(opts.sharedHubSessionId ? {} : {
      port: 1,
      createWebSocketFn: () => {
        activeSocket = new FakeSocket((raw) => onFrame(JSON.parse(raw)));
        return activeSocket;
      },
    }),
  });

  try {
    useMemorySettings({ pidash_enable: true });
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_PIDASH_HOST;
    delete process.env.PI_PIDASH_PORT;

    register();

    if (opts.sendSessionStart !== false) {
      emitPi("session_start", { reason: "startup" }, ctx);
      await waitFor(() => frames.some((f) => f.type === "replay_complete"), "replay_complete");
    }

    const sendToPi = (payload: Record<string, unknown>) => {
      if (onHubRpc) { void onHubRpc({ message: payload }); return; }
      assert.ok(activeSocket, "expected connected pi socket");
      activeSocket.emit("message", Buffer.from(JSON.stringify({
        type: "rpc.request",
        msgId: `test-rpc-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        domain: "runtime",
        method: "peer.message",
        params: { message: payload },
      })));
    };

    const registerNewInstance = () => {
      handlers.clear();
      register();
      emitPi("session_start", { reason: "new" });
    };

    await run({ events, emitPi, sendToPi, frames, sentUserMessages, ctx, registerNewInstance });
  } finally {
    emitPi("session_shutdown", {}, ctx);
    if (unpublish) unpublish();
    setGlobalSettingsPath(null);
    if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = previousSupervised;
    if (previousPidashHost === undefined) delete process.env.PI_PIDASH_HOST;
    else process.env.PI_PIDASH_HOST = previousPidashHost;
    if (previousPidashPort === undefined) delete process.env.PI_PIDASH_PORT;
    else process.env.PI_PIDASH_PORT = previousPidashPort;
  }
}

describe("pidash WebSocket turn/session control handlers (#1845)", () => {
  it("forwards steer delivery to pi.sendUserMessage", async () => {
    await withPidashControlHarness(async ({ sendToPi, sentUserMessages }) => {
      sendToPi({ type: "prompt", text: "Adjust the plan", delivery: "steer" });
      await waitFor(() => sentUserMessages.length === 1, "steer sendUserMessage");
      assert.equal(sentUserMessages[0]?.content, "Adjust the plan");
      assert.deepEqual(sentUserMessages[0]?.opts, { deliverAs: "steer" });
    });
  });

  it("forwards followUp delivery to pi.sendUserMessage", async () => {
    await withPidashControlHarness(async ({ sendToPi, sentUserMessages }) => {
      sendToPi({ type: "prompt", text: "Run checks next", delivery: "followUp" });
      await waitFor(() => sentUserMessages.length === 1, "followUp sendUserMessage");
      assert.equal(sentUserMessages[0]?.content, "Run checks next");
      assert.deepEqual(sentUserMessages[0]?.opts, { deliverAs: "followUp" });
    });
  });

  it("signs a worktree list with the session id that the browser knows", async () => {
    await withPidashControlHarness(async ({ sendToPi, frames }) => {
      sendToPi({ type: "pidash-command", command: "worktrees-list", requestId: "wt-1", includePrs: false });
      await waitFor(() => frames.some((f) => f.type === "worktrees-list"), "worktrees-list");
      assert.equal(frames.find((f) => f.type === "worktrees-list")!.sourceSessionId, "hub-sess-1");
    }, { sharedHubSessionId: "hub-sess-1" });
  });

  it("matches canonical provider/model-id on new-session command", async () => {
    let appliedModel: any = null;
    const newSession = async ({ withSession }: any) => {
      await withSession({
        cwd: "/tmp/demo",
        sessionManager: { getSessionId: () => "pi-sess-2" },
        modelRegistry: {
          getAvailable: () => [
            { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
            { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
          ],
        },
        setModel: async (m: any) => { appliedModel = m; },
      });
      return { cancelled: false };
    };

    await withPidashControlHarness(
      async ({ sendToPi, frames }) => {
        sendToPi({
          type: "pidash-command",
          command: "new-session",
          requestId: "ns-model-1",
          modelId: "anthropic/claude-sonnet-4-5",
        });
        await waitFor(
          () => frames.some((f) => f.type === "new-session-result" && f.requestId === "ns-model-1"),
          "new-session-result",
        );
        const res = frames.find((f) => f.type === "new-session-result" && f.requestId === "ns-model-1")!;
        assert.equal(appliedModel?.id, "claude-sonnet-4-5");
        assert.equal(res.ok, true);
        assert.equal(res.model, "anthropic/claude-sonnet-4-5");
        assert.equal(res.modelNotFound, false);
        assert.equal(res.piSessionId, "pi-sess-2");
      },
      { commandCtx: { newSession } },
    );
  });

  it("reports modelNotFound when new-session model is unknown", async () => {
    const newSession = async ({ withSession }: any) => {
      await withSession({
        cwd: "/tmp/demo",
        sessionManager: { getSessionId: () => "pi-sess-3" },
        modelRegistry: { getAvailable: () => [{ id: "gpt-5", name: "GPT-5", provider: "openai" }] },
        setModel: async () => {},
      });
      return { cancelled: false };
    };

    await withPidashControlHarness(
      async ({ sendToPi, frames }) => {
        sendToPi({
          type: "pidash-command",
          command: "new-session",
          requestId: "ns-missing-1",
          modelId: "unknown/nope",
        });
        await waitFor(
          () => frames.some((f) => f.type === "new-session-result" && f.requestId === "ns-missing-1"),
          "new-session-result",
        );
        const res = frames.find((f) => f.type === "new-session-result" && f.requestId === "ns-missing-1")!;
        assert.equal(res.ok, true);
        assert.equal(res.model, null);
        assert.equal(res.modelNotFound, true);
      },
      { commandCtx: { newSession } },
    );
  });

  it("reports promptSent true when new-session initial prompt starts cleanly", async () => {
    const dispatched: Array<{ text: unknown; opts: unknown }> = [];
    const newSession = async ({ withSession }: any) => {
      await withSession({
        cwd: "/tmp/demo",
        sessionManager: { getSessionId: () => "pi-sess-4" },
        sendUserMessage: async (text: unknown, sendOpts: unknown) => {
          dispatched.push({ text, opts: sendOpts });
        },
      });
      return { cancelled: false };
    };

    await withPidashControlHarness(
      async ({ sendToPi, frames }) => {
        sendToPi({
          type: "pidash-command",
          command: "new-session",
          requestId: "ns-prompt-ok",
          prompt: "Check CI status",
        });
        await waitFor(
          () => frames.some((f) => f.type === "new-session-result" && f.requestId === "ns-prompt-ok"),
          "new-session-result",
        );
        const res = frames.find((f) => f.type === "new-session-result" && f.requestId === "ns-prompt-ok")!;
        assert.equal(res.ok, true);
        assert.equal(res.promptSent, true);
        assert.equal(res.promptError, undefined);
        assert.equal(dispatched[0]?.text, "Check CI status");
      },
      { commandCtx: { newSession } },
    );
  });

  it("delivers the new-session result through the new instance after Pi closed the old one", async () => {
    let replaceSession = () => {};
    const newSession = async () => {
      replaceSession();
      return { cancelled: false };
    };

    await withPidashControlHarness(
      async ({ emitPi, sendToPi, frames, registerNewInstance }) => {
        replaceSession = () => {
          emitPi("session_shutdown", { reason: "new" });
          registerNewInstance();
        };
        sendToPi({ type: "pidash-command", command: "new-session", requestId: "ns-replaced" });
        await waitFor(() => frames.some((f) => f.type === "new-session-result" && f.requestId === "ns-replaced"), "new-session-result");
      },
      { commandCtx: { newSession } },
    );
  });

  it("reports promptError instead of promptSent when new-session initial prompt rejects", async () => {
    const newSession = async ({ withSession }: any) => {
      await withSession({
        cwd: "/tmp/demo",
        sessionManager: { getSessionId: () => "pi-sess-5" },
        sendUserMessage: async () => {
          throw new Error("provider rate limited");
        },
      });
      return { cancelled: false };
    };

    await withPidashControlHarness(
      async ({ sendToPi, frames }) => {
        sendToPi({
          type: "pidash-command",
          command: "new-session",
          requestId: "ns-prompt-err",
          prompt: "Run failing prompt",
        });
        await waitFor(
          () => frames.some((f) => f.type === "new-session-result" && f.requestId === "ns-prompt-err"),
          "new-session-result",
        );
        const res = frames.find((f) => f.type === "new-session-result" && f.requestId === "ns-prompt-err")!;
        assert.equal(res.ok, true);
        assert.equal(res.promptSent, false);
        assert.match(String(res.promptError ?? ""), /provider rate limited/);
      },
      { commandCtx: { newSession } },
    );
  });

  it("returns unavailable warning for undo when no live context exists", async () => {
    let staleFlag = false;
    await withPidashControlHarness(async ({ ctx, sendToPi, frames }) => {
      Object.defineProperty(ctx, "mode", {
        get() {
          if (staleFlag) throw new Error("This extension ctx is stale");
          return "tui";
        },
        configurable: true,
      });
      staleFlag = true;
      sendToPi({ type: "pidash-command", command: "undo", requestId: "undo-stale-1" });
      await waitFor(
        () => frames.some((f) => f.type === "snapshot-op-result" && f.requestId === "undo-stale-1"),
        "snapshot-op-result",
      );
      const res = frames.find((f) => f.type === "snapshot-op-result" && f.requestId === "undo-stale-1")!;
      assert.equal(res.ok, false);
      assert.equal(res.level, "warning");
      assert.match(String(res.message ?? ""), /no active session context/i);
    });
  });

  it("rejects undo command while session is streaming", async () => {
    await withPidashControlHarness(async ({ emitPi, sendToPi, frames }) => {
      emitPi("agent_start", {});
      sendToPi({ type: "pidash-command", command: "undo", requestId: "undo-busy-1" });
      await waitFor(
        () => frames.some((f) => f.type === "snapshot-op-result" && f.requestId === "undo-busy-1"),
        "snapshot-op-result",
      );
      const res = frames.find((f) => f.type === "snapshot-op-result" && f.requestId === "undo-busy-1")!;
      assert.equal(res.ok, false);
      assert.equal(res.level, "warning");
      assert.match(String(res.message ?? ""), /busy/i);
    });
  });
});
