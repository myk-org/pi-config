import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  toCronStatusTaskView,
} from "../../../extensions/orchestrator/cron-status-format.ts";
import { openCronStatusOverlay } from "../../../extensions/orchestrator/cron-status-ui.ts";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";

const typeText = (text: string): string[] => [...text];
const replaceField = (text: string): string[] => ["\r", "\x15", ...typeText(text), "\r"];

/** Only input handling is exercised: `ctx.ui.custom` is mocked so the real OverlayListDashboard
 *  receives the keystrokes, which is where `p` lives (#1089). */
function makeCtx(keys: string[] = ["p"]) {
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  const frames: string[] = [];
  const stats = { customCalls: 0 };
  // `close` is fed last so a test that presses a key the overlay ignores still closes.
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    stats.customCalls += 1;
    return fakeCustom(factory, [...keys, "close"], {
      onKey: (_k, _d, comp) => { frames.push((comp.render?.(100) ?? []).join("\n")); },
    });
  }) satisfies ExtensionUIContext["custom"];
  const ctx = fakeCommandCtx({
    notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }),
    custom,
  });
  const models = [{ id: "claude-a", provider: "anthropic" }, { id: "gemini-2.5-flash", provider: "google" }, { id: "gemini-2.5-pro", provider: "google" }];
  (ctx as any).modelRegistry = { getAvailable: () => models };
  return { ctx, notifications, frames, stats };
}

/** One view per distinct id: the overlay row id is the scope-qualified key, so a helper that
 *  reused one overlayId would give every row the same id and make multi-select untestable. */
const row = (overrides: Record<string, unknown> = {}) => {
  const id = String(overrides.id ?? "1");
  return toCronStatusTaskView(
    { id, description: "x", task: "y", createdAt: 0, ...overrides } as any,
    { overlayId: `session:${id}` },
  );
};

describe("openCronStatusOverlay multi-select (#1087)", () => {
  const three = () => [row(), row({ id: "2" }), row({ id: "3" })];

  it("x removes exactly the selected crons and reports once", async () => {
    // Space #1, j, Space #2, j to #3 (not selected), x, y (confirm), close.
    const { ctx, notifications } = makeCtx([" ", "j", " ", "j", "x", "y"]);
    const removed: string[] = [];
    await openCronStatusOverlay(ctx, {
      listTasks: () => three().filter((r) => !removed.includes(r.id)),
      removeTask: (id) => { removed.push(id); return true; },
      togglePaused: () => ({ ok: true, paused: true }),
    });
    assert.deepEqual(removed, ["session:1", "session:2"], "the focused-but-unselected #3 is untouched");
    assert.deepEqual(notifications, [{ message: "removed 2 crons", level: "info" }]);
  });
});

describe("openCronStatusOverlay scope filter, persist toggle, add and edit (#1392)", () => {

  it("keeps the model when the picker is confirmed or left without a choice", async () => {
    for (const [model, keys] of [
      ["google/gemini-2.5-pro", ["\r", "\r", "\r"]], // provider, then model
      ["gemini-2.5-pro", ["\r", "\r"]],              // a bare id has no provider to open
      ["google/gemini-2.5-pro", ["\r", "\r", "\x1b", "\x1b"]],
    ] as const) {
      const existing = { ...row({ id: "1", intervalMs: 60_000, model }), isLocal: true };
      const { ctx } = makeCtx(["e", "j", "j", "j", "j", ...keys, "\x13"]);
      let edits = 0;
      await openCronStatusOverlay(ctx, {
        listTasks: () => [existing],
        removeTask: () => true,
        togglePaused: () => ({ ok: true, paused: false }),
        editTask: (id) => { edits += 1; return { ok: true, id }; },
      });
      assert.equal(edits, 0, `${model} ${JSON.stringify(keys)}`);
    }
  });

  it("sends only the changed field patch on single-field edit", async () => {
    const edited: Array<[string, any]> = [];
    const existing = {
      ...row({ id: "1", description: "Keep desc", task: "Keep prompt", intervalMs: 60_000, model: "google/gemini-2.5-flash" }),
      isLocal: true,
    };
    const { ctx, stats } = makeCtx([
      "e",
      "j", ...replaceField("15m"), // navigate directly to Schedule (field 1)
      "\x13",
    ]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [existing],
      removeTask: () => true,
      togglePaused: () => ({ ok: true, paused: false }),
      editTask: (id, patch) => {
        edited.push([id, patch]);
        return { ok: true, id };
      },
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(edited, [["session:1", { interval_seconds: 900 }]]);
  });

  it("does not call removeTask when bulk cron deletion is cancelled on Esc", async () => {
    const removed: string[] = [];
    const { ctx, stats } = makeCtx([" ", "j", " ", "x", "\x1b"]);
    await openCronStatusOverlay(ctx, {
      listTasks: () => [row({ id: "1" }), row({ id: "2" }), row({ id: "3" })],
      removeTask: (id) => {
        removed.push(id);
        return true;
      },
      togglePaused: () => ({ ok: true, paused: false }),
    });
    assert.equal(stats.customCalls, 1);
    assert.deepEqual(removed, []);
  });
});
