/**
 * Unit and HTTP-handler tests for optional `request_id` prompt deduplication (#1397).
 *
 * Drives `SessionStore` through `InMemoryProviderRuntime` and `createRequestHandler`
 * in-process via `invoke()` — no sockets, no temp dirs, no timers.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_REQUEST_CACHE_ENTRIES,
  MAX_REQUEST_ID_LENGTH,
  SessionStore,
  isValidRequestId,
  type PromptResult,
} from "../../src/sessions.js";
import { createRequestHandler } from "../../src/request-handler.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";
import { invoke } from "./helpers/invoke-handler.js";

type Emit = (event: unknown) => void;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type PromptHandler = (
  message: string,
  emit: Emit,
  callIndex: number,
  sessionId: string,
) => Promise<void> | void;

type AbortHandler = (sessionId: string) => Promise<void> | void;

function emitStandardReply(emit: Emit, text: string, inputTokens = 10, outputTokens = 5): void {
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  emit({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text }],
        usage: {
          input: inputTokens,
          output: outputTokens,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { total: 0.01 },
        },
        stopReason: "end_turn",
      },
    ],
  });
}

/** A first prompt attempt that fails without throwing: text_delta, then a terminal failed turn. */
function emitFailedTurn(emit: Emit, stopReason: "error" | "aborted", errorMessage?: string, errorEvent?: string): void {
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial output" } });
  if (errorEvent) emit({ type: "error", error: { message: errorEvent } });
  emit({
    type: "agent_end",
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "partial output" }],
        usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
      },
    ],
  });
}

function createTestFixture(onPrompt?: PromptHandler, onAbort?: AbortHandler) {
  let promptCalls = 0;

  const runtime = new InMemoryProviderRuntime({
    ready: true,
    allowAnyModel: true,
    sessionFactory: ({ sessionId }) => {
      let emit: Emit = () => {};
      return {
        subscribe: (cb: Emit) => {
          emit = cb;
          return () => {
            emit = () => {};
          };
        },
        prompt: async (message: string) => {
          promptCalls += 1;
          const callIndex = promptCalls;
          if (onPrompt) {
            await onPrompt(message, emit, callIndex, sessionId);
          } else {
            emitStandardReply(emit, `reply-${callIndex}:${message}`);
          }
        },
        dispose: () => {},
        abort: async () => {
          if (onAbort) {
            await onAbort(sessionId);
          }
        },
      };
    },
  });

  const store = new SessionStore({ runtime });
  // Ensure recording stays disabled regardless of host environment (no filesystem I/O).
  store.setRecordingOverride(false);

  const handler = createRequestHandler({
    store,
    isDraining: () => false,
    getTrustBindHost: () => "127.0.0.1",
    beginRequest: () => {},
    endRequest: () => {},
  });

  const createSession = () =>
    store.create({
      provider: "test",
      model: "test",
      systemPrompt: "prompt-dedup test",
      cwd: "/tmp",
    });

  return {
    store,
    runtime,
    handler,
    createSession,
    getPromptCalls: () => promptCalls,
  };
}

describe("isValidRequestId (#1397)", () => {
  it("accepts non-empty strings up to MAX_REQUEST_ID_LENGTH and rejects everything else", () => {
    assert.equal(MAX_REQUEST_ID_LENGTH, 256);
    assert.equal(isValidRequestId("a"), true);
    assert.equal(isValidRequestId("req-123_abc"), true);
    assert.equal(isValidRequestId("a".repeat(256)), true);

    const invalidValues: unknown[] = [
      "",
      "   \t\n",
      "a".repeat(257),
      null,
      undefined,
      0,
      123,
      true,
      false,
      {},
      [],
    ];
    for (const value of invalidValues) {
      assert.equal(
        isValidRequestId(value),
        false,
        `expected isValidRequestId(${JSON.stringify(value)}) to be false`,
      );
    }
  });
});

describe("SessionStore prompt deduplication (#1397)", () => {
  it("coalesces concurrent in-flight requests with the same request_id and message", async () => {
    const entered = createDeferred();
    const gate = createDeferred();

    const fixture = createTestFixture(async (message, emit, callIndex) => {
      entered.resolve();
      await gate.promise;
      emitStandardReply(emit, `reply-${callIndex}:${message}`, 42, 17);
    });

    const id = await fixture.createSession();

    const p1 = fixture.store.prompt(id, "hello", "req-1");
    await entered.promise;
    const p2 = fixture.store.prompt(id, "hello", "req-1");
    const p3 = fixture.store.prompt(id, "hello", "req-1");

    gate.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    assert.equal(fixture.getPromptCalls(), 1);
    assert.deepEqual(r1, r2);
    assert.deepEqual(r2, r3);
    assert.equal(r1.text, "reply-1:hello");
    assert.equal(r1.usage.input_tokens, 42);
    assert.equal(r1.usage.output_tokens, 17);
    assert.equal(r1.replayed, undefined);
    assert.equal(r2.replayed, undefined);
    assert.equal(r3.replayed, undefined);
  });

  it("replays completed request_id immediately with 0 extra model calls, even while another turn is in-flight", async () => {
    const enteredSecond = createDeferred();
    const releaseSecond = createDeferred();

    const fixture = createTestFixture(async (message, emit, callIndex) => {
      if (callIndex === 2) {
        enteredSecond.resolve();
        await releaseSecond.promise;
      }
      emitStandardReply(emit, `reply-${callIndex}:${message}`);
    });

    const id = await fixture.createSession();

    const first = await fixture.store.prompt(id, "hello", "req-1");
    assert.equal(fixture.getPromptCalls(), 1);
    assert.equal(first.replayed, undefined);

    const replayIdle = await fixture.store.prompt(id, "hello", "req-1");
    assert.deepEqual(replayIdle, { ...first, replayed: true });
    assert.equal(fixture.getPromptCalls(), 1);

    // Start req-2 and keep it in-flight.
    const inFlightReq2 = fixture.store.prompt(id, "second", "req-2");
    await enteredSecond.promise;

    // Replaying req-1 must resolve immediately without waiting for req-2.
    const replayWhileBusy = await fixture.store.prompt(id, "hello", "req-1");
    assert.deepEqual(replayWhileBusy, { ...first, replayed: true });
    assert.equal(fixture.getPromptCalls(), 2);

    releaseSecond.resolve();
    const second = await inFlightReq2;
    assert.equal(second.text, "reply-2:second");
    assert.equal(fixture.getPromptCalls(), 2);
  });

  it("rejects mismatched message for an existing request_id with 409 while in-flight and after completion without overwriting or promoting LRU", async () => {
    const entered = createDeferred();
    const gate = createDeferred();

    const fixture = createTestFixture(async (message, emit, callIndex) => {
      if (callIndex === 1) {
        entered.resolve();
        await gate.promise;
      }
      emitStandardReply(emit, `reply-${callIndex}:${message}`);
    });

    const id = await fixture.createSession();

    // 1. Conflict while in-flight.
    const inFlight = fixture.store.prompt(id, "msg-0", "req-0");
    await entered.promise;

    await assert.rejects(
      () => fixture.store.prompt(id, "wrong-while-in-flight", "req-0"),
      (err: any) => err?.statusCode === 409 && /different message/i.test(String(err?.message)),
    );

    gate.resolve();
    const first = await inFlight;
    assert.equal(first.text, "reply-1:msg-0");
    assert.equal(fixture.getPromptCalls(), 1);

    // 2. Conflict after completion does not overwrite cached result.
    await assert.rejects(
      () => fixture.store.prompt(id, "wrong-after-complete", "req-0"),
      (err: any) => err?.statusCode === 409 && /different message/i.test(String(err?.message)),
    );

    const replay = await fixture.store.prompt(id, "msg-0", "req-0");
    assert.deepEqual(replay, { ...first, replayed: true });
    assert.equal(fixture.getPromptCalls(), 1);

    // 3. Conflict after completion does NOT promote LRU:
    // Fill remaining slots (req-1 .. req-63) so req-0 is the oldest (LRU) entry.
    for (let i = 1; i < MAX_REQUEST_CACHE_ENTRIES; i++) {
      await fixture.store.prompt(id, `msg-${i}`, `req-${i}`);
    }
    assert.equal(fixture.getPromptCalls(), MAX_REQUEST_CACHE_ENTRIES);

    // Conflicting call against req-0 must 409 and leave req-0 as LRU.
    await assert.rejects(
      () => fixture.store.prompt(id, "mismatch-no-promote", "req-0"),
      (err: any) => err?.statusCode === 409,
    );

    // Inserting req-64 must therefore evict req-0 (not req-1).
    await fixture.store.prompt(id, "msg-64", "req-64");
    assert.equal(fixture.getPromptCalls(), MAX_REQUEST_CACHE_ENTRIES + 1);

    // req-1 must still be cached (0 extra calls).
    await fixture.store.prompt(id, "msg-1", "req-1");
    assert.equal(fixture.getPromptCalls(), MAX_REQUEST_CACHE_ENTRIES + 1);

    // req-0 was evicted, so calling it again runs the model (+1 call).
    const reExecuted = await fixture.store.prompt(id, "msg-0", "req-0");
    assert.equal(fixture.getPromptCalls(), MAX_REQUEST_CACHE_ENTRIES + 2);
    assert.equal(reExecuted.text, `reply-${MAX_REQUEST_CACHE_ENTRIES + 2}:msg-0`);
  });

  it("rejects a different request_id while session is busy with 409 and does not pollute requestCache", async () => {
    const entered = createDeferred();
    const gate = createDeferred();

    const fixture = createTestFixture(async (message, emit, callIndex) => {
      if (callIndex === 1) {
        entered.resolve();
        await gate.promise;
      }
      emitStandardReply(emit, `reply-${callIndex}:${message}`);
    });

    const id = await fixture.createSession();

    const firstPromise = fixture.store.prompt(id, "first", "req-1");
    await entered.promise;

    await assert.rejects(
      () => fixture.store.prompt(id, "second", "req-2"),
      (err: any) => err?.statusCode === 409 && /busy/i.test(String(err?.message)),
    );
    await assert.rejects(
      () => fixture.store.prompt(id, "third-attempt-1", "req-3"),
      (err: any) => err?.statusCode === 409 && /busy/i.test(String(err?.message)),
    );

    gate.resolve();
    const first = await firstPromise;
    assert.equal(first.text, "reply-1:first");

    // req-2 was never cached, so it executes cleanly once the session is free.
    const second = await fixture.store.prompt(id, "second", "req-2");
    assert.equal(second.text, "reply-2:second");
    assert.equal(fixture.getPromptCalls(), 2);

    // req-3 was never cached either, so even a different message succeeds without 409 conflict.
    const third = await fixture.store.prompt(id, "third-attempt-2", "req-3");
    assert.equal(third.text, "reply-3:third-attempt-2");
    assert.equal(fixture.getPromptCalls(), 3);
  });

  it("evicts entry on rejected prompt so initial and coalesced callers reject and a retry succeeds and caches", async () => {
    const entered = createDeferred();
    const gate = createDeferred();

    const fixture = createTestFixture(async (message, emit, callIndex) => {
      if (callIndex === 1) {
        entered.resolve();
        await gate.promise;
        throw new Error("upstream boom");
      }
      emitStandardReply(emit, `reply-${callIndex}:${message}`);
    });

    const id = await fixture.createSession();

    const p1 = fixture.store.prompt(id, "retry-me", "req-fail");
    await entered.promise;
    const p2 = fixture.store.prompt(id, "retry-me", "req-fail");

    gate.resolve();

    await assert.rejects(
      () => p1,
      (err: any) => err?.statusCode === 500 && /upstream boom/.test(String(err?.message)),
    );
    await assert.rejects(
      () => p2,
      (err: any) => err?.statusCode === 500 && /upstream boom/.test(String(err?.message)),
    );
    assert.equal(fixture.getPromptCalls(), 1);

    // Retry with same request_id + message runs again, succeeds, and gets cached.
    const retried = await fixture.store.prompt(id, "retry-me", "req-fail");
    assert.equal(retried.text, "reply-2:retry-me");
    assert.equal(retried.replayed, undefined);
    assert.equal(fixture.getPromptCalls(), 2);

    const cached = await fixture.store.prompt(id, "retry-me", "req-fail");
    assert.deepEqual(cached, { ...retried, replayed: true });
    assert.equal(fixture.getPromptCalls(), 2);
  });

  it("evicts failed turns (SDK error, stop_reason error/aborted, store.abort()) so a retry executes again", async () => {
    const failedFirstTurn =
      (stopReason: "error" | "aborted", errorMessage?: string, errorEvent?: string): PromptHandler =>
      async (message, emit, callIndex) => {
        if (callIndex === 1) {
          emitFailedTurn(emit, stopReason, errorMessage, errorEvent);
          return;
        }
        emitStandardReply(emit, `recovered-${callIndex}:${message}`);
      };

    for (const [name, onPrompt] of [
      ["sdk-error-turn", failedFirstTurn("error", "rate limit hit", "provider stream interrupted")],
      ["stop-reason-error", failedFirstTurn("error")],
      ["stop-reason-aborted", failedFirstTurn("aborted")],
    ] as const) {
      const fixture = createTestFixture(onPrompt);
      const id = await fixture.createSession();

      const first = await fixture.store.prompt(id, "retry-me", `req-evict-${name}`);
      assert.equal(fixture.getPromptCalls(), 1);
      assert.notEqual(first.stop_reason, "end_turn", `${name}: failed turn must not look successful`);
      if (name === "sdk-error-turn") {
        assert.ok(first.error && first.error.includes("provider stream interrupted"));
        assert.ok(first.error && first.error.includes("rate limit hit"));
      }

      const retried = await fixture.store.prompt(id, "retry-me", `req-evict-${name}`);
      assert.equal(fixture.getPromptCalls(), 2, `${name}: the failed turn must not be cached`);
      assert.equal(retried.text, "recovered-2:retry-me");
      assert.equal(retried.stop_reason, "end_turn");
      assert.equal(retried.error, undefined);
      assert.equal(retried.replayed, undefined);
    }

    // A turn cancelled via store.abort() is also evicted.
    const entered = createDeferred();
    const abortGate = createDeferred();
    const fixture = createTestFixture(
      async (message, emit, callIndex) => {
        if (callIndex === 1) {
          emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
          entered.resolve();
          await abortGate.promise;
          emit({
            type: "agent_end",
            messages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "partial" }],
                usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
                stopReason: "end_turn",
              },
            ],
          });
          return;
        }
        emitStandardReply(emit, `recovered-${callIndex}:${message}`);
      },
      async () => {
        abortGate.resolve();
      },
    );
    const id = await fixture.createSession();

    const firstPromise = fixture.store.prompt(id, "cancel-me", "req-evict-abort");
    await entered.promise;
    await fixture.store.abort(id);
    const first = await firstPromise;
    assert.equal(fixture.getPromptCalls(), 1);
    assert.equal(first.text, "partial");

    const retried = await fixture.store.prompt(id, "cancel-me", "req-evict-abort");
    assert.equal(fixture.getPromptCalls(), 2);
    assert.equal(retried.text, "recovered-2:cancel-me");
    assert.equal(retried.replayed, undefined);
  });

  it("retains completed request_id cache when a pending abort subsequently rejects", async () => {
    const promptEntered = createDeferred();
    const promptGate = createDeferred();
    const abortEntered = createDeferred();
    const abortDeferred = createDeferred();

    const fixture = createTestFixture(
      async (_message, emit) => {
        promptEntered.resolve();
        await promptGate.promise;
        emitStandardReply(emit, "completed-ok");
      },
      async () => {
        abortEntered.resolve();
        await abortDeferred.promise;
      },
    );

    const id = await fixture.createSession();

    const firstPromise = fixture.store.prompt(id, "normal-finish", "req-failed-abort");
    await promptEntered.promise;

    const abortPromise = fixture.store.abort(id);
    await abortEntered.promise;

    promptGate.resolve();
    const first = await firstPromise;
    assert.equal(first.stop_reason, "end_turn");
    assert.equal(first.text, "completed-ok");

    abortDeferred.reject(new Error("abort failed"));
    await assert.rejects(abortPromise, /abort failed/);

    const replayed = await fixture.store.prompt(id, "normal-finish", "req-failed-abort");
    assert.equal(fixture.getPromptCalls(), 1);
    assert.deepEqual(replayed, { ...first, replayed: true });
    assert.equal(replayed.replayed, true);
  });

  it("enforces bounded LRU eviction at MAX_REQUEST_CACHE_ENTRIES (64)", async () => {
    assert.equal(MAX_REQUEST_CACHE_ENTRIES, 64);

    const fixture = createTestFixture();
    const id = await fixture.createSession();

    // Fill 64 entries: req-0 .. req-63.
    const results: PromptResult[] = [];
    for (let i = 0; i < MAX_REQUEST_CACHE_ENTRIES; i++) {
      results.push(await fixture.store.prompt(id, `msg-${i}`, `req-${i}`));
    }
    assert.equal(fixture.getPromptCalls(), 64);

    // Hit req-0 to promote it to most-recently-used; req-1 becomes the LRU entry.
    const promoted = await fixture.store.prompt(id, "msg-0", "req-0");
    assert.deepEqual(promoted, { ...results[0], replayed: true });
    assert.equal(fixture.getPromptCalls(), 64);

    // Insert req-64 -> evicts req-1 (not req-0).
    const inserted = await fixture.store.prompt(id, "msg-64", "req-64");
    assert.equal(inserted.text, "reply-65:msg-64");
    assert.equal(fixture.getPromptCalls(), 65);

    // req-0 must still hit cache (0 new model calls).
    const hit0 = await fixture.store.prompt(id, "msg-0", "req-0");
    assert.deepEqual(hit0, { ...results[0], replayed: true });
    assert.equal(fixture.getPromptCalls(), 65);

    // req-1 must miss cache (1 new model call).
    const miss1 = await fixture.store.prompt(id, "msg-1", "req-1");
    assert.equal(fixture.getPromptCalls(), 66);
    assert.equal(miss1.text, "reply-66:msg-1");
    assert.equal(miss1.replayed, undefined);
  });

  it("isolates request_id caches across distinct sessions", async () => {
    const fixture = createTestFixture();
    const sessionA = await fixture.createSession();
    const sessionB = await fixture.createSession();

    const resA = await fixture.store.prompt(sessionA, "from-A", "shared-req");
    const resB = await fixture.store.prompt(sessionB, "from-B", "shared-req");
    assert.equal(fixture.getPromptCalls(), 2);
    assert.equal(resA.text, "reply-1:from-A");
    assert.equal(resB.text, "reply-2:from-B");

    assert.deepEqual(await fixture.store.prompt(sessionA, "from-A", "shared-req"), { ...resA, replayed: true });
    assert.deepEqual(await fixture.store.prompt(sessionB, "from-B", "shared-req"), { ...resB, replayed: true });
    assert.equal(fixture.getPromptCalls(), 2);
  });

  it("settles cleanly when delete() removes a session during an in-flight request_id turn", async () => {
    // The in-flight turn resolves.
    const entered = createDeferred();
    const gate = createDeferred();
    const resolving = createTestFixture(async (message, emit) => {
      entered.resolve();
      await gate.promise;
      emitStandardReply(emit, `done:${message}`);
    });
    const sessionId = await resolving.createSession();
    const inFlight = resolving.store.prompt(sessionId, "hi", "req-del-ok");
    await entered.promise;
    assert.equal(resolving.store.delete(sessionId), true);
    gate.resolve();
    const settled = await inFlight;
    assert.equal(settled.text, "done:hi");
    await assert.rejects(() => resolving.store.prompt(sessionId, "hi", "req-del-ok"), /not found/);

    // The in-flight turn rejects.
    const entered2 = createDeferred();
    const gate2 = createDeferred();
    const rejecting = createTestFixture(async () => {
      entered2.resolve();
      await gate2.promise;
      throw new Error("deleted mid-flight failure");
    });
    const sessionId2 = await rejecting.createSession();
    const inFlight2 = rejecting.store.prompt(sessionId2, "hi", "req-del-err");
    await entered2.promise;
    assert.equal(rejecting.store.delete(sessionId2), true);
    gate2.resolve();
    await assert.rejects(() => inFlight2, /deleted mid-flight failure/);
    await assert.rejects(() => rejecting.store.prompt(sessionId2, "hi", "req-del-err"), /not found/);
  });
});

describe("HTTP POST /sessions/:id/prompt deduplication (#1397)", () => {
  it("sets x-request-id-replayed header and replayed=true JSON field on completed cache replay, and 409 on message mismatch", async () => {
    const fixture = createTestFixture();
    const id = await fixture.createSession();

    const initial = await invoke(fixture.handler, {
      method: "POST",
      url: `/sessions/${id}/prompt`,
      headers: { "content-type": "application/json" },
      body: { message: "hello", request_id: "http-replay-1" },
    });
    assert.equal(initial.status, 200);
    assert.equal(initial.headers["x-request-id-replayed"], undefined);
    assert.equal(initial.json.replayed, undefined);

    const replay = await invoke(fixture.handler, {
      method: "POST",
      url: `/sessions/${id}/prompt`,
      headers: { "content-type": "application/json" },
      body: { message: "hello", request_id: "http-replay-1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers["x-request-id-replayed"], "true");
    assert.equal(replay.json.replayed, true);
    assert.deepEqual(replay.json, { ...initial.json, replayed: true });
    assert.equal(fixture.getPromptCalls(), 1);

    const conflict = await invoke(fixture.handler, {
      method: "POST",
      url: `/sessions/${id}/prompt`,
      headers: { "content-type": "application/json" },
      body: { message: "different", request_id: "http-replay-1" },
    });
    assert.equal(conflict.status, 409);
    assert.equal(typeof conflict.json?.error, "string");
    assert.match(conflict.json.error, /different message/i);
    assert.equal(fixture.getPromptCalls(), 1);
  });
});
