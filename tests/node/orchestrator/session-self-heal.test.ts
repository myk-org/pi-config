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

function makeAssistant(content: any): any {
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
    stopReason: "stop",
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
  it("keeps the 4 most recent tool-result images by default and replaces older ones with placeholder", () => {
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
    assert.equal(res.prunedCount, 2);
    assert.equal(res.keptCount, 4);

    // Oldest two pruned with exact placeholder; text sibling preserved
    assert.deepEqual((res.messages[1] as any).content[0], { type: "text", text: "shot 1" });
    assert.deepEqual((res.messages[1] as any).content[1], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.deepEqual((res.messages[2] as any).content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });

    // Most recent 4 untouched (exact original object references)
    for (let idx = 3; idx <= 6; idx++) {
      assert.equal(res.messages[idx], messages[idx]);
      assert.equal((res.messages[idx] as any).content[0].type, "image");
    }

    // Input never mutated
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

  it("preserves user-attached images and excludes them from the keptImages budget", () => {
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

    // User messages untouched
    assert.equal(res.messages[0], messages[0]);
    assert.equal((res.messages[0] as any).content[1], userImg1);
    assert.equal(res.messages[3], messages[3]);
    assert.equal((res.messages[3] as any).content[1], userImg2);

    // Only oldest toolResult image pruned
    assert.deepEqual((res.messages[1] as any).content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal((res.messages[2] as any).content[0].type, "image");
    assert.equal((res.messages[4] as any).content[0].type, "image");
  });

  it("disables pruning when keptImages is 0 and returns the exact original reference", () => {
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

  it("returns original reference unchanged when tool-result image count <= keptImages", () => {
    const messages: any[] = [
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
    ];

    const res = pruneOldToolResultImages(messages, { keptImages: 4 });
    assert.equal(res.changed, false);
    assert.equal(res.messages, messages);
    assert.equal(res.prunedCount, 0);
  });

  it("wires session_kept_images in registerPreCompactionElision context hook even when text elision is off", () => {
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

    const messages: any[] = [
      makeUser("check screenshots"),
      makeToolResult("tc-1", [makeImg("1")]),
      makeToolResult("tc-2", [makeImg("2")]),
      makeToolResult("tc-3", [makeImg("3")]),
    ];
    const ctx = { cwd, getContextUsage: () => ({ percent: 10, tokens: 1000, contextWindow: 10000 }) };
    const res = handlers.get("context")![0]({ type: "context", messages }, ctx);

    assert.ok(res?.messages);
    assert.deepEqual(res.messages[1].content[0], { type: "text", text: PRUNED_IMAGE_PLACEHOLDER });
    assert.equal(res.messages[2].content[0].type, "image");
    assert.equal(res.messages[3].content[0].type, "image");
    assert.ok(entries.some((e) => e.level === "info" && e.args[0] === "session_old_tool_result_images_pruned"));
  });

  it("returns undefined in context hook when session_kept_images is 0 and text elision is below threshold", () => {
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
    ];
    const ctx = { cwd, getContextUsage: () => ({ percent: 20, tokens: 2000, contextWindow: 10000 }) };
    const res = handlers.get("context")![0]({ type: "context", messages }, ctx);
    assert.equal(res, undefined);
  });
});

// ── 2. Assistant content sanitization ─────────────────────────────────────────

describe("sanitizeAssistantMessageContent (#1577)", () => {
  it("leaves healthy assistant and non-assistant messages untouched with exact reference", () => {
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

  it("drops null/non-object items, repairs non-string text to empty string, and repairs/drops malformed thinking", () => {
    const originalContent = [
      null,
      undefined,
      "stray-string",
      42,
      ["nested"],
      { noType: true },
      { type: "text", text: null },
      { type: "text", text: 123 },
      { type: "thinking", thinking: undefined, thinkingSignature: "enc-sig-abc" },
      { type: "thinking", thinking: null },
      { type: "thinking", thinking: 99, thinkingSignature: "" },
      { type: "text", text: "valid" },
    ];
    const msg = makeAssistant(originalContent);

    const res = sanitizeAssistantMessageContent(msg);
    assert.equal(res.changed, true);
    assert.equal(res.droppedItems, 8); // 6 non-object/no-type + 2 malformed thinking without signature
    assert.equal(res.repairedTextParts, 2);
    assert.equal(res.repairedThinkingParts, 1);

    assert.deepEqual(res.message.content, [
      { type: "text", text: "" },
      { type: "text", text: "" },
      { type: "thinking", thinking: REDACTED_THINKING_PLACEHOLDER, thinkingSignature: "enc-sig-abc" },
      { type: "text", text: "valid" },
    ]);

    // Copy-on-write: original message and content untouched
    assert.equal(msg.content, originalContent);
    assert.equal(msg.content[6].text, null);
    assert.equal(msg.content[8].thinking, undefined);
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
  it("finds and closes dangling tool calls without mutating inputs", () => {
    const messages: any[] = [
      makeUser("run command"),
      makeAssistant([
        { type: "toolCall", id: "tc-ok", name: "read", arguments: {} },
        { type: "toolCall", id: "tc-hung", name: "bash", arguments: {} },
      ]),
      makeToolResult("tc-ok", [{ type: "text", text: "ok" }], "read"),
      makeUser("are you still there?"),
    ];

    const found = findInterruptedToolCalls(messages);
    assert.deepEqual(found, [{ assistantIndex: 1, callId: "tc-hung", toolName: "bash" }]);

    const repaired = repairInterruptedToolCalls(messages, { timestamp: 9999 });
    assert.equal(repaired.changed, true);
    assert.equal(repaired.messages.length, 5);
    assert.equal(messages.length, 4); // original unchanged

    // Synthetic toolResult inserted right after completed sibling toolResult, before next user msg
    assert.equal((repaired.messages[2] as any).toolCallId, "tc-ok");
    assert.deepEqual(
      repaired.messages[3],
      createInterruptedToolResultMessage("tc-hung", "bash", 9999),
    );
    assert.equal((repaired.messages[3] as any).isError, true);
    assert.equal((repaired.messages[3] as any).content[0].text, INTERRUPTED_TOOL_RESULT_TEXT);
    assert.equal((repaired.messages[4] as any).role, "user");
  });

  it("closes trailing dangling tool call at end of transcript and supports legacy toolName field", () => {
    const messages: any[] = [
      makeUser("do work"),
      makeAssistant([{ type: "toolCall", id: "tc-tail", toolName: "legacy_tool", arguments: {} }]),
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
      makeAssistant([{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} }]),
      makeToolResult("tc-1", [{ type: "text", text: "done" }], "bash"),
    ];
    const repaired = repairInterruptedToolCalls(messages);
    assert.equal(repaired.changed, false);
    assert.equal(repaired.messages, messages);
  });

  it("selfHealSessionMessages combines assistant sanitization and interrupted tool-call repair", () => {
    const messages: any[] = [
      makeUser("go"),
      makeAssistant([
        null,
        { type: "thinking", thinking: undefined, thinkingSignature: "sig" },
        { type: "text", text: undefined },
        { type: "toolCall", id: "tc-orphan", name: "write", arguments: {} },
      ]),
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

  it("repairSessionJsonl reuses shared helpers on active branch, ignores dead branches, and reparents next entry", () => {
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "u1", parentId: null, message: makeUser("start") }),
      // Dead branch with a toolResult for tc-orphan that must NOT count for the active branch
      JSON.stringify({ type: "message", id: "dead-res", parentId: "u1", message: makeToolResult("tc-orphan", [{ type: "text", text: "dead" }]) }),
      // Active branch: assistant with malformed text + completed tc-1 + orphaned tc-orphan
      JSON.stringify({
        type: "message",
        id: "a1",
        parentId: "u1",
        message: makeAssistant([
          { type: "text", text: null },
          { type: "toolCall", id: "tc-1", name: "read", arguments: {} },
          { type: "toolCall", id: "tc-orphan", name: "bash", arguments: {} },
        ]),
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

    // Second pass is idempotent
    const second = repairSessionJsonl(repaired.content);
    assert.equal(second.changed, false);
  });

  it("wires context self-healing and session_start diagnostics in registerSessionValidation", async () => {
    const { logger, entries } = createFakeLogger();
    const handlers = new Map<string, Handler[]>();
    const commands = new Map<string, any>();
    const pi = {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerCommand(name: string, def: any) {
        commands.set(name, def);
      },
    } as any;

    registerSessionValidation(pi, {
      checkPiVersion: () => ({ ok: true, installed: "1.7.0", required: "1.7.0" }),
      log: logger,
    });

    assert.ok(commands.has("repair"));

    // Clean context returns undefined
    const cleanMessages = [makeUser("hi"), makeAssistant([{ type: "text", text: "ok" }])];
    const cleanRes = handlers.get("context")![0]({ type: "context", messages: cleanMessages });
    assert.equal(cleanRes, undefined);

    // Corrupted context self-heals and logs warning
    const brokenMessages = [
      makeUser("hi"),
      makeAssistant([
        { type: "text", text: null },
        { type: "toolCall", id: "tc-broken", name: "bash", arguments: {} },
      ]),
    ];
    const healedRes = handlers.get("context")![0]({ type: "context", messages: brokenMessages });
    assert.ok(healedRes?.messages);
    assert.equal(healedRes.messages.length, 3);
    assert.equal(healedRes.messages[1].content[0].text, "");
    assert.equal(healedRes.messages[2].toolCallId, "tc-broken");
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "session_self_healed_context"));

    // session_start inspects active branch and logs structured diagnostic on resume
    await handlers.get("session_start")![0](
      { type: "session_start", reason: "resume" },
      {
        hasUI: false,
        cwd: process.cwd(),
        ui: { notify: () => {} },
        sessionManager: {
          getBranch: () => [
            { type: "message", id: "u1", message: brokenMessages[0] },
            { type: "message", id: "a1", message: brokenMessages[1] },
          ],
        },
      },
    );
    assert.ok(entries.some((e) => e.level === "warn" && e.args[0] === "session_start_self_heal_detected"));
  });
});

// ── 4. Settings schema & PiDash parity ────────────────────────────────────────

describe("session_kept_images settings & PiDash parity (#1577)", () => {
  it("declares session_kept_images in settings-keys.json and pi-config-settings.example.json", () => {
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

  it("validates bounds 0..32 across project-settings, PiDash browser-ops, and SettingsPanel parser", () => {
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

  it("exposes session_kept_images via getSetting, PiDash SettingsPanel payload, and /api/settings", () => {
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
