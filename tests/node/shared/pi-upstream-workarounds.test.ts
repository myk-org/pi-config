import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  CODEMODE_UNKNOWN_OUTCOME_NOTICE,
  annotateCodemodeUnfinishedCalls,
  classifyNonOverflowCategory,
  findLatestOverflowTriggerError,
  isDefinitelyNonOverflowError,
  isSafeContextOverflow,
  registerCodemodeUnfinishedCallGuard,
  shouldCancelSpuriousOverflowCompaction,
} from "../../../extensions/shared/pi-upstream-workarounds.js";
import { registerRules } from "../../../extensions/orchestrator/rules.js";

function makeErrorAssistantMessage(errorMessage: string, provider = "openai"): AssistantMessage {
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

function makeMockPi() {
  const handlers: { event: string; fn: (...args: any[]) => any }[] = [];
  const pi: any = {
    on: (event: string, fn: (...args: any[]) => any) => {
      handlers.push({ event, fn });
    },
    registerTool: () => {},
    registerCommand: () => {},
    registerShortcut: () => {},
    sendMessage: () => {},
    events: { on: () => {}, emit: () => {} },
  };
  return { pi, handlers };
}

describe("pi-upstream-workarounds: non-overflow error classifier guard (#1578)", () => {
  const nonOverflowSamples: Array<[string, string]> = [
    ["HTTP 401 leading", '401 {"error":{"message":"Invalid API key"}}'],
    ["HTTP 402 leading", "402 Payment Required: insufficient credits"],
    ["HTTP 403 leading", "403 Forbidden: access denied"],
    ["HTTP 404 leading", "404 Not Found: model does not exist"],
    ["HTTP 408 leading", "408 Request Timeout"],
    ["HTTP 409 leading", "409 Conflict: concurrent update"],
    ["HTTP 410 leading", "410 Gone: deprecated endpoint"],
    ["HTTP 429 leading", "429 Too Many Requests"],
    ["HTTP 500 leading", "500 Internal Server Error"],
    ["HTTP 502 leading", "502 Bad Gateway"],
    ["HTTP 503 leading", "503 Service Unavailable"],
    ["HTTP 504 leading", "504 Gateway Timeout"],
    ["HTTP 529 leading", "529 Overloaded"],
    ["Provider API error header (529)", 'anthropic API error (529): {"type":"overloaded_error"}'],
    ["Provider API error header (429)", "openai API error (429): too many tokens in current window"],
    ["SDK Error prefix", "APIError: 502 upstream gateway error"],
    ["HTTP/1.1 header", "HTTP/1.1 503 Service Unavailable"],
    ["HTTP tail", "Upstream request failed (HTTP 504)"],
    ["Status code tail", "Request failed with status code 429"],
    ["Structured status field", 'Provider response {"status": 500, "message": "too many tokens"}'],
    ["Structured status_code field", "transport failure status_code=408"],
    ["Structured JSON error code", '{"error":{"code":429,"message":"token limit exceeded"}}'],
    ["Transport error tail", "transport error: 503"],
    ["OpenRouter error tail", "OpenRouter error (402): token limit exceeded"],
    ["insufficient_quota", '{"error":{"code":"insufficient_quota","message":"token limit exceeded"}}'],
    ["quota_exceeded", "quota_exceeded: you have no remaining quota"],
    ["usage_limit_reached", "usage_limit_reached: monthly cap hit"],
    ["exceeded current quota", "You exceeded your current quota, please check billing details."],
    ["tokens per minute", "Request too large for gpt-4o on tokens per minute: Limit 30000, Requested 35000"],
    ["tokens per day", "Exceeded tokens per day limit for organization"],
    ["requests per minute", "Limit reached: 60 requests per minute"],
    ["TPM token", "Organization TPM ceiling hit (too many tokens)"],
    ["RPM token", "RPM limit reached"],
    ["TPD token", "Daily TPD cap exceeded"],
    ["RPD token", "Daily RPD cap exceeded"],
    ["rate limit", "Rate limit exceeded; retry after 10s"],
    ["rate_limit_error", "rate_limit_error: too many tokens"],
    ["RateLimitError", "litellm.RateLimitError: token limit exceeded"],
    ["too many requests", "Too Many Requests - slow down"],
    ["Bedrock Throttling prefix", "Throttling error: Too many tokens, please wait before trying again."],
  ];

  for (const [label, message] of nonOverflowSamples) {
    it(`classifies non-overflow error: ${label}`, () => {
      assert.equal(isDefinitelyNonOverflowError(message), true, `Expected non-overflow match for: ${message}`);
      assert.equal(isSafeContextOverflow(message, true), false);
      assert.equal(isSafeContextOverflow(message, false), false);
    });
  }

  const realOverflowSamples: Array<[string, string]> = [
    ["Anthropic prompt too long", "prompt is too long: 213462 tokens > 200000 maximum"],
    ["Anthropic 413 request_too_large", '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}'],
    ["Anthropic/OpenAI 400 invalid_request", '400 {"error":{"type":"invalid_request_error","message":"prompt is too long: 213462 tokens > 200000 maximum"}}'],
    ["OpenAI context window", "Your input exceeds the context window of this model"],
    ["OpenAI/LiteLLM max context length", "Requested token count exceeds the model's maximum context length of 131072 tokens"],
    ["LiteLLM ContextWindowExceededError", "litellm.ContextWindowExceededError: Context Window exceeded for given call."],
    ["OpenAI-compatible numeric length", "Input length (265330) exceeds model's maximum context length (262144)."],
    ["OpenAI-compatible small 3-digit context length (512)", "Input length (600) exceeds model's maximum context length (512)."],
    ["Google Gemini input token count", "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)"],
    ["xAI Grok prompt length", "This model's maximum prompt length is 131072 but the request contains 537812 tokens"],
    ["Groq reduce length", "Please reduce the length of the messages or completion"],
    ["OpenRouter max context", "This endpoint's maximum context length is 128000 tokens. However, you requested about 150000 tokens"],
    ["GitHub Copilot 413", 'github-copilot API error (413): {"message":"failed to parse request","code":""}'],
    ["Cerebras 400 bodyless", "400 status code (no body)"],
    ["Cerebras 413 bodyless", "413 status code (no body)"],
    ["z.ai code 1261", '{"code":"1261","message":"Prompt too long"}'],
    ["Ollama 500-token overage", "prompt too long; exceeded max context length by 500 tokens"],
    ["Leading token count (not HTTP status)", "500 tokens exceed the model's maximum context length"],
    ["DashScope range", "Range of input length should be [1, 131072]"],
    ["Generic context_length_exceeded", "context_length_exceeded"],
    ["Generic too many tokens", "too many tokens"],
    ["Generic token limit exceeded", "token limit exceeded"],
  ];

  for (const [label, message] of realOverflowSamples) {
    it(`preserves real context overflow error: ${label}`, () => {
      assert.equal(isDefinitelyNonOverflowError(message), false, `False positive non-overflow match for: ${message}`);
      assert.equal(isSafeContextOverflow(message, true), true);
      assert.equal(isSafeContextOverflow(message, false), false);
    });
  }

  it("handles empty or non-string inputs safely", () => {
    assert.equal(isDefinitelyNonOverflowError(""), false);
    assert.equal(isDefinitelyNonOverflowError("   "), false);
    assert.equal(isDefinitelyNonOverflowError(undefined as unknown as string), false);
    assert.equal(isSafeContextOverflow("", true), true);
    assert.equal(isSafeContextOverflow("", false), false);
  });

  it("classifies non-overflow errors into non-sensitive categories", () => {
    assert.equal(classifyNonOverflowCategory("429 Too Many Requests"), "http_status");
    assert.equal(classifyNonOverflowCategory("insufficient_quota"), "quota");
    assert.equal(classifyNonOverflowCategory("TPM limit exceeded"), "rate_limit");
    assert.equal(classifyNonOverflowCategory("prompt is too long"), null);
  });

  it("suppresses real upstream @earendil-works/pi-ai isContextOverflow false positives on 429/5xx/quota/TPM", () => {
    const falsePositives = [
      '429 {"error":{"message":"too many tokens in organization TPM bucket"}}',
      'anthropic API error (529): {"error":{"message":"token limit exceeded"}}',
      '402 {"error":{"code":"insufficient_quota","message":"token limit exceeded"}}',
      "503 Service Unavailable: too many tokens across upstream shard",
      "usage_limit_reached: token limit exceeded for TPD tier",
    ];
    for (const raw of falsePositives) {
      const msg = makeErrorAssistantMessage(raw);
      const upstream = isContextOverflow(msg);
      assert.equal(upstream, true, `Expected Pi 1.7.0 upstream isContextOverflow to misclassify: ${raw}`);
      assert.equal(isSafeContextOverflow(raw, upstream), false, `Expected guard to suppress: ${raw}`);
    }

    const genuine = makeErrorAssistantMessage("prompt is too long: 213462 tokens > 200000 maximum", "anthropic");
    assert.equal(isSafeContextOverflow(genuine.errorMessage!, isContextOverflow(genuine)), true);
  });
});

describe("pi-upstream-workarounds: session_before_compact guard (#1578)", () => {
  it("finds the latest assistant error even after trailing context_edit omissions", () => {
    const entries = [
      { type: "message", id: "u1", message: { role: "user", content: "hello" } },
      { type: "message", id: "a1", message: { role: "assistant", stopReason: "error", errorMessage: "429 TPM exceeded: too many tokens" } },
      { type: "context_edit", id: "e1", targetId: "a1", replacement: null },
    ];
    assert.equal(findLatestOverflowTriggerError(entries), "429 TPM exceeded: too many tokens");
  });

  it("returns null when latest assistant succeeded despite older 429 error", () => {
    const entries = [
      { type: "message", id: "a0", message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests" } },
      { type: "message", id: "u1", message: { role: "user", content: "continue" } },
      { type: "message", id: "a1", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
    ];
    assert.equal(findLatestOverflowTriggerError(entries), null);
  });

  it("returns only non-sensitive category metadata when cancelling spurious overflow compaction", () => {
    const authMarker = "opaque-auth-marker-1234";
    const decision = shouldCancelSpuriousOverflowCompaction({
      type: "session_before_compact",
      reason: "overflow",
      branchEntries: [
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: `429 Too Many Requests; Authorization: Bearer ${authMarker}`,
          },
        },
      ],
    });
    assert.deepEqual(decision, { cancel: true, category: "http_status" });
    assert.equal(JSON.stringify(decision).includes(authMarker), false);
  });

  it("cancels spurious overflow compaction in rules.ts for main sessions", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upstream-compact-main-"));
    const prevSubagent = process.env.PI_SUBAGENT_CHILD;
    try {
      delete process.env.PI_SUBAGENT_CHILD;
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = handlers.find((h) => h.event === "session_before_compact");
      assert.ok(beforeCompact, "session_before_compact handler must be registered");

      const branchEntries = [
        { type: "message", id: "u1", message: { role: "user", content: "run" } },
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "429 Request failed: tokens per minute (TPM) limit exceeded (too many tokens)",
          },
        },
        { type: "context_edit", id: "ce1", targetId: "a1", replacement: null },
      ];
      const result = await beforeCompact.fn(
        {
          type: "session_before_compact",
          reason: "overflow",
          willRetry: true,
          branchEntries,
          preparation: { messagesToSummarize: [{ role: "user", content: "run" }], turnPrefixMessages: [], isSplitTurn: false },
        },
        { cwd },
      );
      assert.deepEqual(result, { cancel: true });
    } finally {
      if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagent;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("cancels spurious overflow compaction in rules.ts for subagents", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upstream-compact-sub-"));
    const prevSubagent = process.env.PI_SUBAGENT_CHILD;
    try {
      process.env.PI_SUBAGENT_CHILD = "1";
      const { pi, handlers } = makeMockPi();
      registerRules(pi);
      const beforeCompact = handlers.find((h) => h.event === "session_before_compact");
      assert.ok(beforeCompact, "session_before_compact handler must be registered");

      const branchEntries = [
        { type: "message", id: "u1", message: { role: "user", content: "run" } },
        {
          type: "message",
          id: "a1",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "429 Request failed: tokens per minute (TPM) limit exceeded (too many tokens)",
          },
        },
        { type: "context_edit", id: "ce1", targetId: "a1", replacement: null },
      ];
      const result = await beforeCompact.fn(
        {
          type: "session_before_compact",
          reason: "overflow",
          willRetry: true,
          branchEntries,
          preparation: { messagesToSummarize: [{ role: "user", content: "run" }], turnPrefixMessages: [], isSplitTurn: false },
        },
        { cwd },
      );
      assert.deepEqual(result, { cancel: true });
    } finally {
      if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagent;
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("does not cancel genuine overflow compaction", () => {
    const realOverflowEvent = {
      type: "session_before_compact",
      reason: "overflow",
      branchEntries: [
        { type: "message", id: "a1", message: { role: "assistant", stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" } },
      ],
    };
    assert.equal(shouldCancelSpuriousOverflowCompaction(realOverflowEvent), null);
  });

  it("does not cancel manual compaction", () => {
    const manualEvent = {
      type: "session_before_compact",
      reason: "manual",
      branchEntries: [
        { type: "message", id: "a1", message: { role: "assistant", stopReason: "error", errorMessage: "529 Overloaded" } },
      ],
    };
    assert.equal(shouldCancelSpuriousOverflowCompaction(manualEvent), null);
  });

  it("does not cancel threshold compaction", () => {
    const thresholdEvent = {
      type: "session_before_compact",
      reason: "threshold",
      branchEntries: [
        { type: "message", id: "a1", message: { role: "assistant", stopReason: "error", errorMessage: "529 Overloaded" } },
      ],
    };
    assert.equal(shouldCancelSpuriousOverflowCompaction(thresholdEvent), null);
  });
});

describe("pi-upstream-workarounds: codemode unfinished-call warning guard (#1578)", () => {
  it("appends non-duplicating warning when codemode fails with cancelled calls in failure summary", () => {
    const event = {
      type: "tool_result",
      toolName: "codemode",
      toolCallId: "cm-1",
      isError: true,
      content: [
        {
          type: "text" as const,
          text: "Script failed\nWall time 30.0 seconds\nOutput:\nScript error:\nScript timed out\n\nTool calls made before the failure (they are not undone): read (ok), bash (cancelled)",
        },
      ],
    };

    const annotated = annotateCodemodeUnfinishedCalls(event);
    assert.ok(annotated, "Expected annotation for cancelled nested call");
    assert.equal(annotated.content?.length, 2);
    assert.ok(
      annotated.content?.some((b) => b.type === "text" && b.text.includes(CODEMODE_UNKNOWN_OUTCOME_NOTICE)),
    );

    // Non-duplicating when called again on already-annotated content.
    const secondPass = annotateCodemodeUnfinishedCalls({ ...event, content: annotated.content });
    assert.equal(secondPass, undefined);
  });

  it("appends warning when failure summary reports running calls with isError false", () => {
    const event = {
      type: "tool_result",
      toolName: "codemode",
      toolCallId: "cm-2",
      isError: false,
      content: [
        {
          type: "text" as const,
          text: "Tool calls made before the failure (they are not undone): write (running)",
        },
      ],
      structuredContent: { ok: false },
    };
    const annotated = annotateCodemodeUnfinishedCalls(event);
    assert.ok(annotated);
    assert.deepEqual(annotated.structuredContent, { ok: false });
    assert.ok(
      annotated.content?.some((b) => b.type === "text" && b.text.includes(CODEMODE_UNKNOWN_OUTCOME_NOTICE)),
    );
  });

  it("appends warning when details.calls reports cancelled nested calls on script return", () => {
    const { pi, handlers } = makeMockPi();
    registerCodemodeUnfinishedCallGuard(pi);
    const handler = handlers.find((h) => h.event === "tool_result");
    assert.ok(handler);

    const res = handler.fn({
      type: "tool_result",
      toolName: "codemode",
      toolCallId: "cm-3",
      isError: false,
      content: [{ type: "text", text: "Script completed\nWall time 0.2 seconds\nOutput:\ndone" }],
      details: { calls: [{ id: "cm-3/1", name: "bash", status: "cancelled" }] },
    });
    assert.ok(res);
    assert.ok(res.content.some((b: any) => b.type === "text" && b.text.includes(CODEMODE_UNKNOWN_OUTCOME_NOTICE)));
  });

  it("ignores non-codemode tool results", () => {
    assert.equal(
      annotateCodemodeUnfinishedCalls({
        type: "tool_result",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "Tool calls made before the failure: bash (cancelled)" }],
      }),
      undefined,
    );
  });

  it("ignores codemode failures when no nested calls were made", () => {
    assert.equal(
      annotateCodemodeUnfinishedCalls({
        type: "tool_result",
        toolName: "codemode",
        isError: true,
        content: [{ type: "text", text: "Script failed\nScript error:\nSyntaxError\n\nNo tool calls were made." }],
        details: { calls: [] },
      }),
      undefined,
    );
  });

  it("ignores erroring codemode script whose ordinary output contains (running) without details.calls", () => {
    assert.equal(
      annotateCodemodeUnfinishedCalls({
        type: "tool_result",
        toolName: "codemode",
        isError: true,
        content: [
          {
            type: "text",
            text: "Script failed\nOutput:\njob state: (running)\nScript error:\nError: assertion failed\n\nNo tool calls were made.",
          },
        ],
      }),
      undefined,
    );
  });

  it("ignores codemode failures where all nested calls settled as ok or error", () => {
    assert.equal(
      annotateCodemodeUnfinishedCalls({
        type: "tool_result",
        toolName: "codemode",
        isError: true,
        content: [
          {
            type: "text",
            text: "Script output had (cancelled) text\nTool calls made before the failure (they are not undone): read (ok), edit (error)",
          },
        ],
        details: { calls: [{ name: "read", status: "ok" }, { name: "edit", status: "error" }] },
      }),
      undefined,
    );
  });
});
