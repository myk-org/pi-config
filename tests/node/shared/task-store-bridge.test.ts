/**
 * The pitasks store bridge (issue #1016).
 *
 * The bug this guards: a reader snapshotted `taskStore` at import time and got
 * `undefined` forever, so task-id validation silently never ran. The bridge publishes a
 * getter over the live binding instead — and it must be published by the owning
 * extension, not by module-load code that a duplicate import would trigger.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_BRIDGE_SESSION_KEY,
  publishedTaskStore,
  publishedTaskTelemetryActive,
  publishTaskStore,
  publishTaskTelemetryActive,
  resetSessionBridge,
  resolveBridgeSessionKey,
} from "../../../extensions/shared/session-bridge.ts";

const clear = (): void => {
  resetSessionBridge({ all: true });
};

describe("task store bridge", () => {
  beforeEach(clear);

  it("reads the live binding, so a store swap needs no republish", () => {
    let store: unknown = { id: "first" };
    publishTaskStore(() => store);
    assert.deepEqual(publishedTaskStore(), { id: "first" });

    store = { id: "second" };
    assert.deepEqual(publishedTaskStore(), { id: "second" }, "the getter must follow the binding");
  });

  it("never substitutes a sole default or named entry for a mismatched session key", () => {
    publishTaskStore(() => ({ id: "default" }));
    assert.equal(publishedTaskStore("sess-explicit"), null);

    resetSessionBridge({ slot: "taskStore" });
    publishTaskStore(() => ({ id: "only" }), "sess-only");
    assert.equal(publishedTaskStore(), null);
    assert.equal(publishedTaskStore("sess-other"), null);

    publishTaskTelemetryActive(() => {});
    assert.equal(publishedTaskTelemetryActive("sess-explicit"), null);

    resetSessionBridge({ slot: "taskStore" });
    publishTaskTelemetryActive(() => {}, "sess-only");
    assert.equal(publishedTaskTelemetryActive(), null);
    assert.equal(publishedTaskTelemetryActive("sess-other"), null);
  });

  it("ignores a stale task-store unregister handle after republishing", () => {
    const storeA = { id: "a" };
    const storeA2 = { id: "a2" };
    const unregA = publishTaskStore(() => storeA, "sess-a");
    publishTaskStore(() => storeA2, "sess-a");
    unregA();
    assert.equal(publishedTaskStore("sess-a"), storeA2);
  });

  it("falls back to DEFAULT_BRIDGE_SESSION_KEY when ExtensionContext lacks a usable session ID", () => {
    assert.equal(resolveBridgeSessionKey(undefined), DEFAULT_BRIDGE_SESSION_KEY);
    assert.equal(resolveBridgeSessionKey({}), DEFAULT_BRIDGE_SESSION_KEY);
    assert.equal(resolveBridgeSessionKey({ sessionManager: { getSessionId: () => "   " } }), DEFAULT_BRIDGE_SESSION_KEY);
    assert.equal(resolveBridgeSessionKey({ sessionManager: { getSessionId: () => 42 } }), DEFAULT_BRIDGE_SESSION_KEY);
    assert.equal(
      resolveBridgeSessionKey({
        sessionManager: {
          getSessionId: () => {
            throw new Error("boom");
          },
        },
      }),
      DEFAULT_BRIDGE_SESSION_KEY,
    );
  });
});
