/**
 * The only owner of the Claude plan limits: newest value per account and window, expiry at the
 * reset time, the warning level, and the 5-minute request to Claude.
 *
 * Accounts are never mixed. A session whose account is unknown (CLAUDE_CODE_OAUTH_TOKEN) sees only
 * the values from its own answers. Account keys stay in this module: not in events, `/api` or logs.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import { childEnvironment, claudeOptions, type Env, findClaude } from "../../extensions/claude-sdk/environment.ts";
import { type PlanUsage, readPlanUsage } from "../../extensions/claude-sdk/limits.ts";
import { SdkRuntime } from "../../extensions/claude-sdk/runtime.ts";
import {
  CLAUDE_LIMIT_NAMES,
  type ClaudeLimitName,
  type ClaudeLimits,
  type ClaudeLimitWindow,
  type ClaudeLimitWindows,
  readClaudeWindows,
} from "../../extensions/shared/claude-limits.ts";
import { createLogger } from "../../extensions/shared/logger.ts";

const log = createLogger("pi-ws-claude-limits");

export const CLAUDE_POLL_MS = 5 * 60 * 1000;
const WARNING_PERCENT = 80;
/** Longer timers fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type PollClaudeUsage = (signal: AbortSignal) => Promise<PlanUsage | undefined>;

export interface ClaudeLimitsOptions {
  /** Called when what a session may show has changed. */
  publish: (sessionId: string, limits: ClaudeLimits | null) => void;
  poll?: PollClaudeUsage;
  now?: () => number;
}

/** Asks with the normal Claude login of this machine. The SDK is never downloaded here. */
export async function pollClaudeUsage(
  signal: AbortSignal,
  env: Env = process.env,
  sdk: Pick<SdkRuntime, "installed" | "load"> = new SdkRuntime(),
  find: (env: Env) => string | undefined = findClaude,
): Promise<PlanUsage | undefined> {
  const binary = find(env);
  if (!binary || !sdk.installed()) return undefined;
  const { query } = await sdk.load();
  // With the token set, Claude does not report the limits.
  const { CLAUDE_CODE_OAUTH_TOKEN: _token, ...login } = childEnvironment(env);
  return await readPlanUsage(query, claudeOptions(binary, login), signal);
}

export function createClaudeLimits({ publish, poll, now = Date.now }: ClaudeLimitsOptions) {
  /** Connected sessions with a claude-sdk model. `shown` is what was published last. */
  const sessions = new Map<string, { account: string; shown: string }>();
  const accounts = new Map<string, Partial<Record<ClaudeLimitName, ClaudeLimitWindow & { seenAt: number }>>>();
  const abort = new AbortController();
  let expiryTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let polling = false;
  let lastPollAt = -Infinity;

  function store(account: string, windows: ClaudeLimitWindows, seenAt: number): void {
    const known = accounts.get(account) ?? {};
    accounts.set(account, known);
    for (const name of CLAUDE_LIMIT_NAMES) {
      const window = windows[name];
      if (window && seenAt >= (known[name]?.seenAt ?? -Infinity)) known[name] = { ...window, seenAt };
    }
  }

  function limitsOf(account: string): ClaudeLimits | null {
    const known = accounts.get(account);
    if (!known) return null;
    const limits: ClaudeLimits = { warning: false };
    for (const name of CLAUDE_LIMIT_NAMES) {
      const window = known[name];
      if (!window) continue;
      limits[name] = { percent: window.percent, resetsAt: window.resetsAt };
      if (window.percent >= WARNING_PERCENT) limits.warning = true;
    }
    return limits;
  }

  /** Drops windows that were reset, tells the sessions, and wakes up at the next reset. */
  function refresh(): void {
    const at = now();
    let nextReset = Infinity;
    for (const [account, known] of accounts) {
      for (const name of CLAUDE_LIMIT_NAMES) {
        const window = known[name];
        if (!window) continue;
        if (window.resetsAt <= at) delete known[name];
        else nextReset = Math.min(nextReset, window.resetsAt);
      }
      if (Object.keys(known).length === 0) accounts.delete(account);
    }
    for (const [id, session] of sessions) {
      const limits = limitsOf(session.account);
      const text = JSON.stringify(limits);
      if (text === session.shown) continue;
      session.shown = text;
      publish(id, limits);
    }
    clearTimeout(expiryTimer);
    if (nextReset === Infinity) return;
    expiryTimer = setTimeout(refresh, Math.min(nextReset - at, MAX_TIMER_MS));
    expiryTimer.unref();
  }

  /** One request at a time for all sessions, and none without a claude-sdk session. */
  function schedulePoll(): void {
    if (!poll || abort.signal.aborted || polling) return;
    if (sessions.size === 0) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
      return;
    }
    pollTimer ??= setTimeout(() => void runPoll(poll), Math.max(0, lastPollAt + CLAUDE_POLL_MS - now()));
    pollTimer.unref();
  }

  async function runPoll(ask: PollClaudeUsage): Promise<void> {
    pollTimer = undefined;
    polling = true;
    lastPollAt = now();
    try {
      const usage = await ask(abort.signal);
      if (abort.signal.aborted) return;
      log.debug("claude_usage_polled", { available: usage !== undefined });
      if (!usage) return;
      store(usage.account, usage.windows, lastPollAt);
      refresh();
    } catch (error) {
      if (!abort.signal.aborted) log.warn("claude_usage_poll_failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      polling = false;
      schedulePoll();
    }
  }

  function forget(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    // It may come back with another token, and then reports its limits again.
    accounts.delete(`session:${sessionId}`);
    if (session.shown !== "null") publish(sessionId, null);
    schedulePoll();
  }

  return {
    /** A session tells its model, account and newest limits. The payload comes from a peer and is not trusted. */
    report(sessionId: string, payload: unknown): void {
      const { active, account: key, windows: raw, ageMs } = (payload ?? {}) as Record<string, unknown>;
      const account = typeof key === "string" && /^[0-9a-f]{64}$/.test(key) ? key : `session:${sessionId}`;
      const windows = readClaudeWindows(raw, ({ percent, resetsAt }) => ({ percent, resetsAt }));
      // An age instead of a time, because the clock of a remote machine can differ.
      if (windows) store(account, windows, now() - (typeof ageMs === "number" && ageMs > 0 ? ageMs : 0));
      if (active === true) sessions.set(sessionId, { account, shown: sessions.get(sessionId)?.shown ?? "null" });
      else forget(sessionId);
      refresh();
      schedulePoll();
    },

    /** The session left, or connected anew and will report again. */
    forget,

    get(sessionId: string): ClaudeLimits | null {
      const session = sessions.get(sessionId);
      return session ? limitsOf(session.account) : null;
    },

    close(): void {
      abort.abort();
      clearTimeout(expiryTimer);
      clearTimeout(pollTimer);
      sessions.clear();
      accounts.clear();
    },
  };
}
