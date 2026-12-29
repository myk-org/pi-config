/**
 * pidiff — diff viewer extension.
 *
 * Every session answers the hub's `diff.{status,changes,file,worktrees,commits,review}` requests in its own workspace,
 * so one `pidiff-server` on the hub's machine shows the diffs of all sessions, remote ones and Podman peers included.
 *
 * Interactive sessions also start that server when the hub runs on this machine, show the `pi-diff` link in the
 * footer, and offer `/pidiff [start|stop|restart|status]`.
 */

import { execFileSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hyperlink } from "@earendil-works/pi-tui";
import {
  checkHealth,
  ensureUiBuilt,
  getGitBranch,
  registerDaemonCommand,
  spawnDaemon,
  stoppedMarkerFile,
  subscribeDaemonSettingsChanged,
  waitForDaemon,
  type DaemonAction,
  type DaemonActionResult,
  type StoppedMarker,
} from "../shared/daemon-manager.js";
import { fetchHubPort, resolveHubAddress, resolveRemoteHubHttpTarget, type RemoteHubHttpTarget } from "../shared/hub-http.js";
import { formatHostForUrl, resolveLocalProbeHost, resolveReachableUrl } from "../shared/lan-host.js";
import { createLogger } from "../shared/logger.js";
import { markHumanRelayedPrompt, resolveBridgeSessionKey } from "../shared/session-bridge.js";
import { hasInteractiveTui, isHeadlessChildSession, isLiveExtensionCtx } from "../shared/live-ctx.js";
import { shouldSkipOneshotRegister } from "../shared/oneshot.js";
import { clearSettingsCache, getRemoteHubConfig, getSetting, isRemoteHubMode, resolvePidiffBind } from "../orchestrator/project-settings.js";
import { buildDaemonQrTooltip, clearSlotTooltip, setSlotTooltip } from "../orchestrator/status-bar.js";
import { createPeerDiffRpcHandlers } from "./diff-ops.js";
import { pidiffStoppedPath, readPidiffLock, type PidiffLock, stopOldProjectServer, stopPidiffServer } from "./lockfile.js";

const DIFF_NOTIFY_DEBOUNCE_MS = 500;
const MUTATING_DIFF_TOOLS = new Set(["write", "edit", "bash"]);
/** How often to look for a server that is not there yet, and whether a known one still answers. */
const SEARCH_INTERVAL_MS = 15_000;
const WATCH_INTERVAL_MS = 60_000;

const log = createLogger("pidiff");
const debugLog = (msg: string) => log.debug(msg);

function isGitRepo(cwd: string): boolean {
  try { execFileSync("git", ["rev-parse", "--git-dir"], { cwd, stdio: "ignore" }); return true; } catch { return false; }
}

/**
 * Format a pidiff `publish-review` payload into a compact follow-up message.
 *
 * Hoists `branch` and `worktreePath` once to the top-level object whenever all
 * comments share the same value, omits redundant `source`/`type` metadata
 * already stated by the heading, and serializes compactly (no pretty-printing)
 * to save LLM input tokens.
 */
export function formatReviewMessage(parsed: { comments: any[]; summary?: string }): string {
  const comments = parsed.comments;
  const firstBranch = comments[0]?.branch;
  const sharedBranch = firstBranch && comments.every((c: any) => c.branch === firstBranch) ? firstBranch : undefined;
  const firstWorktree = comments[0]?.worktreePath;
  const sharedWorktreePath = firstWorktree && comments.every((c: any) => c.worktreePath === firstWorktree) ? firstWorktree : undefined;

  const review: Record<string, unknown> = {
    ...(sharedBranch ? { branch: sharedBranch } : {}),
    ...(sharedWorktreePath ? { worktreePath: sharedWorktreePath } : {}),
    comments: comments.map((c: any) => ({
      file: c.file,
      line: c.line,
      side: c.side,
      body: c.body,
      ...(!sharedBranch && c.branch ? { branch: c.branch } : {}),
      ...(!sharedWorktreePath && c.worktreePath ? { worktreePath: c.worktreePath } : {}),
      ...(c.replies?.length ? { replies: c.replies } : {}),
      ...(c.resolved ? { resolved: true } : {}),
    })),
    ...(parsed.summary ? { summary: parsed.summary } : {}),
  };
  return `## pidiff: Code Review Comments\n\n\`\`\`json\n${JSON.stringify(review)}\n\`\`\`\n\nPlease address these review comments.`;
}

export interface PidiffRegisterOptions {
  /** Test seams: no test starts, stops or reaches a real server. */
  spawnServerFn?: (port: number, bind: string) => void;
  stopServerFn?: () => Promise<void> | void;
  readLockFn?: () => PidiffLock | null;
  stopOldServerFn?: (projectDir: string) => Promise<void> | void;
  probeHealthFn?: (port: number, host: string) => Promise<boolean>;
  fetchHubPortFn?: (hub: RemoteHubHttpTarget) => Promise<number | null>;
  waitReadyFn?: (port: number, maxWaitSeconds: number) => Promise<boolean>;
  stoppedMarker?: StoppedMarker;
  isGitRepoFn?: (cwd: string) => boolean;
  settingsDebounceMs?: number;
  searchIntervalMs?: number;
}

interface FoundServer {
  port: number;
  /** The bind address of the server, or the host name of the hub's machine. */
  host: string;
  remote: boolean;
}

export function registerPidiff(pi: ExtensionAPI, opts: PidiffRegisterOptions = {}): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  if (shouldSkipOneshotRegister(log)) return;

  const registrationEnv: NodeJS.ProcessEnv = {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
    PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
    PI_PEER_CNAME: process.env.PI_PEER_CNAME,
    PI_PEER_PROJECT: process.env.PI_PEER_PROJECT,
  };
  const projectCwd = process.cwd();
  const getPidiffCwd = (ctx?: any): string => (typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : projectCwd);
  const isPidiffEnabled = (ctx?: any): boolean => Boolean(getSetting(getPidiffCwd(ctx), "pidiff_enable"));
  const wantedAddress = (ctx: any): { port: number; bind: string } => {
    const cwd = getPidiffCwd(ctx);
    return { port: Number(getSetting(cwd, "pidiff_port")), bind: resolvePidiffBind(cwd) };
  };

  const hasGitRepo = opts.isGitRepoFn ?? isGitRepo;
  const probe = opts.probeHealthFn ?? ((port: number, host: string) => checkHealth(port, host, true));
  const readLock = opts.readLockFn ?? readPidiffLock;
  const stopServer = opts.stopServerFn ?? stopPidiffServer;
  const stopOldServer = opts.stopOldServerFn ?? stopOldProjectServer;
  const askHubForPort = opts.fetchHubPortFn ?? ((hub: RemoteHubHttpTarget) => fetchHubPort("pidiffPort", hub));
  const stopped = opts.stoppedMarker ?? stoppedMarkerFile(pidiffStoppedPath());
  const searchIntervalMs = opts.searchIntervalMs ?? SEARCH_INTERVAL_MS;

  let lastCtx: any = null;
  let shuttingDown = false;
  let found: FoundServer | null = null;
  let inGitRepo = false;
  /** Grows with every session, command and changed setting, so that a slower earlier search never wins. */
  let generation = 0;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let diffNotifyTimer: ReturnType<typeof setTimeout> | null = null;

  // ── The server and its link ───────────────────────────────────────

  function serverUrl(server: FoundServer): string {
    return server.remote
      ? `http://${formatHostForUrl(server.host)}:${server.port}`
      : resolveReachableUrl({ bind: server.host, port: server.port }).url;
  }

  function show(ctx: any, server: FoundServer | null): void {
    found = server;
    if (!ctx?.hasUI || !isLiveExtensionCtx(ctx)) return;
    if (!server || !inGitRepo) {
      clearSlotTooltip("pidiff");
      ctx.ui.setStatus("8-diff", undefined);
      return;
    }
    const base = serverUrl(server);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const session = sessionId ? `/?session=${encodeURIComponent(sessionId)}` : "/";
    const url = `${base}${session}${sessionId ? "&" : "?"}worktree=${encodeURIComponent(getPidiffCwd(ctx))}`;
    ctx.ui.setStatus("8-diff", ctx.ui.theme.fg("accent", hyperlink("pi-diff", url)));
    setSlotTooltip("pidiff", (theme, termRows, termCols) => {
      if (!server.remote) {
        // The short address: a QR code holds little.
        return buildDaemonQrTooltip({ service: "pi-diff", port: server.port, bind: server.host, path: session, termRows, termCols, theme });
      }
      const where = `On the machine of the hub (${server.host}:${server.port})`;
      return {
        title: "pi-diff",
        lines: theme ? [theme.fg("accent", base), theme.fg("dim", where)] : [base, where],
        maxWidth: Math.max(24, Math.min(78, Math.max(base.length, where.length) + 4)),
        maxLines: 2,
      };
    });
  }

  const remoteHub = (ctx: any): RemoteHubHttpTarget | null => {
    const url = getRemoteHubConfig(getPidiffCwd(ctx))?.url;
    return url ? resolveRemoteHubHttpTarget(url) : null;
  };

  async function findServer(ctx: any): Promise<FoundServer | null> {
    const wanted = wantedAddress(ctx);
    if (isRemoteHubMode(getPidiffCwd(ctx))) {
      const hub = remoteHub(ctx);
      if (!hub) return null;
      const host = await resolveHubAddress(hub.host);
      const port = (await askHubForPort(hub.secure ? hub : { ...hub, host })) ?? wanted.port;
      return (await probe(port, host)) ? { port, host, remote: true } : null;
    }
    // One server per machine, also when another session started it with other settings from its shell.
    const lock = readLock();
    if (lock && (await probe(lock.port, resolveLocalProbeHost(lock.bind)))) return { port: lock.port, host: lock.bind, remote: false };
    return (await probe(wanted.port, resolveLocalProbeHost(wanted.bind))) ? { port: wanted.port, host: wanted.bind, remote: false } : null;
  }

  function spawnServer(port: number, bind: string): void {
    ensureUiBuilt(import.meta.url, "pidiff-ui", debugLog);
    spawnDaemon({
      serverScript: "pidiff-server.ts",
      logFile: path.join(os.homedir(), ".pi", "pidiff-server.log"),
      env: { PI_PIDIFF_PORT: String(port), PI_PIDIFF_BIND: bind },
      log: debugLog,
    });
  }

  /** A second server of a session that starts at the same time finds the port taken and ends. */
  async function startServer(ctx: any): Promise<FoundServer | null> {
    const { port, bind } = wantedAddress(ctx);
    const old = readLock();
    if (old && (old.port !== port || old.bind !== bind)) await stopServer();
    (opts.spawnServerFn ?? spawnServer)(port, bind);
    const timeout = Number(getSetting(getPidiffCwd(ctx), "pidiff_daemon_startup_timeout_s"));
    const ready = opts.waitReadyFn
      ? await opts.waitReadyFn(port, timeout)
      : await waitForDaemon(port, timeout, debugLog, (p) => probe(p, resolveLocalProbeHost(bind)));
    return ready ? { port, host: bind, remote: false } : null;
  }

  function stopSearch(): void {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = null;
  }

  /** Finds the server, starts it when that is this session's job, and looks again later. */
  async function search(ctx: any, isNewSession = false): Promise<void> {
    stopSearch();
    const mine = ++generation;
    const isCurrent = (): boolean => !shuttingDown && mine === generation && isLiveExtensionCtx(ctx);
    if (!isCurrent() || !hasInteractiveTui(ctx, registrationEnv) || !isPidiffEnabled(ctx)) return;
    let server: FoundServer | null = null;
    try {
      server = await findServer(ctx);
      // The address was changed while no session was there to see it.
      const { port, bind } = wantedAddress(ctx);
      if (isNewSession && server && !server.remote && (server.port !== port || server.host !== bind)) server = null;
      if (!server && isCurrent() && !isRemoteHubMode(getPidiffCwd(ctx)) && !stopped.isSet()) server = await startServer(ctx);
    } catch (error) {
      log.warn("pidiff_search_failed", { error: String(error) });
    }
    if (!isCurrent()) return;
    if (server?.port !== found?.port || server?.host !== found?.host) log.info("pidiff_server_changed", { server });
    show(ctx, server);
    searchTimer = setTimeout(() => void search(ctx), server ? Math.max(searchIntervalMs, WATCH_INTERVAL_MS) : searchIntervalMs);
    searchTimer.unref?.();
  }

  const executeAction = async (
    action: DaemonAction,
    ctx: any,
    actionOpts?: { notifyProgress?: boolean; fromSettings?: boolean },
  ): Promise<DaemonActionResult> => {
    const target = ctx ?? lastCtx;
    const result = (ok: boolean, server: FoundServer | null, text: string, extra: Partial<DaemonActionResult> = {}): DaemonActionResult => ({
      ok, running: Boolean(server), connected: Boolean(server), port: server?.port ?? null, text, ...extra,
    });
    if (action !== "status" && isHeadlessChildSession(registrationEnv)) {
      log.warn("pidiff_action_blocked_in_child", { action });
      return result(false, null, "Peers and subagents cannot start, stop, or restart pidiff.", { abortedByGuard: true });
    }

    if (isRemoteHubMode(getPidiffCwd(target))) {
      const server = await findServer(target);
      const host = remoteHub(target)?.host ?? "the hub";
      const where = server
        ? `pidiff runs on the machine of the hub: ${serverUrl(server)}`
        : `pidiff on the machine of the hub (${host}) does not answer from here. It has to run there, and pi_ws_bind there has to allow other machines.`;
      if (action === "status") return result(true, server, where, { remote: true });
      // One from before this machine used a remote hub.
      if (action === "stop" && readLock()) await stopServer();
      return result(false, server, `${where}\n/pidiff ${action} works only on that machine.`, { remote: true });
    }

    if (action === "status") {
      const server = await findServer(target);
      const off = stopped.isSet() ? " It stays off until /pidiff start." : "";
      return result(true, server, server ? `pidiff is running at ${serverUrl(server)}.` : `pidiff is stopped.${off}`);
    }

    if (actionOpts?.fromSettings && action !== "stop" && stopped.isSet()) {
      return result(true, null, "pidiff stays stopped. /pidiff start uses the new settings.");
    }
    stopSearch();
    const mine = ++generation;
    if (action === "stop") {
      const staysOff = !actionOpts?.fromSettings && stopped.set(true);
      await stopServer();
      show(target, null);
      return result(true, null, `pidiff stopped${staysOff ? " for all sessions of this machine. It stays off until /pidiff start" : ""}.`);
    }
    stopped.set(false);
    // The settings file may have been edited a moment ago.
    clearSettingsCache();
    let server = action === "start" ? await findServer(target) : null;
    if (!server) {
      if (action === "restart") await stopServer();
      server = await startServer(target);
    }
    if (mine === generation && !shuttingDown) {
      show(target, server);
      if (hasInteractiveTui(target, registrationEnv)) {
        searchTimer = setTimeout(() => void search(target), WATCH_INTERVAL_MS);
        searchTimer.unref?.();
      }
    }
    if (server) return result(true, server, `pidiff ${action === "restart" ? "restarted" : "is running"} at ${serverUrl(server)}.`);
    const { port } = wantedAddress(target);
    return result(false, null, `pidiff did not start. Port ${port} may be in use (setting pidiff_port); the log is ~/.pi/pidiff-server.log.`);
  };

  const handleCommand = async (args: string, ctx: any): Promise<void> => {
    const raw = (args || "").trim().toLowerCase();
    const action: DaemonAction =
      raw === "start" || raw === "stop" || raw === "restart" || raw === "status" ? raw : "status";
    const res = await executeAction(action, ctx);
    if (ctx?.hasUI) ctx.ui.notify(res.text, res.ok ? "info" : "error");
  };

  registerDaemonCommand(pi, "pidiff", isPidiffEnabled, "pidiff_enable", handleCommand, executeAction);

  // ── Register peer `diff.*` RPC handlers with `ws-hub` ─────────────

  const peerDiffHandlers = createPeerDiffRpcHandlers(() => {
    const cwd = getPidiffCwd(lastCtx);
    if (!cwd || !hasGitRepo(cwd)) return null;
    const containerName = (registrationEnv.PI_COMS_CONTAINER_NAME || "").trim() || undefined;
    const peerName = (registrationEnv.PI_PEER_CNAME || "").trim() || undefined;
    const peerProject = (registrationEnv.PI_PEER_PROJECT || "").trim() || undefined;
    return {
      cwd,
      containerName,
      peerName,
      peerProject,
      onReview: (parsed) => {
        log.info("review_received_via_ws_hub", { comments: parsed.comments.length });
        const reviewMessage = formatReviewMessage(parsed);
        markHumanRelayedPrompt(reviewMessage, resolveBridgeSessionKey(lastCtx));
        pi.sendUserMessage(reviewMessage, { deliverAs: "followUp" });
      },
    };
  });

  const registerDiffRpcsWithWsHub = () => {
    for (const [method, handler] of Object.entries(peerDiffHandlers)) {
      pi.events?.emit("ws-hub:register-rpc", {
        domain: "diff",
        method,
        handler,
      });
    }
  };

  try {
    registerDiffRpcsWithWsHub();
    pi.events?.on("ws-hub:request-handlers", registerDiffRpcsWithWsHub);
  } catch (err: any) {
    log.debug("pidiff_ws_hub_rpc_register_failed", { error: err?.message ?? String(err) });
  }

  function clearDiffNotifyTimer(): void {
    if (diffNotifyTimer) {
      clearTimeout(diffNotifyTimer);
      diffNotifyTimer = null;
    }
  }

  function emitDiffChanged(ctx?: any): void {
    let cwd = "";
    try {
      const targetCtx = ctx ?? lastCtx;
      cwd = typeof targetCtx?.cwd === "string" && targetCtx.cwd ? targetCtx.cwd : projectCwd;
    } catch {
      return;
    }
    if (!cwd || !hasGitRepo(cwd)) return;
    const branch = getGitBranch(cwd) || undefined;
    pi.events?.emit("ws-hub:emit-event", {
      domain: "diff",
      event: "diff.changed",
      payload: {
        cwd,
        worktrees: [cwd],
        ...(branch ? { branch } : {}),
      },
    });
  }

  function scheduleDiffChanged(ctx?: any): void {
    if (shuttingDown) return;
    clearDiffNotifyTimer();
    diffNotifyTimer = setTimeout(() => {
      diffNotifyTimer = null;
      if (!shuttingDown) emitDiffChanged(ctx);
    }, DIFF_NOTIFY_DEBOUNCE_MS);
    if (typeof diffNotifyTimer.unref === "function") diffNotifyTimer.unref();
  }

  // ── Live settings watcher ─────────────────────────────────────────

  const unsubSettingsWatch = subscribeDaemonSettingsChanged(
    pi,
    new Set(["pi_ws_bind", "pi_ws_port", "pidiff_bind", "pidiff_port", "pidiff_enable"]),
    async ({ keys }) => {
      const ctx = lastCtx;
      if (!ctx || !hasInteractiveTui(ctx, registrationEnv)) return;
      clearSettingsCache();
      const remote = isRemoteHubMode(getPidiffCwd(ctx));
      if (!isPidiffEnabled(ctx)) {
        stopSearch();
        generation++;
        show(ctx, null);
        // Turned off in one project only: the other projects still use the server.
        if (remote || getSetting(os.homedir(), "pidiff_enable")) return;
        await stopServer();
        ctx.ui?.notify?.("pidiff disabled and stopped.", "info");
        return;
      }
      if (remote || (keys.size === 1 && keys.has("pidiff_enable"))) return search(ctx);
      const res = await executeAction("restart", ctx, { fromSettings: true });
      if (ctx.hasUI && isLiveExtensionCtx(ctx)) ctx.ui.notify(res.text, res.ok ? "info" : "warning");
    },
    {
      debounceMs: opts.settingsDebounceMs,
      isDisposed: () => shuttingDown,
      getCtx: () => lastCtx,
      env: registrationEnv,
    },
  );

  // Expose handler to pidash for browser command dispatch
  try {
    if ((globalThis as any).__pidiff_pidash_listener) {
      try {
        (pi.events as { removeListener?: (channel: string, handler: (data: unknown) => void) => void }).removeListener?.(
          "pidash:request-commands",
          (globalThis as any).__pidiff_pidash_listener,
        );
      } catch {}
    }
    const registerWithPidash = () => pi.events.emit("pidash:register-command", { name: "pidiff", handler: handleCommand });
    (globalThis as any).__pidiff_pidash_listener = registerWithPidash;
    registerWithPidash();
    pi.events.on("pidash:request-commands", registerWithPidash);
  } catch {}

  // ── Session lifecycle ─────────────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    clearDiffNotifyTimer();
    lastCtx = ctx;
    inGitRepo = hasGitRepo(ctx.cwd);
    if (!hasInteractiveTui(ctx, registrationEnv)) return;
    void (async () => {
      try {
        await stopOldServer(ctx.cwd);
      } catch (error) {
        log.warn("pidiff_old_server_stop_failed", { error: String(error) });
      }
      await search(ctx, true);
    })();
  });

  pi.on("tool_result", (event: any, ctx) => {
    lastCtx = ctx;
    const toolName = typeof event?.toolName === "string" ? event.toolName.toLowerCase() : "";
    if (MUTATING_DIFF_TOOLS.has(toolName)) {
      scheduleDiffChanged(ctx);
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    lastCtx = ctx;
    emitDiffChanged(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    shuttingDown = true;
    stopSearch();
    clearDiffNotifyTimer();
    unsubSettingsWatch();
    show(ctx, null);
  });
}
