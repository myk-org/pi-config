/**
 * Unit tests for session self-healing & old tool-result image pruning (issue #1577).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  clearSettingsCache,
  getSetting,
  parseSettingInput,
  SETTINGS_KEYS,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  PRUNED_IMAGE_PLACEHOLDER,
  pruneOldToolResultImages,
  registerPreCompactionElision,
  resolveImagePruneBatchSlack,
} from "../../../extensions/orchestrator/pre-compaction-elision.js";
import {
  createInterruptedToolResultMessage,
  findInterruptedToolCalls,
  INTERRUPTED_TOOL_RESULT_TEXT,
  REDACTED_THINKING_PLACEHOLDER,
  registerSessionValidation,
  repairInterruptedToolCalls,
  repairSessionJsonl,
  sanitizeAssistantMessageContent,
  selfHealSessionMessages,
} from "../../../extensions/orchestrator/session-validation.js";
import {
  buildSettingsPayload,
  validateSettingValue,
} from "../../../extensions/pidash/browser-ops.js";
import { parseTypedSetting } from "../../../extensions/pidash/pidash-ui/src/lib/settings-edit.js";
import { collectSettings } from "../../../scripts/pidash-api.js";
import { convertMessages } from "../../../packages/pi-vertex-claude/index.js";
import type { Logger } from "../../../extensions/shared/logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

type Handler = (...args: any[]) => any;

interface RecordedLog {
  level: "debug" | "info" | "warn" | "error";
  args: any[];
}

function createFakeLogger(): { logger: Logger; entries: RecordedLog[] } {
  const entries: RecordedLog[] = [];
  const logger: Logger = {
    debug: (...args: any[]) => entries.push({ level: "debug", args }),
    info: (...args: any[]) => entries.push({ level: "info", args }),
    warn: (...args: any[]) => entries.push({ level: "warn", args }),
    error: (...args: any[]) => entries.push({ level: "error", args }),
    isDebugEnabled: () => true,
  };
  return { logger, entries };
}

function makeImg(label: string): any {
  return {
    type: "image",
    data: Buffer.from(`img-${label}`).toString("base64"),
    mimeType: "image/png",
  };
}

function makeUser(content: string | any[]): any {
  return {
    role: "user",
    content: typeof content === "string" ? [{ type: "text", text: content }] : content,
    timestamp: 1,
  };
}

function makeAssistant(content: any, stopReason = "stop"): any {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 2,
  };
}

function makeToolResult(toolCallId: string, content: any[], toolName = "screenshot"): any {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content,
    isError: false,
    timestamp: 3,
  };
}

const tempDirs: string[] = [];

function createTempProject(settings?: Record<string, unknown>): string {
  const dir = makeTempDir("session-self-heal-");
  tempDirs.push(dir);
  if (settings) {
    const piDir = path.join(dir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "pi-config-settings.json"), JSON.stringify(settings), "utf-8");
    clearSettingsCache();
  }
  return dir;
}

afterEach(() => {
  clearSettingsCache();
  delete process.env.PI_SESSION_KEPT_IMAGES;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 1. Old tool-result image pruning ──────────────────────────────────────────

describe("pruneOldToolResultImages (#1577)", () => {
  it("keeps the 4 most recent tool-result images by default", () => {
    const messages: any[] = [
      makeUser("take 6 screenshots"),
      makeToolResult("tc-1", [{ type: "text", text: "shot 1" }, makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
      makeToolResult("tc-4", [makeImg("4")]),
      makeToolResult("tc-5", [makeImg("5")]),
      makeToolResult("tc-6", [makeImg("6")]),
    ];

    const res = pruneOldToolResultImages(messages);
    assert.equal(res.changed, true);
    assert.equal(res.totalImages, 6);
    assert.equal(res.keptCount, 4);
    for (let idx = 3; idx <= 6; idx++) {
      assert.equal(res.messages[idx], messages[idx]);
      assert.equal((res.messages[idx] as any).content[0].type, "image");
    }
  });

  it("replaces older tool-result images with PRUNED_IMAGE_PLACEHOLDER without mutating input", () => {
    const messages: any[] = [
      makeUser("take 6 screenshots"),
      makeToolResult("tc-1", [{ type: "text", text: "shot 1" }, makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
      makeToolResult("tc-4", [makeImg("4")]),
      makeToolResult("tc-5", [makeImg("5")]),
      makeToolResult("tc-6", [makeImg("6")]),
    ];

    const res = pruneOldToolResultImages(messages);
    assert.equal(res.prunedCount, 2);
    assert.deepEqual((res.messages[1] as any).content[0], { type: "text", text: "shot 1" });
    assert.deepEqual((res.messages[1] as any).content[1], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.deepEqual((res.messages[2] as any).content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal(messages[1].content[1].type, "image");
    assert.equal(messages[2].content[0].type, "image");
  });

  it("handles multiple images inside a single toolResult message", () => {
    const messages: any[] = [
      makeToolResult("tc-1", [makeImg("1a"), makeImg("1b"), makeImg("1c")]),
      makeToolResult("tc-2", [makeImg("2a")]),
    ];

    const res = pruneOldToolResultImages(messages, { keptImages: 2 });
    assert.equal(res.changed, true);
    assert.equal(res.prunedCount, 2);
    assert.equal(res.keptCount, 2);

    assert.deepEqual((res.messages[0] as any).content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.deepEqual((res.messages[0] as any).content[1], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal((res.messages[0] as any).content[2].type, "image");
    assert.equal((res.messages[1] as any).content[0].type, "image");
  });

  it("preserves user-attached images outside the keptImages budget", () => {
    const userImg1 = makeImg("user-1");
    const userImg2 = makeImg("user-2");
    const messages: any[] = [
      makeUser([{ type: "text", text: "compare this" }, userImg1]),
      makeToolResult("tc-1", [makeImg("tool-1")]),
      makeToolResult("tc-2", [makeImg("tool-2")]),
      makeUser([{ type: "text", text: "and this" }, userImg2]),
      makeToolResult("tc-3", [makeImg("tool-3")]),
    ];

    const res = pruneOldToolResultImages(messages, { keptImages: 2 });
    assert.equal(res.changed, true);
    assert.equal(res.totalImages, 3);
    assert.equal(res.prunedCount, 1);
    assert.equal(res.keptCount, 2);

    assert.equal(res.messages[0], messages[0]);
    assert.equal((res.messages[0] as any).content[1], userImg1);
    assert.equal(res.messages[3], messages[3]);
    assert.equal((res.messages[3] as any).content[1], userImg2);

    assert.deepEqual((res.messages[1] as any).content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal((res.messages[2] as any).content[0].type, "image");
    assert.equal((res.messages[4] as any).content[0].type, "image");
  });

  it("disables pruning when keptImages is 0", () => {
    const messages: any[] = [
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
      makeToolResult("tc-4", [makeImg("4")]),
      makeToolResult("tc-5", [makeImg("5")]),
    ];

    const res = pruneOldToolResultImages(messages, { keptImages: 0 });
    assert.equal(res.changed, false);
    assert.equal(res.prunedCount, 0);
    assert.equal(res.totalImages, 5);
    assert.equal(res.keptCount, 5);
    assert.equal(res.messages, messages);
  });

  it("returns original reference unchanged when tool-result image count is within keptImages", () => {
    const messages: any[] = [
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
    ];

    const res = pruneOldToolResultImages(messages, { keptImages: 4 });
    assert.equal(res.changed, false);
    assert.equal(res.messages, messages);
    assert.equal(res.prunedCount, 0);
  });

  it("prunes images in discrete batches in context hook to preserve prompt-cache prefixes", () => {
    const cwd = createTempProject({
      pre_compaction_elision: false,
      session_kept_images: 2,
    });
    const { logger, entries } = createFakeLogger();
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    } as any;
    registerPreCompactionElision(pi, { log: logger });

    const ctx = {
      cwd,
      sessionManager: { getSessionId: () => "sess-img-batch" },
      getContextUsage: () => ({ percent: 10, tokens: 1000, contextWindow: 10000 }),
    };
    const contextHandler = handlers.get("context")![0];

    // Turn 1: 3 images (1 over keptImages=2, below batch threshold 2+2=4) -> no prefix rewrite
    const turn1Messages: any[] = [
      makeUser("check screenshots"),
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
    ];
    const res1 = contextHandler({ type: "context", messages: turn1Messages }, ctx);
    assert.equal(res1, undefined);

    // Turn 2: 4th image arrives (hits batch threshold 4) -> prunes oldest 2 back down to keptImages=2
    const turn2Messages: any[] = [
      ...turn1Messages,
      makeToolResult("tc-4", [makeImg("4")]),
    ];
    const res2 = contextHandler({ type: "context", messages: turn2Messages }, ctx);
    assert.ok(res2?.messages);
    assert.deepEqual(res2.messages[1].content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.deepEqual(res2.messages[2].content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal(res2.messages[3].content[0].type, "image");
    assert.equal(res2.messages[4].content[0].type, "image");
    assert.ok(entries.some((e) => e.level === "info" && e.args[0] === "session_old_tool_result_images_pruned"));

    // Turn 3: 5th image arrives (1 over keptImages again) -> replays prior placeholders bit-for-bit,
    // leaving messages[0..4] identical to Turn 2 so prompt cache stays warm
    const turn3Messages: any[] = [
      ...turn2Messages,
      makeToolResult("tc-5", [makeImg("5")]),
    ];
    const res3 = contextHandler({ type: "context", messages: turn3Messages }, ctx);
    assert.ok(res3?.messages);
    assert.deepEqual(res3.messages.slice(0, 5), res2.messages);
    assert.equal(res3.messages[5].content[0].type, "image");
    assert.ok(entries.some((e) => e.level === "debug" && e.args[0] === "session_old_tool_result_images_replayed"));
  });

  it("caps image batch slack at 4 for high session_kept_images limits", () => {
    assert.equal(resolveImagePruneBatchSlack(1), 2);
    assert.equal(resolveImagePruneBatchSlack(2), 2);
    assert.equal(resolveImagePruneBatchSlack(3), 3);
    assert.equal(resolveImagePruneBatchSlack(4), 4);
    assert.equal(resolveImagePruneBatchSlack(32), 4);
  });

  it("restores older pruned images in context hook when session_kept_images increases", () => {
    const cwd = createTempProject({
      pre_compaction_elision: false,
      session_kept_images: 2,
    });
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    } as any;
    registerPreCompactionElision(pi);

    const ctx = {
      cwd,
      sessionManager: { getSessionId: () => "sess-limit-raise" },
      getContextUsage: () => ({ percent: 10, tokens: 1000, contextWindow: 10000 }),
    };
    const contextHandler = handlers.get("context")![0];

    const messages: any[] = [
      makeUser("screenshots"),
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
      makeToolResult("tc-4", [makeImg("4")]),
    ];

    // At session_kept_images=2 (batchSlack=2), 4 images triggers batch prune of oldest 2
    const prunedRes = contextHandler({ type: "context", messages }, ctx);
    assert.ok(prunedRes?.messages);
    assert.deepEqual(prunedRes.messages[1].content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.deepEqual(prunedRes.messages[2].content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });

    // Raising session_kept_images to 4 clears the stale per-session pruned set so all 4 images return
    fs.writeFileSync(
      path.join(cwd, ".pi", "pi-config-settings.json"),
      JSON.stringify({ pre_compaction_elision: false, session_kept_images: 4 }),
      "utf-8",
    );
    clearSettingsCache();

    const restoredRes = contextHandler({ type: "context", messages }, ctx);
    assert.equal(restoredRes, undefined);
  });

  it("returns undefined in context hook when session_kept_images is 0", () => {
    const cwd = createTempProject({
      pre_compaction_elision: true,
      session_kept_images: 0,
    });
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    } as any;
    registerPreCompactionElision(pi);

    const messages: any[] = [
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
      makeToolResult("tc-4", [makeImg("4")]),
      makeToolResult("tc-5", [makeImg("5")]),
      makeToolResult("tc-6", [makeImg("6")]),
      makeToolResult("tc-7", [makeImg("7")]),
      makeToolResult("tc-8", [makeImg("8")]),
    ];
    const ctx = { cwd, getContextUsage: () => ({ percent: 20, tokens: 2000, contextWindow: 10000 }) };
    const res = handlers.get("context")![0]({ type: "context", messages }, ctx);
    assert.equal(res, undefined);
  });
});

// ── 2. Assistant content sanitization ─────────────────────────────────────────

describe("sanitizeAssistantMessageContent (#1577)", () => {
  it("leaves healthy messages untouched with exact reference", () => {
    const userMsg = makeUser("hello");
    const assistantMsg = makeAssistant([
      { type: "thinking", thinking: "pondering", thinkingSignature: "sig-1" },
      { type: "text", text: "hi" },
      { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
    ]);

    const userRes = sanitizeAssistantMessageContent(userMsg);
    assert.equal(userRes.changed, false);
    assert.equal(userRes.message, userMsg);

    const assistantRes = sanitizeAssistantMessageContent(assistantMsg);
    assert.equal(assistantRes.changed, false);
    assert.equal(assistantRes.message, assistantMsg);
  });

  it("drops malformed non-object or untyped content items copy-on-write", () => {
    const originalContent = [
      null,
      undefined,
      "stray-string",
      42,
      ["nested"],
      { noType: true },
      { type: "text", text: "valid" },
    ];
    const msg = makeAssistant(originalContent);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.droppedItems, 6);
    assert.deepEqual(res.message.content, [{ type: "text", text: "valid" }]);
    assert.equal(msg.content, originalContent);
  });

  it("repairs non-string text parts to empty string without mutating original", () => {
    const originalContent = [
      { type: "text", text: null },
      { type: "text", text: 123 },
      { type: "text", text: "valid" },
    ];
    const msg = makeAssistant(originalContent);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.repairedTextParts, 2);
    assert.deepEqual(res.message.content, [
      { type: "text", text: "" },
      { type: "text", text: "" },
      { type: "text", text: "valid" },
    ]);
    assert.equal(msg.content[0].text, null);
  });

  it("restores redacted thinking placeholder while preserving redacted_thinking conversion in Vertex Claude", () => {
    const msg = makeAssistant([
      { type: "thinking", thinking: undefined, thinkingSignature: "enc-redacted-payload", redacted: true },
      { type: "text", text: "answer" },
    ]);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.repairedThinkingParts, 1);
    assert.deepEqual(res.message.content[0], {
      type: "thinking",
      thinking: REDACTED_THINKING_PLACEHOLDER,
      thinkingSignature: "enc-redacted-payload",
      redacted: true,
    });

    const converted = convertMessages([res.message], { id: "claude-sonnet-4-6" } as any);
    assert.deepEqual(converted[0].content[0], {
      type: "redacted_thinking",
      data: "enc-redacted-payload",
    });
  });

  it("restores signed omitted thinking to empty string without sending modified signed text to Vertex Claude", () => {
    const msg = makeAssistant([
      { type: "thinking", thinking: undefined, thinkingSignature: "orig-sig-abc" },
      { type: "text", text: "answer" },
    ]);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.repairedThinkingParts, 1);
    assert.deepEqual(res.message.content[0], {
      type: "thinking",
      thinking: "",
      thinkingSignature: "orig-sig-abc",
    });

    const converted = convertMessages([res.message], { id: "claude-sonnet-4-6" } as any);
    assert.equal(converted[0].content.some((b: any) => b.type === "thinking"), false);
    assert.deepEqual(converted[0].content, [{ type: "text", text: "answer" }]);
  });

  it("drops malformed non-string thinking parts that lack a valid redacted or omitted signature", () => {
    const msg = makeAssistant([
      { type: "thinking", thinking: null },
      { type: "thinking", thinking: 99, thinkingSignature: "" },
      { type: "thinking", thinking: 99, thinkingSignature: "orig-sig-corrupt" },
      { type: "text", text: "ok" },
    ]);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.droppedItems, 3);
    assert.equal(res.repairedThinkingParts, 0);
    assert.deepEqual(res.message.content, [{ type: "text", text: "ok" }]);
  });

  it("repairs non-array assistant content safely", () => {
    const nullContentMsg = makeAssistant(null);
    const resNull = sanitizeAssistantMessageContent(nullContentMsg);
    assert.equal(resNull.changed, true);
    assert.deepEqual(resNull.message.content, []);

    const stringContentMsg = makeAssistant("recovered text");
    const resStr = sanitizeAssistantMessageContent(stringContentMsg);
    assert.equal(resStr.changed, true);
    assert.deepEqual(resStr.message.content, [{ type: "text", text: "recovered text" }]);
  });
});

// ── 3. Interrupted tool-call detection, auto-repair & /repair ─────────────────

describe("interrupted tool-call recovery & self-healing (#1577)", () => {
  it("finds dangling tool calls lacking a matching toolResult", () => {
    const messages: any[] = [
      makeUser("run command"),
      makeAssistant(
        [
          { type: "toolCall", id: "tc-ok", name: "read", arguments: {} },
          { type: "toolCall", id: "tc-hung", name: "bash", arguments: {} },
        ],
        "toolUse",
      ),
      makeToolResult("tc-ok", [{ type: "text", text: "ok" }], "read"),
      makeUser("are you still there?"),
    ];

    const found = findInterruptedToolCalls(messages);
    assert.deepEqual(found, [{ assistantIndex: 1, callId: "tc-hung", toolName: "bash" }]);
  });

  it("closes dangling tool calls after completed siblings without mutating input", () => {
    const messages: any[] = [
      makeUser("run command"),
      makeAssistant(
        [
          { type: "toolCall", id: "tc-ok", name: "read", arguments: {} },
          { type: "toolCall", id: "tc-hung", name: "bash", arguments: {} },
        ],
        "toolUse",
      ),
      makeToolResult("tc-ok", [{ type: "text", text: "ok" }], "read"),
      makeUser("are you still there?"),
    ];

    const repaired = repairInterruptedToolCalls(messages, { timestamp: 9999 });
    assert.equal(repaired.changed, true);
    assert.equal(repaired.messages.length, 5);
    assert.equal(messages.length, 4);

    assert.equal((repaired.messages[2] as any).toolCallId, "tc-ok");
    assert.deepEqual(
      repaired.messages[3],
      createInterruptedToolResultMessage("tc-hung", "bash", 9999),
    );
    assert.equal((repaired.messages[3] as any).isError, true);
    assert.equal((repaired.messages[3] as any).content[0].text, INTERRUPTED_TOOL_RESULT_TEXT);
    assert.equal((repaired.messages[4] as any).role, "user");
  });

  it("skips tool calls inside aborted assistant messages so pi-ai never receives orphan tool results", () => {
    const messages: any[] = [
      makeUser("start command"),
      makeAssistant(
        [{ type: "toolCall", id: "tc-aborted", name: "bash", arguments: { command: "ls" } }],
        "aborted",
      ),
      makeUser("try again"),
    ];

    assert.deepEqual(findInterruptedToolCalls(messages), []);
    const repaired = repairInterruptedToolCalls(messages);
    assert.equal(repaired.changed, false);
    assert.equal(repaired.messages, messages);
  });

  it("skips tool calls inside errored assistant messages", () => {
    const messages: any[] = [
      makeUser("start command"),
      makeAssistant(
        [{ type: "toolCall", id: "tc-errored", name: "bash", arguments: {} }],
        "error",
      ),
      makeUser("retry"),
    ];

    assert.deepEqual(findInterruptedToolCalls(messages), []);
    const repaired = repairInterruptedToolCalls(messages);
    assert.equal(repaired.changed, false);
    assert.equal(repaired.messages, messages);
  });

  it("closes trailing dangling tool call using legacy toolName field", () => {
    const messages: any[] = [
      makeUser("do work"),
      makeAssistant([{ type: "toolCall", id: "tc-tail", toolName: "legacy_tool", arguments: {} }], "toolUse"),
    ];

    const repaired = repairInterruptedToolCalls(messages, { timestamp: 1234 });
    assert.equal(repaired.changed, true);
    assert.equal(repaired.messages.length, 3);
    assert.equal((repaired.messages[2] as any).role, "toolResult");
    assert.equal((repaired.messages[2] as any).toolCallId, "tc-tail");
    assert.equal((repaired.messages[2] as any).toolName, "legacy_tool");
  });

  it("returns original reference when no interrupted tool calls exist", () => {
    const messages: any[] = [
      makeUser("hi"),
      makeAssistant([{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} }], "toolUse"),
      makeToolResult("tc-1", [{ type: "text", text: "done" }], "bash"),
    ];
    const repaired = repairInterruptedToolCalls(messages);
    assert.equal(repaired.changed, false);
    assert.equal(repaired.messages, messages);
  });

  it("selfHealSessionMessages repairs malformed content alongside interrupted tool calls", () => {
    const messages: any[] = [
      makeUser("go"),
      makeAssistant(
        [
          null,
          { type: "thinking", thinking: undefined, thinkingSignature: "enc-sig", redacted: true },
          { type: "text", text: undefined },
          { type: "toolCall", id: "tc-orphan", name: "write", arguments: {} },
        ],
        "toolUse",
      ),
    ];

    const healed = selfHealSessionMessages(messages, { timestamp: 5000 });
    assert.equal(healed.changed, true);
    assert.equal(healed.sanitizedAssistants, 1);
    assert.equal(healed.droppedItems, 1);
    assert.equal(healed.repairedTextParts, 1);
    assert.equal(healed.repairedThinkingParts, 1);
    assert.equal(healed.repairedToolCalls.length, 1);
    assert.equal(healed.messages.length, 3);
    assert.equal((healed.messages[1] as any).content.length, 3);
    assert.equal((healed.messages[2] as any).toolCallId, "tc-orphan");
  });

  it("repairSessionJsonl repairs active branch orphans while ignoring dead branches", () => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, message: makeUser("start") }),
      JSON.stringify({ type: "message", id: "dead-res", parentId: "u1", message: makeToolResult("tc-orphan", [{ type: "text", text: "dead" }]) }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: makeAssistant(
          [
            { type: "text", text: null },
            { type: "toolCall", id: "tc-1", name: "read", arguments: {} },
            { type: "toolCall", id: "tc-orphan", name: "bash", arguments: {} },
          ],
          "toolUse",
        ),
      }),
      JSON.stringify({ type: "message", id: "r1", parentId: "a1", message: makeToolResult("tc-1", [{ type: "text", text: "ok" }], "read") }),
      JSON.stringify({ type: "message", id: "u2", parentId: "r1", message: makeUser("continue") }),
    ];

    let seq = 0;
    const repaired = repairSessionJsonl(lines.join("\n") + "\n", {
      nowIso: "2026-01-01T00:01:00.000Z",
      nowMs: 7777,
      idGen: () => `syn-${++seq}`,
    });

    assert.equal(repaired.changed, true);
    assert.equal(repaired.sanitizedAssistants, 1);
    assert.deepEqual(repaired.repairedToolCalls, [{ assistantIndex: 1, callId: "tc-orphan", toolName: "bash" }]);

    const parsed = repaired.content.trim().split("\n").map((l) => JSON.parse(l));
    const a1 = parsed.find((e) => e.id === "a1");
    assert.equal(a1.message.content[0].text, "");

    const syn = parsed.find((e) => e.id === "syn-1");
    assert.ok(syn);
    assert.equal(syn.parentId, "r1");
    assert.equal(syn.message.role, "toolResult");
    assert.equal(syn.message.toolCallId, "tc-orphan");

    const u2 = parsed.find((e) => e.id === "u2");
    assert.equal(u2.parentId, "syn-1");

    const second = repairSessionJsonl(repaired.content);
    assert.equal(second.changed, false);
  });

  it("registerSessionValidation self-heals corrupted context messages", () => {
    const { logger, entries } = createFakeLogger();
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand() {},
    } as any;

    registerSessionValidation(pi, {
      checkPiVersion: () => ({ ok: true, installed: "1.7.0", required: "1.7.0" }),
      log: logger,
    });

    const cleanMessages = [makeUser("hi"), makeAssistant([{ type: "text", text: "ok" }])];
    assert.equal(handlers.get("context")![0]({ type: "context", messages: cleanMessages }), undefined);

    const brokenMessages = [
      makeUser("hi"),
      makeAssistant(
        [
          { type: "text", text: null },
          { type: "toolCall", id: "tc-broken", name: "bash", arguments: {} },
        ],
        "toolUse",
      ),
    ];
    const healedRes = handlers.get("context")![0]({ type: "context", messages: brokenMessages });
    assert.ok(healedRes?.messages);
    assert.equal(healedRes.messages.length, 3);
    assert.equal(healedRes.messages[1].content[0].text, "");
    assert.equal(healedRes.messages[2].toolCallId, "tc-broken");
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "session_self_healed_context"));
  });

  it("registerSessionValidation logs structured diagnostics on session_start resume", async () => {
    const { logger, entries } = createFakeLogger();
    const handlers = new Map<string, Handler[]>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand() {},
    } as any;

    registerSessionValidation(pi, {
      checkPiVersion: () => ({ ok: true, installed: "1.7.0", required: "1.7.0" }),
      log: logger,
    });

    await handlers.get("session_start")![0](
      { type: "session_start", reason: "resume" },
      {
        hasUI: false,
        cwd: process.cwd(),
        ui: { notify: () => {} },
        sessionManager: {
          getBranch: () => [
            { type: "message", id: "u1", message: makeUser("hi") },
            {
              type: "message",
              id: "a1",
              message: makeAssistant(
                [{ type: "toolCall", id: "tc-resume-orphan", name: "bash", arguments: {} }],
                "toolUse",
              ),
            },
          ],
        },
      },
    );
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "session_start_self_heal_detected"));
  });

  it("repair command handler rewrites orphaned tool calls to the session file on disk", async () => {
    const dir = createTempProject();
    const sessionFile = path.join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sess-cmd", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, message: makeUser("run") }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: makeAssistant([{ type: "toolCall", id: "tc-cmd-orphan", name: "bash", arguments: {} }], "toolUse"),
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join("\n") + "\n", "utf-8");

    const { logger } = createFakeLogger();
    const commands = new Map<string, any>();
    const pi = {
      on() {},
      registerCommand(name: string, def: any) {
        commands.set(name, def);
      },
    } as any;

    registerSessionValidation(pi, {
      checkPiVersion: () => ({ ok: true, installed: "1.7.0", required: "1.7.0" }),
      log: logger,
    });

    const notifications: Array<{ msg: string; level: string }> = [];
    const switchedTo: string[] = [];
    await commands.get("repair").handler("", {
      sessionManager: { getSessionFile: () => sessionFile },
      ui: { notify: (msg: string, level: string) => notifications.push({ msg, level }) },
      switchSession: async (target: string) => {
        switchedTo.push(target);
      },
    });

    const rewritten = fs.readFileSync(sessionFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    const synthetic = rewritten.find((e) => e.message?.role === "toolResult" && e.message?.toolCallId === "tc-cmd-orphan");
    assert.ok(synthetic, "synthetic toolResult must be persisted to session file");
    assert.equal(synthetic.parentId, "a1");
    assert.deepEqual(switchedTo, [sessionFile]);
    assert.equal(notifications.length, 1);
  });

  it("repair command handler emits session_file_repaired structured log entry", async () => {
    const dir = createTempProject();
    const sessionFile = path.join(dir, "session-log.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sess-log", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, message: makeUser("run") }),
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: makeAssistant([{ type: "toolCall", id: "tc-log-orphan", name: "bash", arguments: {} }], "toolUse"),
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join("\n") + "\n", "utf-8");

    const { logger, entries } = createFakeLogger();
    const commands = new Map<string, any>();
    const pi = {
      on() {},
      registerCommand(name: string, def: any) {
        commands.set(name, def);
      },
    } as any;

    registerSessionValidation(pi, {
      checkPiVersion: () => ({ ok: true, installed: "1.7.0", required: "1.7.0" }),
      log: logger,
    });

    await commands.get("repair").handler("", {
      sessionManager: { getSessionFile: () => sessionFile },
      ui: { notify: () => {} },
      switchSession: async () => {},
    });

    const logEntry = entries.find((e) => e.level === "info" && e.args[0] === "session_file_repaired");
    assert.ok(logEntry, "session_file_repaired info log must be emitted");
    assert.deepEqual(logEntry!.args[1], {
      sessionFile,
      repairedToolCalls: 1,
      sanitizedAssistants: 0,
    });
  });
});

// ── 4. Settings schema & PiDash parity ────────────────────────────────────────

describe("session_kept_images settings & PiDash parity (#1577)", () => {
  it("declares session_kept_images schema in settings-keys.json", () => {
    const def = SETTINGS_KEYS.session_kept_images;
    assert.ok(def, "session_kept_images must exist in settings-keys.json");
    assert.equal(def.type, "int");
    assert.equal(def.env, "PI_SESSION_KEPT_IMAGES");
    assert.equal(def.default, 4);
    assert.equal(def.min, 0);
    assert.equal(def.max, 32);
    assert.equal(def.group, "Session");

    const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "pi-config-settings.example.json"), "utf-8"));
    assert.equal(example.session_kept_images, 4);
  });

  it("enforces bounds 0..32 across all settings validators", () => {
    for (const valid of [0, 1, 4, 32]) {
      assert.deepEqual(validateSetting("session_kept_images", valid), { ok: true, value: valid });
      assert.deepEqual(parseSettingInput("session_kept_images", String(valid)), { ok: true, value: valid });
      assert.equal(validateSettingValue("session_kept_images", valid), null);
      assert.deepEqual(
        parseTypedSetting(String(valid), { key: "session_kept_images", ...SETTINGS_KEYS.session_kept_images } as any),
        { value: valid },
      );
    }

    for (const invalid of [-1, 33, 2.5]) {
      assert.equal(validateSetting("session_kept_images", invalid).ok, false);
      assert.equal(parseSettingInput("session_kept_images", String(invalid)).ok, false);
      assert.ok(validateSettingValue("session_kept_images", invalid));
      assert.ok(
        parseTypedSetting(String(invalid), { key: "session_kept_images", ...SETTINGS_KEYS.session_kept_images } as any).error,
      );
    }
  });

  it("exposes session_kept_images across settings surfaces", () => {
    const cwd = createTempProject({ session_kept_images: 8 });
    assert.equal(getSetting(cwd, "session_kept_images"), 8);

    const payload = buildSettingsPayload(cwd, "project");
    const entry = payload.keys.find((k) => k.key === "session_kept_images");
    assert.ok(entry);
    assert.equal(entry!.group, "Session");
    assert.equal(entry!.default, 4);
    assert.equal(entry!.min, 0);
    assert.equal(entry!.max, 32);
    assert.equal(entry!.effective, 8);
    assert.equal(entry!.source, "P");

    const apiResult = collectSettings(cwd, "Session", null);
    const apiEntry = apiResult.settings.find((s) => s.key === "session_kept_images");
    assert.ok(apiEntry);
    assert.equal(apiEntry!.effective, 8);
    assert.equal(apiEntry!.scopes.project, 8);
    assert.equal(apiEntry!.scopes.default, 4);
    assert.equal(apiEntry!.env_var, "PI_SESSION_KEPT_IMAGES");
  });
});
