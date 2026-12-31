/**
 * Unit tests for session self-healing & old tool-result image pruning (issue #1577).
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  clearSettingsCache,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  PRUNED_IMAGE_PLACEHOLDER,
  pruneOldToolResultImages,
  registerToolResultImagePruning,
} from "../../../extensions/orchestrator/tool-result-images.js";
import {
  createInterruptedToolResultMessage,
  findInterruptedToolCalls,
  INTERRUPTED_TOOL_RESULT_TEXT,
  REDACTED_THINKING_PLACEHOLDER,
  registerSessionValidation,
  repairInterruptedToolCalls,
  repairSessionJsonl,
  sanitizeAssistantMessageContent,
} from "../../../extensions/orchestrator/session-validation.js";
import { convertMessages } from "../../../packages/pi-vertex-claude/index.js";
import type { Logger } from "../../../extensions/shared/logger.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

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

  it("prunes images in discrete batches in context hook to preserve prompt-cache prefixes", () => {
    const cwd = createTempProject({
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
    registerToolResultImagePruning(pi, { log: logger });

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
});

// ── 2. Assistant content sanitization ─────────────────────────────────────────

describe("sanitizeAssistantMessageContent (#1577)", () => {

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
});
