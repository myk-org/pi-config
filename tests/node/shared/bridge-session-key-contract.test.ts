/**
 * Contract test for cross-extension bridges under `extensions/shared/*-bridge.ts` (#1337).
 *
 * In multi-session hosts such as `pi-sidecar`, concurrent sessions share one Node process.
 * Any mutable per-session bridge stored on `globalThis[Symbol.for(...)]` must key state in
 * a per-session `Map<sessionId, ...>` with per-session cleanup, unless explicitly allowlisted
 * below as a genuinely process-wide singleton.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";

import {
  SESSION_BRIDGE_SYMBOL,
  isComsActive,
  markRecoveryPending,
  notifyMalformedRecoveryAborted,
  onMalformedRecoveryAborted,
  publishTaskStore,
  publishTaskTelemetryActive,
  publishWorkloadSources,
  publishedTaskStore,
  publishedTaskTelemetryActive,
  publishedWorkloadSources,
  registerRecoveryCoordinator,
  resetSessionBridge,
  setComsActive,
  shouldDeferForMalformedRecovery,
} from "../../../extensions/shared/session-bridge.ts";
import {
  createBridgedUi,
} from "../../../extensions/shared/ui-bridge.ts";

describe("extensions/shared/*-bridge.ts runtime multi-session isolation (#1337, #1364)", () => {
  afterEach(() => {
    resetSessionBridge({ all: true });
  });

  it("isolates workload slot per session inside the single globalThis Map", () => {
    const sourcesA = {
      agents: () => [{ id: "a1", agent: "worker", task: "A", status: "running", startedAt: 1 }],
      crons: () => [],
    };
    const sourcesB = {
      agents: () => [{ id: "b1", agent: "worker", task: "B", status: "running", startedAt: 2 }],
      crons: () => [],
    };

    const unregA = publishWorkloadSources(sourcesA, "sess-a");
    publishWorkloadSources(sourcesB, "sess-b");

    assert.ok((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL] instanceof Map);
    assert.equal(publishedWorkloadSources("sess-a")?.agents()[0].id, "a1");
    assert.equal(publishedWorkloadSources("sess-b")?.agents()[0].id, "b1");
    assert.equal(publishedWorkloadSources("sess-unknown"), null);
    assert.equal(publishedWorkloadSources(), null);

    unregA();
    assert.equal(publishedWorkloadSources("sess-a"), null);
    assert.equal(publishedWorkloadSources("sess-b")?.agents()[0].id, "b1");

    resetSessionBridge({ sessionKey: "sess-b", slot: "workload" });
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL], undefined);
  });

  it("isolates taskStore slot per session inside the single globalThis Map", () => {
    const storeA = { id: "store-a" };
    const storeB = { id: "store-b" };
    const callsA: string[] = [];
    const callsB: string[] = [];

    const unregStoreA = publishTaskStore(() => storeA, "sess-a");
    publishTaskStore(() => storeB, "sess-b");
    const unregTelA = publishTaskTelemetryActive((id) => callsA.push(id), "sess-a");
    publishTaskTelemetryActive((id) => callsB.push(id), "sess-b");

    assert.ok((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL] instanceof Map);
    assert.equal(publishedTaskStore("sess-a"), storeA);
    assert.equal(publishedTaskStore("sess-b"), storeB);
    assert.equal(publishedTaskStore("sess-unknown"), null);
    assert.equal(publishedTaskStore(), null);

    publishedTaskTelemetryActive("sess-a")?.("1");
    publishedTaskTelemetryActive("sess-b")?.("2");
    assert.deepEqual(callsA, ["1"]);
    assert.deepEqual(callsB, ["2"]);
    assert.equal(publishedTaskTelemetryActive(), null);

    unregStoreA();
    unregTelA();
    assert.equal(publishedTaskStore("sess-a"), null);
    assert.equal(publishedTaskStore("sess-b"), storeB);
    assert.equal(publishedTaskTelemetryActive("sess-a"), null);
    assert.ok(publishedTaskTelemetryActive("sess-b"));

    resetSessionBridge({ sessionKey: "sess-b", slot: "taskStore" });
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL], undefined);
  });

  it("isolates malformedRecovery slot across concurrent sessions", () => {
    const abortedA: number[] = [];
    const abortedB: number[] = [];
    const unregCoordA = registerRecoveryCoordinator(() => true, "sess-a");
    const unregCoordB = registerRecoveryCoordinator(() => false, "sess-b");
    const unregAbortA = onMalformedRecoveryAborted(() => abortedA.push(1), "sess-a");
    const unregAbortB = onMalformedRecoveryAborted(() => abortedB.push(1), "sess-b");

    assert.ok((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL] instanceof Map);
    markRecoveryPending(true, "sess-a");

    assert.equal(shouldDeferForMalformedRecovery([], "sess-a"), true);
    assert.equal(shouldDeferForMalformedRecovery([], "sess-b"), false);
    assert.equal(shouldDeferForMalformedRecovery(undefined, "sess-a"), true);
    assert.equal(shouldDeferForMalformedRecovery(undefined, "sess-b"), false);

    notifyMalformedRecoveryAborted("sess-a");
    assert.deepEqual(abortedA, [1]);
    assert.deepEqual(abortedB, []);

    unregCoordA();
    unregCoordB();
    unregAbortA();
    unregAbortB();
    markRecoveryPending(false, "sess-a");
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL], undefined);
  });

  it("supports multiple independent recovery coordinators on the same session", () => {
    let firstActive = false;
    let secondActive = true;
    const unregFirst = registerRecoveryCoordinator(() => firstActive, "sess-multi");
    const unregSecond = registerRecoveryCoordinator(() => secondActive, "sess-multi");

    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), true);

    secondActive = false;
    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), false);

    firstActive = true;
    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), true);

    unregFirst();
    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), false);

    secondActive = true;
    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), true);

    unregSecond();
    assert.equal(shouldDeferForMalformedRecovery([], "sess-multi"), false);
  });

  it("clears all four slots for one session via resetSessionBridge without affecting siblings", () => {
    publishTaskStore(() => ({ id: "a" }), "sess-a");
    publishWorkloadSources({ agents: () => [], crons: () => [] }, "sess-a");
    markRecoveryPending(true, "sess-a");
    setComsActive(true, "sess-a");
    setComsActive(true, "sess-b");

    resetSessionBridge({ sessionKey: "sess-a" });
    assert.equal(publishedTaskStore("sess-a"), null);
    assert.equal(publishedWorkloadSources("sess-a"), null);
    assert.equal(shouldDeferForMalformedRecovery(undefined, "sess-a"), false);
    assert.equal(isComsActive("sess-a"), false);
    assert.equal(isComsActive("sess-b"), true);

    resetSessionBridge({ sessionKey: "sess-b" });
    assert.equal((globalThis as Record<symbol, unknown>)[SESSION_BRIDGE_SYMBOL], undefined);
  });

  it("limits resetSessionBridge({ sessionKey: undefined }) to the default session", () => {
    setComsActive(true);
    setComsActive(true, "sess-other");
    publishTaskStore(() => ({ id: "other" }), "sess-other");

    resetSessionBridge({ sessionKey: undefined });
    assert.equal(isComsActive(), false);
    assert.equal(isComsActive("sess-other"), true);
    assert.deepEqual(publishedTaskStore("sess-other"), { id: "other" });
  });

  it("preserves class-instance workload sources during sibling-slot pruning", () => {
    class ClassWorkloadSources {
      agents() {
        return [{ id: "c1", agent: "worker", task: "C", status: "running", startedAt: 1 }];
      }
      crons() {
        return [];
      }
    }

    const sources = new ClassWorkloadSources();
    publishWorkloadSources(sources, "sess-class");
    setComsActive(true, "sess-class");
    setComsActive(false, "sess-class");

    assert.equal(publishedWorkloadSources("sess-class")?.agents()[0].id, "c1");
  });

  it("ui-bridge isolates responses across concurrent session event buses", async () => {
    const makeSessionPi = () => {
      const bus = new EventEmitter();
      const emitted: Array<{ channel: string; payload: any }> = [];
      return {
        bus,
        emitted,
        pi: {
          events: {
            on(channel: string, fn: (data: unknown) => void) {
              bus.on(channel, fn);
              return () => bus.off(channel, fn);
            },
            emit(channel: string, data?: unknown) {
              emitted.push({ channel, payload: data });
              bus.emit(channel, data);
            },
          },
        } as any,
      };
    };

    const sessA = makeSessionPi();
    const sessB = makeSessionPi();
    const uiA = createBridgedUi(sessA.pi);
    const uiB = createBridgedUi(sessB.pi);

    const makeCustomCtx = () => ({
      hasUI: true,
      ui: {
        custom: (factory: any) =>
          new Promise((resolve) => {
            factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_c: string, s: string) => s }, {}, resolve);
          }),
      },
    });

    const pA = uiA.select(makeCustomCtx(), "Pick A", ["alpha", "beta"]);
    const pB = uiB.select(makeCustomCtx(), "Pick B", ["one", "two"]);

    const reqA = sessA.emitted.find((e) => e.channel === "pidash:ui-request")?.payload;
    const reqB = sessB.emitted.find((e) => e.channel === "pidash:ui-request")?.payload;
    assert.ok(reqA && reqB);

    // Cross-session emission on B's bus with A's request id must not resolve A.
    sessB.bus.emit("pidash:ui-response", { id: reqA.id, value: "alpha" });
    sessB.bus.emit("pidash:ui-response", { id: reqB.id, value: "two" });
    sessA.bus.emit("pidash:ui-response", { id: reqA.id, value: "beta" });

    assert.equal(await pA, "beta");
    assert.equal(await pB, "two");
  });
});
