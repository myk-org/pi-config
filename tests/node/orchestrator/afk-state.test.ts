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
  const pi = {
    on(event: string, fn: (...args: any[]) => any) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event)!.push(fn);
    },
    events: {
      emit() {},
      on() {
        return () => {};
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

  it("renders AFK (local) badge and preserves theme receiver on /afk --local", async () => {
    const { pi, fire } = makeFakePi();
    registerAfkState(pi);
    const { ctx, statuses } = makeCtx(new StrictTheme(), "sess-1552-local");

    const res = await fire("input", { text: "/afk --local finish checks", source: "user" }, ctx);

    assert.deepEqual(res, { action: "transform", text: "/afk finish checks" });
    assert.equal(getAfkState(ctx).afkScope, "local");
    assert.deepEqual(statuses, [{ key: "0-afk", value: "\x1b[33mAFK (local)\x1b[0m" }]);
  });
});
