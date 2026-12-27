/**
 * Ctrl+B: what runs now goes on in the background (#2302).
 *
 * The tool call returns at once, so the agent can go on. The work itself is not touched: the same
 * process keeps running, shows up in `/async`, and its result arrives as a message. It belongs to
 * this Pi and ends with the session.
 */
import type { AgentToolResult, createBashToolDefinition, ExtensionAPI, ExtensionContext, SettingsManager, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";

import { createLogger } from "../shared/logger.js";
import { sendTrackedDelivery } from "../shared/queued-deliveries.js";
import type { WorkloadAgent } from "../shared/session-bridge.js";
import { normalizeShortcut } from "../shared/widget-visibility.js";
import type { AsyncAgentResultDetails } from "./async-agents.js";
import { COMMAND_JOB_AGENT } from "./background-command.js";
import { getSetting } from "./project-settings.js";
import { clearSlot, setSlot } from "./status-bar.js";
import { beginSyncAgentRun } from "./sync-agent-runs.js";

const log = createLogger("background-move");

/** Shorter work is over before anybody would press a key. */
const HINT_DELAY_MS = 3_000;
const SEND_ATTEMPTS = 3;
const SEND_RETRY_MS = 5_000;
/** What a `/reload` stopped, for the runtime that comes after it. */
const LOST = Symbol.for("pi-config.background-move.lost");

type Result = AgentToolResult<any> & { isError?: boolean };
type OnUpdate = ((partial: Result) => void) | undefined;

interface Work {
  label: string;
  agent: string;
  startedAt: number;
  moved: boolean;
  canMove: () => boolean;
  move: () => void;
  stop: () => void;
}

export interface MovableCall {
  callId: string;
  toolName: string;
  input: Record<string, unknown>;
  /** Shown to the user and the agent: the command, or the names of the agents. */
  label: string;
  agent: string;
  signal: AbortSignal | undefined;
  onUpdate: OnUpdate;
  ctx: ExtensionContext;
  run: (signal: AbortSignal, onUpdate: OnUpdate) => Promise<Result>;
  /** False when the call will not wait for its work anyway. */
  canMove?: () => boolean;
  /** `details` of the result that says where the work went. */
  movedDetails?: Record<string, unknown>;
  /** Runs when the work moves. `stop` ends the work. */
  onMoved?: (stop: () => void) => { update?: (partial: Result) => void; end?: (ok: boolean) => void };
}

/** The result says only that the work goes on: nothing that waits for the end of a command may act on it. */
export function isMovedResult(event: unknown): boolean {
  return (event as { details?: { movedToBackground?: boolean } } | null)?.details?.movedToBackground === true;
}

export interface BackgroundMoveOptions {
  redact: (text: string, ctx: ExtensionContext) => string;
  /** What a finished call sets off besides its output (rules, test tracking). Returns the content with its notes. */
  finishCall?: (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultEvent["content"]>;
  /** Shortens a long result, as for a normal tool result. */
  shorten?: (text: string, ctx: ExtensionContext) => string;
  key?: (cwd: string) => string;
  beginRun?: typeof beginSyncAgentRun;
}

const textOf = (result: Pick<Result, "content">): string =>
  result.content.map((part) => (part.type === "text" ? part.text : "")).filter(Boolean).join("\n");

const oneLine = (text: string, max = 80): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export type BackgroundMove = ReturnType<typeof createBackgroundMove>;

export function createBackgroundMove(
  pi: Pick<ExtensionAPI, "sendMessage">,
  options: BackgroundMoveOptions,
) {
  const { redact } = options;
  const readKey = (cwd: string) => normalizeShortcut(options.key?.(cwd) ?? getSetting(cwd, "background_key"));
  const works = new Map<string, Work>();
  const owed = new Map<string, Work>();
  let closed = false;
  const waiting = () => [...works.values()].filter((work) => !work.moved && work.canMove());

  const showHint = (ctx: ExtensionContext): void => {
    const key = readKey(ctx.cwd);
    if (key && waiting().length > 0) setSlot("background", ctx.ui.theme.fg("dim", `${key}: to background`), ctx);
    else clearSlot("background", ctx);
  };

  const deliver = (work: Work, ctx: ExtensionContext, outcome: { text: string; ok: boolean; stopped: boolean }): void => {
    if (closed) return;
    const { text, ok, stopped } = outcome;
    const safe = redact(text, ctx);
    const durationMs = Date.now() - work.startedAt;
    const details: AsyncAgentResultDetails = {
      displayName: work.agent,
      agent: work.agent,
      status: ok ? "complete" : "failed",
      durationMs,
      summaryLine: stopped ? "stopped by the user" : oneLine(redact(work.label, ctx)),
    };
    const content = `## Background Result: ${work.agent} ${ok ? "✅ completed" : "❌ failed"}${stopped ? " — stopped by the user" : ""}\n\nTask: ${redact(work.label, ctx)}\nDuration: ${Math.round(durationMs / 1000)}s\n\n${options.shorten?.(safe, ctx) ?? safe}`;
    const send = (attempt: number): void => {
      if (closed) return;
      try {
        sendTrackedDelivery(pi, { customType: "async-agent-result", content, display: true, details }, { deliverAs: "followUp", triggerTurn: !stopped });
      } catch (error: any) {
        log.error("deliver_failed", { agent: work.agent, attempt, error: error?.message || String(error) });
        if (attempt < SEND_ATTEMPTS) setTimeout(() => send(attempt + 1), SEND_RETRY_MS).unref?.();
      }
    };
    send(1);
  };

  async function run(call: MovableCall): Promise<Result> {
    const { callId, label, agent, signal, ctx } = call;
    // A call inside a script: the script gets the result as a value and cannot go on without it.
    if (/\/\d+$/.test(callId)) return call.run(signal ?? new AbortController().signal, call.onUpdate);
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });

    let stopped = false;
    let last: Result | undefined;
    let row: ReturnType<NonNullable<MovableCall["onMoved"]>> | undefined;
    let sayMoved!: () => void;
    const moved = new Promise<"moved">((resolve) => { sayMoved = () => resolve("moved"); });
    const work: Work = {
      label, agent, startedAt: Date.now(), moved: false,
      canMove: call.canMove ?? (() => true),
      stop: () => controller.abort(),
      move: () => {
        work.moved = true;
        owed.set(callId, work);
        // Esc stops the turn, and this is no longer part of it.
        signal?.removeEventListener("abort", abort);
        try {
          row = call.onMoved?.(() => { stopped = true; controller.abort(); });
          if (last) row?.update?.(last);
        } catch (error: any) {
          // Without its row the work cannot be stopped from the list, but it goes on.
          log.warn("row_failed", { agent, error: error?.message || String(error) });
        }
        sayMoved();
      },
    };
    works.set(callId, work);
    const hint = setTimeout(() => showHint(ctx), HINT_DELAY_MS);
    hint.unref?.();

    const running = call.run(controller.signal, (partial) => {
      last = partial;
      if (work.moved) row?.update?.(partial);
      else call.onUpdate?.(partial);
    });
    const finished = running.finally(() => {
      clearTimeout(hint);
      signal?.removeEventListener("abort", abort);
      works.delete(callId);
      if (!closed) showHint(ctx);
    });
    // Its end is reported below, also when nobody waits for it any more.
    finished.catch(() => {});

    if ((await Promise.race([finished, moved])) !== "moved") return finished;

    log.info("moved", { agent, afterMs: Date.now() - work.startedAt });
    showHint(ctx);
    void finished
      .catch((error): Result => ({ content: [{ type: "text", text: error?.message || String(error) }], details: undefined, isError: true }))
      .then(async (result) => {
        const ok = result.isError !== true && !stopped;
        row?.end?.(ok);
        // An agent that only runs async reports its result itself.
        if (closed || !work.canMove()) return;
        let content = result.content as ToolResultEvent["content"];
        try {
          const event = { type: "tool_result", toolName: call.toolName, toolCallId: callId, input: call.input, content, details: result.details, isError: !ok };
          content = await options.finishCall?.(event as ToolResultEvent, ctx) ?? content;
        } catch (error: any) {
          log.error("finish_call_failed", { agent, error: error?.message || String(error) });
        }
        deliver(work, ctx, { text: textOf({ content }), ok, stopped });
      })
      .catch((error) => log.error("finish_failed", { agent, error: error?.message || String(error) }))
      .finally(() => owed.delete(callId));
    return {
      content: [{
        type: "text",
        text: "The user moved this to the background. It keeps running, and its result arrives as a message; the user can watch and stop it in /async. Do not wait, poll, guess the result or start it again: go on with other work, or say that it is still running and end your turn.",
      }],
      details: { ...call.movedDetails, movedToBackground: true },
    };
  }

  return {
    run,
    readKey,
    isMoved: (callId: string): boolean => works.get(callId)?.moved === true,
    /** Moves everything that runs now. Returns what was moved. */
    moveAll: (): string[] => waiting().map((work) => { work.move(); return work.label; }),
    canMove: (): boolean => waiting().length > 0,
    /** Moved work whose result did not arrive yet, for whoever waits until this session is done. */
    pending: (): WorkloadAgent[] => [...owed].map(([id, work]) => ({ id, agent: work.agent, task: work.label, status: "running", startedAt: work.startedAt })),
    /** The session ends. Returns the work that ends with it. */
    close: (): string[] => {
      closed = true;
      const moved = [...works.values()].filter((work) => work.moved);
      for (const work of moved) work.stop();
      return moved.map((work) => work.label);
    },
  };
}

/** The running Pi's own code, see `shared/host-pi.ts`: it stops the commands it started when Pi is killed. */
interface HostPi {
  createBashToolDefinition: typeof createBashToolDefinition;
  SettingsManager: typeof SettingsManager;
}

export function registerBackgroundMove(
  pi: ExtensionAPI,
  imported: HostPi,
  options: BackgroundMoveOptions,
): BackgroundMove {
  const background = createBackgroundMove(pi, options);
  // A subagent has no user who could press a key.
  if (process.env.PI_SUBAGENT_CHILD === "1") return background;

  const store = globalThis as unknown as Record<symbol, any>;
  const host: HostPi = {
    createBashToolDefinition: store[Symbol.for("pi-config.hostCreateBashTool")] ?? imported.createBashToolDefinition,
    SettingsManager: store[Symbol.for("pi-config.hostSettingsManager")] ?? imported.SettingsManager,
  };
  let stopListening: (() => void) | undefined;

  pi.on("session_start", (_event, ctx) => {
    const lost = store[LOST] as string[] | undefined;
    delete store[LOST];
    if (lost?.length) {
      pi.sendMessage({
        customType: "background-move-lost",
        content: `/reload stopped what ran in the background. There will be no result for:\n${lost.map((label) => `- ${options.redact(oneLine(label, 200), ctx)}`).join("\n")}`,
        display: true,
      }, { triggerTurn: false });
    }
    if (!ctx.hasUI) return;
    wrapBash(pi, host, background, options, ctx);
    stopListening?.();
    stopListening = ctx.ui.onTerminalInput?.((data) => {
      // The key has another meaning in the editor, so it is taken only while something runs.
      if (!background.canMove() || isKeyRelease(data)) return undefined;
      const key = background.readKey(ctx.cwd);
      if (!key || !matchesKey(data, key)) return undefined;
      background.moveAll();
      return { consume: true };
    });
  });

  pi.on("session_shutdown", (event) => {
    stopListening?.();
    stopListening = undefined;
    const lost = background.close();
    if (event.reason === "reload" && lost.length > 0) store[LOST] = lost;
  });

  pi.registerCommand("background", {
    description: "Move the running command or agents to the background (same as the background_key)",
    handler: async (_args, ctx) => {
      const moved = background.moveAll();
      ctx.ui.notify(moved.length > 0 ? `In the background: ${moved.map((label) => oneLine(label, 60)).join(", ")}` : "Nothing is running that can be moved.", "info");
    },
  });
  return background;
}

/** Pi's own `bash`, with the same behavior until the key is pressed. */
function wrapBash(
  pi: ExtensionAPI,
  host: HostPi,
  background: BackgroundMove,
  options: BackgroundMoveOptions,
  ctx: ExtensionContext,
): void {
  // Another extension may have its own `bash`, and the user may have turned it off.
  const builtin = pi.getAllTools().some((tool) => tool.name === "bash" && tool.sourceInfo.source === "builtin");
  if (!builtin || !pi.getActiveTools().includes("bash")) return;
  const settings = host.SettingsManager.create(ctx.cwd);
  const bash = host.createBashToolDefinition(ctx.cwd, {
    commandPrefix: settings.getShellCommandPrefix(),
    shellPath: settings.getShellPath(),
  });
  pi.registerTool({
    ...bash,
    async execute(callId, params, signal, onUpdate, callCtx) {
      return background.run({
        callId, signal, ctx: callCtx, toolName: "bash", input: params,
        label: params.command,
        agent: "command",
        onUpdate: onUpdate as OnUpdate,
        run: (ownSignal, ownUpdate) => bash.execute(callId, params, ownSignal, ownUpdate as typeof onUpdate, callCtx),
        onMoved: (stop) => {
          const row = (options.beginRun ?? beginSyncAgentRun)({ agent: COMMAND_JOB_AGENT, task: options.redact(params.command, callCtx), cwd: callCtx.cwd, isMoved: () => true });
          if (row.setAbort(stop)) stop();
          return {
            update: (partial) => row.setOutput(options.redact(textOf(partial), callCtx)),
            end: (ok) => row.end(ok),
          };
        },
      }) as ReturnType<typeof bash.execute>;
    },
  });
}
