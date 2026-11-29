import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";

import {
  isDefinitelyNonOverflowError,
  isSafeAssistantContextOverflow,
  isSafeContextOverflow,
} from "../../src/pi-upstream-workarounds.js";
import { createRequestHandler, type RequestHandlerDeps } from "../../src/request-handler.js";
import { SessionStore } from "../../src/sessions.js";
import { logger } from "../../src/logger.js";
import { invoke } from "./helpers/invoke-handler.js";
import { InMemoryProviderRuntime } from "./helpers/in-memory-runtime.js";

function makeErrorAssistant(errorMessage: string, provider = "openai"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider,
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

describe("pi-sidecar pi-upstream-workarounds (#1578)", () => {
  it("guards HTTP 401-410/429/5xx status errors from overflow classification", () => {
    const httpErrors = [
      "401 Unauthorized",
      "402 Payment Required",
      "403 Forbidden",
      "404 Not Found",
      "408 Request Timeout",
      "409 Conflict",
      "410 Gone",
      '429 {"error":{"message":"too many tokens in window"}}',
      "500 Internal Server Error: token limit exceeded",
      "502 Bad Gateway",
      "503 Service Unavailable: too many tokens",
      "504 Gateway Timeout",
      'anthropic API error (529): {"error":{"message":"token limit exceeded"}}',
    ];

    for (const err of httpErrors) {
      assert.equal(isDefinitelyNonOverflowError(err), true, `Expected non-overflow: ${err}`);
      assert.equal(isSafeContextOverflow(err, true), false, `Expected safe overflow=false: ${err}`);
      assert.equal(isSafeAssistantContextOverflow(makeErrorAssistant(err)), false, `Expected safe assistant overflow=false: ${err}`);
    }
  });

  it("guards quota limit errors from overflow classification", () => {
    const quotaErrors = [
      "insufficient_quota: token limit exceeded",
      "quota_exceeded",
      "usage_limit_reached",
      "You exceeded your current quota, please check billing details.",
    ];

    for (const err of quotaErrors) {
      assert.equal(isDefinitelyNonOverflowError(err), true, `Expected non-overflow: ${err}`);
      assert.equal(isSafeContextOverflow(err, true), false, `Expected safe overflow=false: ${err}`);
      assert.equal(isSafeAssistantContextOverflow(makeErrorAssistant(err)), false, `Expected safe assistant overflow=false: ${err}`);
    }
  });

  it("guards TPM/RPM/TPD/RPD rate-limit errors from overflow classification", () => {
    const rateLimitErrors = [
      "Request exceeds tokens per minute (TPM) limit",
      "Exceeded tokens per day (TPD) limit",
      "RPM limit reached",
      "RPD limit reached",
      "rate_limit_exceeded",
      "Too Many Requests",
    ];

    for (const err of rateLimitErrors) {
      assert.equal(isDefinitelyNonOverflowError(err), true, `Expected non-overflow: ${err}`);
      assert.equal(isSafeContextOverflow(err, true), false, `Expected safe overflow=false: ${err}`);
      assert.equal(isSafeAssistantContextOverflow(makeErrorAssistant(err)), false, `Expected safe assistant overflow=false: ${err}`);
    }
  });

  it("preserves real context-overflow errors from upstream @earendil-works/pi-ai", () => {
    const realOverflows = [
      "prompt is too long: 213462 tokens > 200000 maximum",
      '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
      "Your input exceeds the context window of this model",
      "Input length (600) exceeds model's maximum context length (512).",
      "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
      "prompt too long; exceeded max context length by 500 tokens",
    ];

    for (const err of realOverflows) {
      assert.equal(isDefinitelyNonOverflowError(err), false, `Unexpected non-overflow match: ${err}`);
      const msg = makeErrorAssistant(err);
      assert.equal(isContextOverflow(msg), true, `Precondition: upstream should detect overflow for: ${err}`);
      assert.equal(isSafeAssistantContextOverflow(msg), true, `Guard must preserve real overflow: ${err}`);
    }
  });

  it("matches extensions/shared/pi-upstream-workarounds.ts behaviour across error corpus", async function () {
    const sharedSrcUrl = new URL("../../../../extensions/shared/pi-upstream-workarounds.ts", import.meta.url);
    if (!fs.existsSync(sharedSrcUrl)) {
      this.skip();
    }
    const shared = (await import(sharedSrcUrl.href)) as {
      isDefinitelyNonOverflowError: (message: string) => boolean;
      isSafeContextOverflow: (rawError: string, upstreamIsOverflow: boolean) => boolean;
    };

    const corpus = [
      "401 Unauthorized",
      "402 Payment Required",
      "403 Forbidden",
      "404 Not Found",
      "408 Request Timeout",
      "409 Conflict",
      "410 Gone",
      '429 {"error":{"message":"too many tokens in TPM window"}}',
      "500 Internal Server Error",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
      'anthropic API error (529): {"type":"overloaded_error"}',
      "insufficient_quota",
      "quota_exceeded",
      "usage_limit_reached",
      "Request exceeds tokens per minute (TPM) limit",
      "Exceeded tokens per day (TPD) limit",
      "RPM limit reached",
      "RPD limit reached",
      "rate_limit_exceeded",
      "Too Many Requests",
      "prompt is too long: 213462 tokens > 200000 maximum",
      '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
      "400 status code (no body)",
      "Input length (600) exceeds model's maximum context length (512).",
      "prompt too long; exceeded max context length by 500 tokens",
      "500 tokens exceed the model's maximum context length",
      '{"code":"1261","message":"Prompt too long"}',
      "",
    ];

    for (const sample of corpus) {
      assert.equal(
        isDefinitelyNonOverflowError(sample),
        shared.isDefinitelyNonOverflowError(sample),
        `Behavioural mismatch for isDefinitelyNonOverflowError(${JSON.stringify(sample)})`,
      );
      assert.equal(
        isSafeContextOverflow(sample, true),
        shared.isSafeContextOverflow(sample, true),
        `Behavioural mismatch for isSafeContextOverflow(${JSON.stringify(sample)}, true)`,
      );
    }
  });

  it("does not misclassify a 429/5xx/quota error mentioning 'Payload too large' as HTTP 413 in request-handler", async () => {
    const makeHandler = (errMessage: string) => {
      const fakeStore: any = {
        ready: true,
        discoveryError: null,
        count: () => 0,
        redactSessionValue: (_id: string, value: string) => value,
        prompt: async () => {
          throw new Error(errMessage);
        },
      };
      const deps: RequestHandlerDeps = {
        store: fakeStore,
        isDraining: () => false,
        getTrustBindHost: () => "127.0.0.1",
        beginRequest: () => {},
        endRequest: () => {},
      };
      return createRequestHandler(deps);
    };

    const rateLimitRes = await invoke(
      makeHandler("429 Too Many Requests: Payload too large for TPM limit"),
      { method: "POST", url: "/sessions/s1/prompt", body: { message: "hi" } },
    );
    assert.equal(rateLimitRes.status, 500);

    const quotaRes = await invoke(
      makeHandler("insufficient_quota: Payload too large for current billing tier"),
      { method: "POST", url: "/sessions/s1/prompt", body: { message: "hi" } },
    );
    assert.equal(quotaRes.status, 500);

    const genuine413Res = await invoke(
      makeHandler("Payload too large"),
      { method: "POST", url: "/sessions/s1/prompt", body: { message: "hi" } },
    );
    assert.equal(genuine413Res.status, 413);
  });

  it("sets context_overflow false in SessionStore when upstream isContextOverflow misclassifies a 429 TPM error", async () => {
    const warnings: string[] = [];
    const origWarn = logger.warn;
    logger.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };
    try {
      const listeners = new Set<(event: any) => void>();
      const runtime = new InMemoryProviderRuntime({
        sessionFactory: async () => ({
          session: {
            subscribe: (fn: (event: any) => void) => {
              listeners.add(fn);
              return () => { listeners.delete(fn); };
            },
            prompt: async () => {
              const errMsg = makeErrorAssistant('429 {"error":{"message":"too many tokens in TPM window"}}');
              for (const fn of listeners) {
                fn({ type: "agent_end", messages: [errMsg] });
              }
            },
            abort: async () => {},
            dispose: () => {},
          },
          pricingKnown: true,
          customToolNames: [],
        }),
      });
      const store = new SessionStore({ runtime });
      const id = await store.create({
        provider: "google",
        model: "gemini-2.5-flash",
        systemPrompt: "test",
        cwd: process.cwd(),
      });
      const result = await store.prompt(id, "hello");
      assert.equal(result.stop_reason, "error");
      assert.equal(result.context_overflow, false);
      assert.match(result.error ?? "", /429/);
      assert.ok(
        warnings.some((w) => w.includes("UPSTREAM_OVERFLOW_MISCLASSIFICATION_OBSERVED")),
        `Expected UPSTREAM_OVERFLOW_MISCLASSIFICATION_OBSERVED warning, got: ${JSON.stringify(warnings)}`,
      );
      await store.disposeAll();
    } finally {
      logger.warn = origWarn;
    }
  });

  it("sets context_overflow true in SessionStore for a genuine context overflow error", async () => {
    const listeners = new Set<(event: any) => void>();
    const runtime = new InMemoryProviderRuntime({
      sessionFactory: async () => ({
        session: {
          subscribe: (fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          prompt: async () => {
            const errMsg = makeErrorAssistant("prompt is too long: 213462 tokens > 200000 maximum", "anthropic");
            for (const fn of listeners) {
              fn({ type: "agent_end", messages: [errMsg] });
            }
          },
          abort: async () => {},
          dispose: () => {},
        },
        pricingKnown: true,
        customToolNames: [],
      }),
    });
    const store = new SessionStore({ runtime });
    const id = await store.create({
      provider: "google",
      model: "gemini-2.5-flash",
      systemPrompt: "test",
      cwd: process.cwd(),
    });
    const result = await store.prompt(id, "hello");
    assert.equal(result.stop_reason, "error");
    assert.equal(result.context_overflow, true);
    assert.match(result.error ?? "", /prompt is too long/);
    await store.disposeAll();
  });

  it("sets context_overflow true when an overflow error event occurs without agent_end", async () => {
    const listeners = new Set<(event: any) => void>();
    const runtime = new InMemoryProviderRuntime({
      sessionFactory: async () => ({
        session: {
          subscribe: (fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({ type: "error", error: "prompt is too long: 213462 tokens > 200000 maximum" });
            }
          },
          abort: async () => {},
          dispose: () => {},
        },
        pricingKnown: true,
        customToolNames: [],
      }),
    });
    const store = new SessionStore({ runtime });
    const id = await store.create({
      provider: "google",
      model: "gemini-2.5-flash",
      systemPrompt: "test",
      cwd: process.cwd(),
    });
    const result = await store.prompt(id, "hello");
    assert.equal(result.context_overflow, true);
    assert.match(result.error ?? "", /prompt is too long/);
    await store.disposeAll();
  });

  it("sets context_overflow false when a 429 TPM error event occurs without agent_end", async () => {
    const listeners = new Set<(event: any) => void>();
    const runtime = new InMemoryProviderRuntime({
      sessionFactory: async () => ({
        session: {
          subscribe: (fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({ type: "error", error: '429 {"error":{"message":"too many tokens in TPM window"}}' });
            }
          },
          abort: async () => {},
          dispose: () => {},
        },
        pricingKnown: true,
        customToolNames: [],
      }),
    });
    const store = new SessionStore({ runtime });
    const id = await store.create({
      provider: "google",
      model: "gemini-2.5-flash",
      systemPrompt: "test",
      cwd: process.cwd(),
    });
    const result = await store.prompt(id, "hello");
    assert.equal(result.context_overflow, false);
    assert.match(result.error ?? "", /429/);
    await store.disposeAll();
  });

  it("sets context_overflow true when a prompt rejects with an overflow error after partial output", async () => {
    const listeners = new Set<(event: any) => void>();
    const runtime = new InMemoryProviderRuntime({
      sessionFactory: async () => ({
        session: {
          subscribe: (fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          prompt: async () => {
            for (const fn of listeners) {
              fn({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "partial" } });
            }
            throw new Error("prompt is too long: 213462 tokens > 200000 maximum");
          },
          abort: async () => {},
          dispose: () => {},
        },
        pricingKnown: true,
        customToolNames: [],
      }),
    });
    const store = new SessionStore({ runtime });
    const id = await store.create({
      provider: "google",
      model: "gemini-2.5-flash",
      systemPrompt: "test",
      cwd: process.cwd(),
    });
    const result = await store.prompt(id, "hello");
    assert.equal(result.text, "partial");
    assert.equal(result.stop_reason, "error");
    assert.equal(result.context_overflow, true);
    await store.disposeAll();
  });

  it("preserves final assistant non-overflow classification over earlier overflow error events", async () => {
    const listeners = new Set<(event: any) => void>();
    const runtime = new InMemoryProviderRuntime({
      sessionFactory: async () => ({
        session: {
          subscribe: (fn: (event: any) => void) => {
            listeners.add(fn);
            return () => { listeners.delete(fn); };
          },
          prompt: async () => {
            const finalErr = makeErrorAssistant('429 {"error":{"message":"too many tokens in TPM window"}}');
            for (const fn of listeners) {
              fn({ type: "error", error: "prompt is too long: 213462 tokens > 200000 maximum" });
              fn({ type: "agent_end", messages: [finalErr] });
            }
          },
          abort: async () => {},
          dispose: () => {},
        },
        pricingKnown: true,
        customToolNames: [],
      }),
    });
    const store = new SessionStore({ runtime });
    const id = await store.create({
      provider: "google",
      model: "gemini-2.5-flash",
      systemPrompt: "test",
      cwd: process.cwd(),
    });
    const result = await store.prompt(id, "hello");
    assert.equal(result.stop_reason, "error");
    assert.equal(result.context_overflow, false);
    await store.disposeAll();
  });
});
