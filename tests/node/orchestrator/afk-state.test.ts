/**
 * #1552 — Regression tests verifying `renderAfkBadge()` preserves the `theme`
 * `this` receiver when calling `Theme.prototype.fg` (prevents `Cannot read
 * properties of undefined (reading 'tokenAnsi')` against real Pi `Theme` instances).
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  activateAfk,
  deactivateAfk,
  getAfkState,
  isAfkActive,
  registerAfkState,
  resetAllAfkStates,
} from "../../../extensions/orchestrator/afk-state.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ambientAfkFile = process.env.PI_AFK_FILE;

class StrictTheme {
  readonly tokenAnsi: Record<string, string>;

  constructor(tokenAnsi: Record<string, string> = { warning: "\x1b[33m" }) {
    this.tokenAnsi = tokenAnsi;
  }

  fg(color: string, text: string): string {
    const prefix = this.tokenAnsi[color] ?? "";
    return `${prefix}${text}\x1b[0m`;
  }
}

function makeFakePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const busHandlers = new Map<string, Array<(data: any) => void>>();
  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    events: {
      emit(event: string, data?: any) {
        for (const fn of busHandlers.get(event) ?? []) fn(data);
      },
      on(event: string, fn: (data: any) => void) {
        if (!busHandlers.has(event)) busHandlers.set(event, []);
        busHandlers.get(event)!.push(fn);
        return () => {
          const list = busHandlers.get(event);
          if (!list) return;
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
    },
  };

  async function fire(event: string, payload: any, ctx: any) {
    let last: any;
    for (const fn of handlers.get(event) ?? []) {
      const res = await fn(payload, ctx);
      if (res !== undefined) last = res;
    }
    return last;
  }

  return { pi: pi as any, fire };
}

function makeCtx(theme: unknown, sessionId = "sess-1552") {
  const statuses: Array<{ key: string; value: string | undefined }> = [];
  const ctx: any = {
    cwd: process.cwd(),
    hasUI: true,
    mode: "tui",
    sessionManager: {
      getSessionId: () => sessionId,
    },
    ui: {
      theme,
      setStatus: (key: string, value: string | undefined) => {
        statuses.push({ key, value });
      },
      notify: () => {},
    },
  };
  return { ctx, statuses };
}

beforeEach(() => {
  process.env.PI_AFK_FILE = join(makeTempDir("afk-state-test-"), "afk.json");
  resetAllAfkStates();
});

afterEach(() => {
  resetAllAfkStates();
  if (ambientAfkFile === undefined) delete process.env.PI_AFK_FILE;
  else process.env.PI_AFK_FILE = ambientAfkFile;
});

describe("renderAfkBadge theme receiver (#1552)", () => {
  it("preserves theme receiver on /afk input activation", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx, statuses } = makeCtx(new StrictTheme());

    await fire("input", { text: "/afk", source: "user" }, ctx);

    assert.equal(isAfkActive(ctx), true);
    assert.deepEqual(statuses, [{ key: "0-afk", value: "\x1b[33mAFK\x1b[0m" }]);
  });

  it("preserves theme receiver on before_agent_start badge restoration", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx: activateCtx } = makeCtx(undefined, "sess-1552-before");
    activateAfk(pi, activateCtx, "auto", 5);

    const { ctx, statuses } = makeCtx(new StrictTheme({ warning: "\x1b[93m" }), "sess-1552-before");
    await fire("before_agent_start", { prompt: "continue work" }, ctx);

    assert.deepEqual(statuses, [{ key: "0-afk", value: "\x1b[93mAFK\x1b[0m" }]);
  });

  it("preserves theme receiver on reload session_start badge restoration", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx: activateCtx } = makeCtx(undefined, "sess-1552-reload");
    activateAfk(pi, activateCtx, "manual");

    const { ctx, statuses } = makeCtx(new StrictTheme({ warning: "\x1b[33m" }), "sess-1552-reload");
    await fire("session_start", { reason: "reload" }, ctx);

    assert.deepEqual(statuses, [{ key: "0-afk", value: "\x1b[33mAFK\x1b[0m" }]);
  });

  it("falls back to plain AFK when theme.fg is unavailable", () => {
    const { pi } = makeFakePi();
    const { ctx, statuses } = makeCtx(undefined);

    activateAfk(pi, ctx, "manual");

    assert.deepEqual(statuses, [{ key: "0-afk", value: "AFK" }]);
  });

  it("preserves theme receiver for AFK (local) badge on /afk --local", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx, statuses } = makeCtx(new StrictTheme(), "sess-1552-local");

    await fire("input", { text: "/afk --local finish checks", source: "user" }, ctx);

    assert.deepEqual(statuses, [{ key: "0-afk", value: "\x1b[33mAFK (local)\x1b[0m" }]);
  });

  it("toggles global AFK on and off via pidash:set-afk event (#1826)", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx } = makeCtx(new StrictTheme(), "sess-1826-discord-afk");
    await fire("session_start", { reason: "startup" }, ctx);

    pi.events.emit("pidash:set-afk", { action: "on" });
    assert.equal(getAfkState(ctx).afkActive, true);
    assert.equal(getAfkState(ctx).afkScope, "global");

    pi.events.emit("pidash:set-afk", { action: "off" });
    assert.equal(getAfkState(ctx).afkActive, false);
  });

  it("ignores pidash:set-afk when no live session ctx is attached (#1826)", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx } = makeCtx(new StrictTheme(), "sess-1826-no-ctx");

    // Before session_start (reg.ctx is null): must not activate global AFK.
    pi.events.emit("pidash:set-afk", { action: "on" });
    assert.equal(getAfkState(ctx).afkActive, false);

    // After session_shutdown clears reg.ctx: must not clear global AFK.
    await fire("session_start", { reason: "startup" }, ctx);
    pi.events.emit("pidash:set-afk", { action: "on" });
    assert.equal(getAfkState(ctx).afkActive, true);
    await fire("session_shutdown", { reason: "exit" }, ctx);
    pi.events.emit("pidash:set-afk", { action: "off" });
    assert.equal(getAfkState(ctx).afkActive, true);
  });

  it("reconciles pidash:set-afk on without writing a second global episode or false return notice (#1826)", async () => {
    const { pi: piA, fire: fireA } = makeFakePi();
    const { pi: piB, fire: fireB } = makeFakePi();
    registerAfkState(piA);
    registerAfkState(piB);
    const { ctx: ctxA } = makeCtx(new StrictTheme(), "sess-1826-a");
    const { ctx: ctxB } = makeCtx(new StrictTheme(), "sess-1826-b");
    await fireA("session_start", { reason: "startup" }, ctxA);
    await fireB("session_start", { reason: "startup" }, ctxB);

    // Simulate Discord writing global AFK presence first, and sibling session B observing it.
    const first = activateAfk(piA, ctxA, "manual", undefined, { scope: "global" });
    const observedB = getAfkState(ctxB);
    assert.equal(observedB.afkActive, true);
    assert.equal(observedB.afkActivatedAt, first.afkActivatedAt);

    // Now session A receives pidash:set-afk { action: "on" }: must keep the same activatedAt
    // and must NOT queue a return-revocation notice in sibling session B.
    piA.events.emit("pidash:set-afk", { action: "on" });
    assert.equal(getAfkState(ctxA).afkActivatedAt, first.afkActivatedAt);
    const beforeStartB = await fireB("before_agent_start", { prompt: "continue" }, ctxB);
    assert.notEqual(beforeStartB?.message?.customType, "afk-return-revocation");
  });

  it("ignores delayed pidash:set-afk off after a newer global AFK episode started (#1826)", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx } = makeCtx(new StrictTheme(), "sess-1826-stale-off");
    await fire("session_start", { reason: "startup" }, ctx);

    // A newer global AFK episode is active at T2.
    const newer = activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
    const staleOffAt = (newer.afkActivatedAt ?? Date.now()) - 500;

    // Delayed off command from earlier T1 arrives — must NOT clear the newer T2 episode.
    pi.events.emit("pidash:set-afk", { action: "off", eventAt: staleOffAt });
    const after = getAfkState(ctx);
    assert.equal(after.afkActive, true);
    assert.equal(after.afkScope, "global");
    assert.equal(after.afkActivatedAt, newer.afkActivatedAt);
  });

  it("ignores delayed pidash:set-afk on after global AFK was already cleared (#1826)", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx } = makeCtx(new StrictTheme(), "sess-1826-stale-on");
    await fire("session_start", { reason: "startup" }, ctx);

    // Global AFK was enabled at T1, then cleared before the delayed WS notification arrived.
    const earlier = activateAfk(pi, ctx, "manual", undefined, { scope: "global" });
    deactivateAfk(pi, ctx, "user_input", { clearGlobal: true });
    assert.equal(getAfkState(ctx).afkActive, false);

    // Delayed on notification from T1 arrives — must NOT restore AFK.
    pi.events.emit("pidash:set-afk", { action: "on", eventAt: earlier.afkActivatedAt });
    assert.equal(getAfkState(ctx).afkActive, false);
  });
});
