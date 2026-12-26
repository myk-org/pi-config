/**
 * The only owner of the plan limits (Claude, ChatGPT): newest value per account and window, expiry
 * at the reset time, the warning level, and the 5-minute request to `claude` or `codex`.
 *
 * Plans and accounts are never mixed. A session whose account is unknown (CLAUDE_CODE_OAUTH_TOKEN) sees only
 * the values from its own answers. Account keys stay in this module: not in events, `/api` or logs.
 *
 * Zero `@earendil-works/*` or `typebox` runtime imports.
 */

import { childEnvironment, claudeOptions, type Env, findClaude } from "../../extensions/claude-sdk/environment.ts";
import { readPlanUsage } from "../../extensions/claude-sdk/limits.ts";
import { SdkRuntime } from "../../extensions/claude-sdk/runtime.ts";
import { type Connect, connectProcess } from "../../extensions/codex-acp/app-server.ts";
import * as codex from "../../extensions/codex-acp/environment.ts";
import { readCodexUsage } from "../../extensions/codex-acp/limits.ts";
import {
  PLAN_LIMIT_NAMES,
  type PlanLimitName,
  type PlanLimits,
  type PlanLimitWindow,
  type PlanLimitWindows,
  PLAN_NAMES,
  type PlanName,
  type PlanUsage,
  readPlanWindows,
} from "../../extensions/shared/plan-limits.ts";
import { createLogger } from "../../extensions/shared/logger.ts";

const log = createLogger("pi-ws-plan-limits");

export const PLAN_POLL_MS = 5 * 60 * 1000;
const WARNING_PERCENT = 80;
/** Longer timers fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export type PollPlanUsage = (signal: AbortSignal) => Promise<PlanUsage | undefined>;
export type PlanPolls = Partial<Record<PlanName, PollPlanUsage>>;

export interface PlanLimitsOptions {
  /** Called when what a session may show has changed. */
  publish: (sessionId: string, limits: PlanLimits | null) => void;
  polls?: PlanPolls;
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

/** Asks with the ChatGPT login of this machine. */
export async function pollCodexUsage(
  signal: AbortSignal,
  env: Env = process.env,
  find: (env: Env) => string | undefined = codex.findCodex,
  connect: (binary: string, env: Env) => Connect = connectProcess,
): Promise<PlanUsage | undefined> {
  const binary = find(env);
  return binary ? await readCodexUsage(connect(binary, codex.childEnvironment(env)), signal) : undefined;
}

const accountOf = (plan: PlanName, key: string): string => `${plan}:${key}`;

export function createPlanLimits({ publish, polls = {}, now = Date.now }: PlanLimitsOptions) {
  /** Connected sessions whose model uses a plan. `shown` is what was published last. */
  const sessions = new Map<string, { plan: PlanName; account: string; shown: string }>();
  const accounts = new Map<string, Partial<Record<PlanLimitName, PlanLimitWindow & { seenAt: number }>>>();
  const abort = new AbortController();
  let expiryTimer: NodeJS.Timeout | undefined;

  function store(account: string, windows: PlanLimitWindows, seenAt: number): void {
    const known = accounts.get(account) ?? {};
    accounts.set(account, known);
    for (const name of PLAN_LIMIT_NAMES) {
      const window = windows[name];
      if (window && seenAt >= (known[name]?.seenAt ?? -Infinity)) known[name] = { ...window, seenAt };
    }
  }

  function limitsOf({ plan, account }: { plan: PlanName; account: string }): PlanLimits | null {
    const known = accounts.get(account);
    if (!known) return null;
    const limits: PlanLimits = { plan, warning: false };
    for (const name of PLAN_LIMIT_NAMES) {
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
      for (const name of PLAN_LIMIT_NAMES) {
        const window = known[name];
        if (!window) continue;
        if (window.resetsAt <= at) delete known[name];
        else nextReset = Math.min(nextReset, window.resetsAt);
      }
      if (Object.keys(known).length === 0) accounts.delete(account);
    }
    for (const [id, session] of sessions) {
      const limits = limitsOf(session);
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

  /** One request at a time per plan for all its sessions, and none without such a session. */
  function createPoller(plan: PlanName, ask: PollPlanUsage) {
    let timer: NodeJS.Timeout | undefined;
    let polling = false;
    let lastPollAt = -Infinity;

    async function run(): Promise<void> {
      timer = undefined;
      polling = true;
      lastPollAt = now();
      try {
        const usage = await ask(abort.signal);
        if (abort.signal.aborted) return;
        log.debug("plan_usage_polled", { plan, available: usage !== undefined });
        if (!usage) return;
        store(accountOf(plan, usage.account), usage.windows, lastPollAt);
        refresh();
      } catch (error) {
        if (!abort.signal.aborted) log.warn("plan_usage_poll_failed", { plan, error: error instanceof Error ? error.message : String(error) });
      } finally {
        polling = false;
        schedule();
      }
    }

    function schedule(): void {
      if (abort.signal.aborted || polling) return;
      if (![...sessions.values()].some((session) => session.plan === plan)) return stop();
      timer ??= setTimeout(() => void run(), Math.max(0, lastPollAt + PLAN_POLL_MS - now()));
      timer.unref();
    }

    function stop(): void {
      clearTimeout(timer);
      timer = undefined;
    }

    return { schedule, stop };
  }

  const pollers = (Object.keys(polls) as PlanName[]).map((plan) => createPoller(plan, polls[plan]!));
  const schedulePolls = (): void => { for (const poller of pollers) poller.schedule(); };

  function forget(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    // It may come back with another token, and then reports its limits again.
    accounts.delete(accountOf(session.plan, `session:${sessionId}`));
    if (session.shown !== "null") publish(sessionId, null);
    schedulePolls();
  }

  return {
    /** A session tells its model, account and newest limits. The payload comes from a peer and is not trusted. */
    report(sessionId: string, payload: unknown): void {
      const { plan: name, active, account: key, windows: raw, ageMs } = (payload ?? {}) as Record<string, unknown>;
      if (typeof name !== "string" || !Object.hasOwn(PLAN_NAMES, name)) return;
      const plan = name as PlanName;
      const account = accountOf(plan, typeof key === "string" && /^[0-9a-f]{64}$/.test(key) ? key : `session:${sessionId}`);
      const windows = readPlanWindows(raw, ({ percent, resetsAt }) => ({ percent, resetsAt }));
      // An age instead of a time, because the clock of a remote machine can differ.
      if (windows) store(account, windows, now() - (typeof ageMs === "number" && ageMs > 0 ? ageMs : 0));
      if (active === true) sessions.set(sessionId, { plan, account, shown: sessions.get(sessionId)?.shown ?? "null" });
      // Each provider reports for itself, so the other one's "not active" must not end this plan.
      else if (sessions.get(sessionId)?.plan === plan) forget(sessionId);
      refresh();
      schedulePolls();
    },

    /** The session left, or connected anew and will report again. */
    forget,

    get(sessionId: string): PlanLimits | null {
      const session = sessions.get(sessionId);
      return session ? limitsOf(session) : null;
    },

    close(): void {
      abort.abort();
      clearTimeout(expiryTimer);
      for (const poller of pollers) poller.stop();
      sessions.clear();
      accounts.clear();
    },
  };
}
