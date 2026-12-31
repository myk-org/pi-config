/**
 * Bounded auto-recovery for malformed provider stop reasons (issue #1333).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  detectMalformedStopReason,
  registerMalformedResponseRecovery,
} from "../../../extensions/orchestrator/malformed-response-recovery.js";
import {
  resetSessionBridge,
  shouldDeferForMalformedRecovery,
} from "../../../extensions/shared/session-bridge.js";
import { SYSTEM_NOTE_MARKER } from "../../../extensions/shared/system-note.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";

afterEach(() => {
  resetSessionBridge({ all: true });
});

type Handler = (...args: any[]) => any;

function createHarness(opts?: {
  maxRetries?: number;
  subagentChildEnv?: string | undefined;
  sendMessageImpl?: (message: any, options: any) => Promise<void> | void;
}) {
  const handlers = new Map<string, Handler[]>();
  const sentMessages: Array<{ message: any; options: any }> = [];

  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    async sendMessage(message: any, options: any) {
      sentMessages.push({ message, options });
      if (opts?.sendMessageImpl) {
        await opts.sendMessageImpl(message, options);
      }
    },
  } as any;

  withSubagentChildEnv(opts?.subagentChildEnv, () => {
    registerMalformedResponseRecovery(
      pi,
      opts?.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : undefined,
    );
  });

  async function emit(event: string, payload: any, ctx?: any): Promise<void> {
    for (const handler of handlers.get(event) ?? []) {
      await handler(payload, ctx);
    }
  }

  return { emit, sentMessages };
}

function makeLiveCtx(hasUI = true, sessionId?: string) {
  const notifications: Array<{ text: string; level: string }> = [];
  const ctx = {
    mode: "interactive",
    hasUI,
    ...(sessionId !== undefined
      ? {
          sessionManager: {
            getSessionId: () => sessionId,
          },
        }
      : {}),
    ui: {
      notify(text: string, level: string) {
        notifications.push({ text, level });
      },
    },
  };
  return { ctx, notifications };
}

function malformedAssistant(reason = "MALFORMED_RESPONSE") {
  return {
    role: "assistant",
    stopReason: "error",
    rawStopReason: reason,
    errorMessage: `Unhandled stop reason: ${reason}`,
  };
}

describe("detectMalformedStopReason", () => {

  it("detects MALFORMED_RESPONSE from errorMessage without rawStopReason", () => {
    const reason = detectMalformedStopReason([
      {
        role: "assistant",
        stopReason: "error",
        errorMessage: "Unhandled stop reason: MALFORMED_RESPONSE",
      },
    ]);
    assert.equal(reason, "MALFORMED_RESPONSE");
  });

  it("skips MALFORMED_RESPONSE on native google-generative-ai", () => {
    assert.equal(
      detectMalformedStopReason([
        {
          role: "assistant",
          api: "google-generative-ai",
          stopReason: "error",
          rawStopReason: "MALFORMED_RESPONSE",
          errorMessage: "Provider stopped with: MALFORMED_RESPONSE",
        },
      ]),
      null,
    );
  });

  it("ignores assistant message with stopReason aborted", () => {
    const reason = detectMalformedStopReason([
      {
        role: "assistant",
        stopReason: "aborted",
        rawStopReason: "MALFORMED_RESPONSE",
        errorMessage: "MALFORMED_RESPONSE",
      },
    ]);
    assert.equal(reason, null);
  });

  it("stops scanning when a newer user message precedes the error", () => {
    const reason = detectMalformedStopReason([
      { role: "assistant", stopReason: "error", rawStopReason: "MALFORMED_RESPONSE" },
      { role: "user", content: "try something else" },
    ]);
    assert.equal(reason, null);
  });
});

describe("registerMalformedResponseRecovery", () => {
  it("sends a hidden followUp system note on MALFORMED_RESPONSE", async () => {
    const { emit, sentMessages } = createHarness();
    const { ctx } = makeLiveCtx(false);

    await emit("agent_end", { messages: [malformedAssistant("MALFORMED_RESPONSE")] }, ctx);

    assert.equal(sentMessages.length, 1);
    const { message, options } = sentMessages[0];
    assert.equal(message.customType, "malformed-response-recovery");
    assert.equal(message.display, false);
    assert.ok(
      typeof message.content === "string" && message.content.startsWith(SYSTEM_NOTE_MARKER),
      "message must start with SYSTEM_NOTE_MARKER",
    );
    assert.match(message.content, /MALFORMED_RESPONSE/);
    assert.equal(options.triggerTurn, true);
    assert.equal(options.deliverAs, "followUp");
  });

  it("stops retrying after maxRetries consecutive malformed responses", async () => {
    const { emit, sentMessages } = createHarness({ maxRetries: 2 });
    const { ctx } = makeLiveCtx(false);

    await emit("agent_end", { messages: [malformedAssistant()] }, ctx);
    await emit("agent_end", { messages: [malformedAssistant()] }, ctx);
    await emit("agent_end", { messages: [malformedAssistant()] }, ctx);

    assert.equal(sentMessages.length, 2);
  });

  it("ignores duplicate agent_end delivery for the same assistant message object", async () => {
    const { emit, sentMessages } = createHarness({ maxRetries: 2 });
    const { ctx } = makeLiveCtx(false);
    const sameMessage = malformedAssistant();

    await emit("agent_end", { messages: [sameMessage] }, ctx);
    await emit("agent_end", { messages: [sameMessage] }, ctx);

    assert.equal(sentMessages.length, 1);
  });

  it("tracks retry deferral independently across concurrent sessions", async () => {
    const sessionA = createHarness({ maxRetries: 1 });
    const sessionB = createHarness({ maxRetries: 1 });
    const { ctx: ctxA } = makeLiveCtx(false, "sess-a");
    const { ctx: ctxB } = makeLiveCtx(false, "sess-b");

    await sessionA.emit("session_start", { reason: "new" }, ctxA);
    await sessionB.emit("session_start", { reason: "new" }, ctxB);

    await sessionA.emit("agent_end", { messages: [malformedAssistant()] }, ctxA);

    assert.equal(shouldDeferForMalformedRecovery([malformedAssistant()], "sess-a"), false);
    assert.equal(shouldDeferForMalformedRecovery([malformedAssistant()], "sess-b"), true);
  });

  it("preserves concurrent session recovery state after another session shuts down", async () => {
    const sessionA = createHarness({ maxRetries: 1 });
    const sessionB = createHarness({ maxRetries: 1 });
    const { ctx: ctxA } = makeLiveCtx(false, "sess-a");
    const { ctx: ctxB } = makeLiveCtx(false, "sess-b");
    const pendingB = malformedAssistant();

    await sessionA.emit("session_start", { reason: "new" }, ctxA);
    await sessionB.emit("session_start", { reason: "new" }, ctxB);
    await sessionB.emit("agent_end", { messages: [pendingB] }, ctxB);

    await sessionA.emit("session_shutdown", {}, ctxA);

    assert.equal(shouldDeferForMalformedRecovery([pendingB], "sess-b"), true);
    assert.equal(shouldDeferForMalformedRecovery(undefined, "sess-b"), true);
    assert.equal(shouldDeferForMalformedRecovery([malformedAssistant()], "sess-a"), false);
  });
});
