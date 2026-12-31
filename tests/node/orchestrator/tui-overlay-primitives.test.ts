import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  InOverlayConfirmView,
  InOverlayFormView,
} from "../../../extensions/shared/tui-overlay-primitives.ts";
import { fakeTheme } from "../helpers/fake-tui.js";


function sendText(comp: Component, text: string): void {
  for (const ch of text) comp.handleInput?.(ch);
}

// ── 3. InOverlayFormView (Explicit Save) ─────────────────────────────

describe("InOverlayFormView (Explicit Save)", () => {

  it("blocks Explicit Save on per-field or form-level validation errors and focuses first invalid field", () => {
    const saved: Array<Record<string, unknown>> = [];
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Create Cron",
      fields: [
        { key: "name", label: "Name", type: "text", value: "", required: true },
        {
          key: "interval",
          label: "Interval",
          type: "number",
          value: 0,
          integer: true,
          min: 5,
          max: 100,
        },
      ],
      validateForm: (vals) =>
        vals.name === "forbidden" ? "Name is reserved" : undefined,
      onSave: (vals) => saved.push(vals),
      onCancel: () => {},
    });

    // Attempt Ctrl+S with empty required name and out-of-range interval
    form.handleInput("\x13"); // Ctrl+S
    assert.equal(saved.length, 0);
    assert.equal(form.getErrors().name, "Required");
    assert.equal(form.getErrors().interval, "Minimum: 5");
    const errFrame = form.render(50).join("\n");
    assert.ok(errFrame.includes("⚠ Required"));
    assert.ok(errFrame.includes("⚠ Minimum: 5"));

    // Fix name to "forbidden" (passes field validation, triggers form error)
    form.handleInput("\r");
    sendText(form, "forbidden");
    form.handleInput("\r");

    // Fix interval to 10
    form.handleInput("j");
    form.handleInput("\r");
    form.handleInput("\x7f");
    sendText(form, "10");
    form.handleInput("\r");

    // Press `s` (explicit save shortcut in nav mode) -> blocked by validateForm
    form.handleInput("s");
    assert.equal(saved.length, 0);
    assert.ok(form.render(60).join("\n").includes("Name is reserved"));

    // Edit name back up to "daily" and hit Ctrl+S directly while inline editing!
    form.handleInput("k");
    form.handleInput("\r");
    for (let i = 0; i < "forbidden".length; i++) form.handleInput("\x7f");
    sendText(form, "daily");
    form.handleInput("\x13"); // Ctrl+S commits active field & saves
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], { name: "daily", interval: 10 });
  });

  it("discards draft edits on Esc or [ Cancel ] without calling onSave, and wraps footer at 40 cols", () => {
    let saved = 0;
    let cancelled = 0;
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Edit",
      fields: [{ key: "host", label: "Host", type: "text", value: "a.local" }],
      onSave: () => { saved++; },
      onCancel: () => { cancelled++; },
    });

    const narrow = form.render(40);
    assert.ok(narrow.join("\n").includes("Esc discard"));
    for (const line of narrow) assert.ok(visibleWidth(line) <= 40);

    // Edit field then press Esc in nav mode -> discard
    form.handleInput("\r");
    sendText(form, ".changed");
    form.handleInput("\r");
    assert.equal(form.isDirty(), true);
    form.handleInput("\x1b");
    assert.equal(saved, 0);
    assert.equal(cancelled, 1);
  });

  it("masks secret fields both at rest and during inline editing without exposing cleartext", () => {
    const saved: Array<Record<string, unknown>> = [];
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Auth",
      fields: [{ key: "token", label: "Token", type: "text", value: "top-secret-123", secret: true }],
      onSave: (vals) => saved.push(vals),
      onCancel: () => {},
    });

    const atRest = form.render(60).join("\n");
    assert.ok(!atRest.includes("top-secret-123"), "secret must be masked at rest");
    assert.ok(atRest.includes("••••"));

    // Enter inline edit mode and type extra chars — cleartext must NEVER appear in rendered frame
    form.handleInput("\r");
    sendText(form, "-xyz");
    const whileEditing = form.render(60).join("\n");
    assert.ok(!whileEditing.includes("top-secret-123"), "existing secret must stay masked while editing");
    assert.ok(!whileEditing.includes("-xyz"), "newly typed secret chars must stay masked while editing");
    assert.ok(whileEditing.includes("•".repeat("top-secret-123-xyz".length)));

    // Commit and Explicit Save still preserves the real edited secret value
    form.handleInput("\x13");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].token, "top-secret-123-xyz");
  });

  it("keeps form open with inline error banner when onSave returns an error string", () => {
    const saved: Array<Record<string, unknown>> = [];
    let cancelled = 0;
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Edit Cron",
      fields: [
        { key: "model", label: "Model", type: "text", value: "default/model" },
        { key: "desc", label: "Desc", type: "text", value: "keep me" },
      ],
      onSave: (vals) => {
        saved.push(vals);
        if (vals.model === "bad/model") return "Backend rejected model";
        return undefined;
      },
      onCancel: () => { cancelled++; },
    });

    // Edit model to a failing value and attempt Explicit Save
    form.handleInput("\r");
    form.handleInput("\x15"); // clear field
    sendText(form, "bad/model");
    form.handleInput("\r");
    form.handleInput("\x13");

    assert.equal(saved.length, 1);
    assert.equal(cancelled, 0);
    assert.ok(form.render(60).join("\n").includes("Backend rejected model"), "renders onSave error banner");
    assert.deepEqual(form.getValues(), { model: "bad/model", desc: "keep me" }, "draft values stay intact");
    assert.equal(form.isDirty(), true);

    // Editing a field clears the error banner
    form.handleInput("\r");
    form.handleInput("\x15");
    sendText(form, "good/model");
    form.handleInput("\r");
    assert.ok(!form.render(60).join("\n").includes("Backend rejected model"), "editing clears prior save error");

    // Next save succeeds
    form.handleInput("\x13");
    assert.equal(saved.length, 2);
    assert.deepEqual(saved[1], { model: "good/model", desc: "keep me" });
    assert.ok(!form.render(60).join("\n").includes("Backend rejected model"));
  });
});

// ── 4. InOverlayConfirmView, InOverlayChoiceView, InOverlayInputView ─

describe("InOverlayConfirmView, InOverlayChoiceView, InOverlayInputView", () => {
  it("InOverlayConfirmView (Yes/No): destructive defaults to Cancel; arrows/y/n/Esc work", () => {
    let confirmed = 0;
    let cancelled = 0;
    const view = new InOverlayConfirmView(fakeTheme(), {
      title: "Delete Peer",
      message: "Really remove worker-1?",
      destructive: true,
      onConfirm: () => { confirmed++; },
      onCancel: () => { cancelled++; },
    });

    // Default focus on destructive is Cancel: Enter cancels
    view.handleInput("\r");
    assert.equal(confirmed, 0);
    assert.equal(cancelled, 1);

    // Switch to Confirm and press Enter
    view.handleInput("\x1b[C"); // Right arrow
    view.handleInput("\r");
    assert.equal(confirmed, 1);

    // Shortcuts y / n / Esc
    view.handleInput("y");
    assert.equal(confirmed, 2);
    view.handleInput("n");
    assert.equal(cancelled, 2);
    view.handleInput("\x1b");
    assert.equal(cancelled, 3);
  });

  it("InOverlayConfirmView (typed token): requires exact token and routes y/n to input", () => {
    let confirmed = 0;
    let cancelled = 0;
    const view = new InOverlayConfirmView(fakeTheme(), {
      title: "Destroy",
      message: "Type token to confirm",
      destructive: true,
      confirmToken: "sync",
      onConfirm: () => { confirmed++; },
      onCancel: () => { cancelled++; },
    });

    // Wrong text shows error without confirming
    sendText(view, "wrong");
    view.handleInput("\r");
    assert.equal(confirmed, 0);
    assert.ok(view.render(60).join("\n").includes('Type "sync" to confirm'));

    // Clear and type "sync" (contains 'y' and 'n' — must NOT fire Yes/No shortcuts!)
    for (let i = 0; i < 5; i++) view.handleInput("\x7f");
    sendText(view, "sync");
    assert.equal(confirmed, 0);
    assert.equal(cancelled, 0);

    view.handleInput("\r");
    assert.equal(confirmed, 1);

    view.handleInput("\x1b");
    assert.equal(cancelled, 1);
  });
});
