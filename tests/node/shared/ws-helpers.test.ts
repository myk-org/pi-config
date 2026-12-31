/**
 * Direct unit tests for shared UI WebSocket send and reconnect lifecycle helpers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  clearWsReconnect,
  handleWsClose,
  queueWsReconnect,
  scheduleWsReconnect,
  wsEffectCleanup,
  type WsTimerRef,
} from "../../../extensions/shared/ui/ws-helpers.ts";
import type { Logger } from "../../../extensions/shared/ui/create-logger.ts";

function fakeLogger(): { logger: Logger; entries: Array<{ level: string; args: unknown[] }> } {
  const entries: Array<{ level: string; args: unknown[] }> = [];
  const push = (level: string) => (...args: unknown[]) => entries.push({ level, args });
  return {
    entries,
    logger: {
      debug: push("debug"),
      info: push("info"),
      warn: push("warn"),
      error: push("error"),
      isDebugEnabled: () => true,
    },
  };
}

describe("ws-helpers", () => {
  it("handleWsClose skips reconnect on teardown and invokes reconnect on unexpected close", () => {
    const { logger } = fakeLogger();
    let reconnects = 0;
    assert.equal(handleWsClose(true, () => { reconnects++; }, logger), false);
    assert.equal(reconnects, 0);
    assert.equal(handleWsClose(false, () => { reconnects++; }, logger), true);
    assert.equal(reconnects, 1);
  });

  it("scheduleWsReconnect, queueWsReconnect, clearWsReconnect, and wsEffectCleanup manage timers cleanly", async () => {
    const { logger } = fakeLogger();
    const tearingDown = { current: false };
    const timer: WsTimerRef = { current: null };
    let connects = 0;

    scheduleWsReconnect(tearingDown, timer, () => { connects++; }, 30, logger);
    assert.notEqual(timer.current, null);
    clearWsReconnect(timer, logger);
    assert.equal(timer.current, null);

    queueWsReconnect(tearingDown, timer, () => { connects++; }, 10, logger);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(connects, 1);

    let closed = false;
    queueWsReconnect(tearingDown, timer, () => { connects++; }, 30, logger);
    wsEffectCleanup(tearingDown, { close: () => { closed = true; } }, timer, logger);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(closed, true);
    assert.equal(tearingDown.current, true);
    assert.equal(connects, 1);
  });
});
