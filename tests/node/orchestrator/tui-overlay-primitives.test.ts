import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initTheme, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, type Component } from "@earendil-works/pi-tui";
import {
  InOverlayChoiceView,
  InOverlayConfirmView,
  InOverlayFormView,
  InOverlayInputView,
  fitSubmenuLines,
  wrapFooterHints,
} from "../../../extensions/shared/tui-overlay-primitives.ts";
import {
  openListDetailOverlay,
  OverlayListDashboard,
  OverlayScrollDetail,
} from "../../../extensions/orchestrator/overlay-dashboard.ts";
import { OverlayActivityView } from "../../../extensions/orchestrator/overlay-activity-log.ts";
import { QaListOverlay } from "../../../extensions/orchestrator/qa-overlay.ts";
import { SettingsOverlay } from "../../../extensions/orchestrator/settings-tui.ts";
import {
  AgentOverridesSubmenu,
  InputSubmenu,
  NumberInputSubmenu,
  PickerSubmenu,
  SelectSubmenu,
  StringListSubmenu,
} from "../../../extensions/orchestrator/settings-tui-submenus.ts";
import { fakeCommandCtx } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

const ansiTheme = () =>
  fakeTheme({
    fg: (color, text) => {
      const codes: Record<string, string> = {
        dim: "\x1b[2m",
        accent: "\x1b[36m",
        success: "\x1b[32m",
        warning: "\x1b[33m",
        error: "\x1b[31m",
        muted: "\x1b[90m",
        text: "\x1b[37m",
        border: "\x1b[90m",
      };
      const open = codes[color] ?? "";
      return open ? `${open}${text}\x1b[0m` : text;
    },
  });

function sendText(comp: Component, text: string): void {
  for (const ch of text) comp.handleInput?.(ch);
}

// ── 1. wrapFooterHints ───────────────────────────────────────────────

describe("wrapFooterHints", () => {
  const longHints =
    "↑↓/jk select · Enter view · n add · e edit · t hub token · x delete · Esc close";

  it("wraps cleanly on ` · ` boundaries at narrow width (40 cols) with 2-space continuation indent", () => {
    const lines = wrapFooterHints(longHints, 40);
    assert.ok(lines.length >= 2, `expected multiline wrap at 40 cols, got ${lines.length}`);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 40, `line exceeds 40 cols: "${line}" (${visibleWidth(line)})`);
      assert.ok(line.startsWith("  "), `line missing 2-space indent: "${line}"`);
      assert.ok(!line.endsWith(" · "), `line must not leave trailing separator: "${line}"`);
    }
    const joined = lines.map((l) => l.trim()).join(" · ");
    assert.equal(joined, longHints, "every command segment preserved intact without truncation");
    assert.ok(lines.some((l) => l.includes("x delete")));
    assert.ok(lines.some((l) => l.includes("Esc close")));
  });

  it("wraps long bars cleanly at medium width (80 cols)", () => {
    const activityHints =
      "1 Roster · 2 Activity · ↑↓/jk scroll · f filter (All|Errors|Tools|Messages) · / search · Space follow · Enter detail · Esc close";
    const lines = wrapFooterHints(activityHints, 80);
    assert.equal(lines.length, 2);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 80);
      assert.ok(line.startsWith("  "));
    }
    assert.equal(lines.map((l) => l.trim()).join(" · "), activityHints);
  });

  it("keeps hints on a single line at wide width (140 cols)", () => {
    const lines = wrapFooterHints(longHints, 140);
    assert.equal(lines.length, 1);
    assert.equal(lines[0], `  ${longHints}`);
  });

  it("preserves outer ANSI SGR across line wraps and closes SGR cleanly on broken lines", () => {
    const styled = `\x1b[2m${longHints}\x1b[22m`;
    const lines = wrapFooterHints(styled, 40);
    assert.ok(lines.length >= 2);
    for (let i = 0; i < lines.length; i++) {
      assert.ok(visibleWidth(lines[i]) <= 40);
      assert.ok(lines[i].includes("\x1b[2m"), `line ${i} must preserve active dim style`);
      if (i < lines.length - 1) {
        assert.ok(lines[i].endsWith("\x1b[0m"), `broken line ${i} must reset SGR`);
      }
    }
    const plainJoined = lines.map((l) => stripTerminalSequences(l).trim()).join(" · ");
    assert.equal(plainJoined, longHints);
  });

  it("preserves per-segment ANSI colors with custom separator (settings legend)", () => {
    const t = ansiTheme();
    const legend = `${t.fg("success", "P")}=${t.fg("dim", "project")}  ${t.fg("warning", "E")}=${t.fg("dim", "env")}  ${t.fg("accent", "G")}=${t.fg("dim", "global")}  ${t.fg("dim", "D")}=${t.fg("dim", "default")}`;
    const lines = wrapFooterHints(legend, 26, { indent: "  ", separator: "  " });
    assert.ok(lines.length >= 2);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 26, `legend line exceeds 26 cols: ${visibleWidth(line)}`);
    }
    const plain = lines.map((l) => stripTerminalSequences(l).trim()).join("  ");
    assert.equal(plain, "P=project  E=env  G=global  D=default");
    assert.ok(lines.some((l) => l.includes("\x1b[32mP\x1b[0m")));
    assert.ok(lines.some((l) => l.includes("\x1b[36mG\x1b[0m")));
  });

  it("falls back to word/char wrapping only when a single segment exceeds line width", () => {
    const singleLong = "f filter (All|Errors|Tools|Messages) · Esc close";
    const lines = wrapFooterHints(singleLong, 24);
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 24, `line exceeds 24 cols: "${line}"`);
    }
    // Char-wrapped segment preserves every character; trailing short segment stays intact.
    assert.ok(lines.map((l) => l.trim()).join("").includes("Messages)"));
    assert.ok(lines.some((l) => l.trim() === "Esc close"));
  });

  it("handles empty input, zero width, and ultra-narrow widths safely", () => {
    assert.deepEqual(wrapFooterHints("", 80), []);
    assert.deepEqual(wrapFooterHints("   ", 80), []);
    assert.deepEqual(wrapFooterHints("a · b", 0), []);
    const tiny = wrapFooterHints("ab · cd", 2);
    assert.ok(tiny.length >= 2);
    for (const line of tiny) assert.ok(visibleWidth(line) <= 2);
  });

  it("keeps oversized single segments within width when continuationIndent is wider than indent", () => {
    const longSingle = "superlongcommandwithoutseparatorsandmoretext";
    const lines = wrapFooterHints(longSingle, 20, {
      indent: "",
      continuationIndent: "  ",
    });
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 20, `line exceeds 20 cols: "${line}" (${visibleWidth(line)})`);
    }
    assert.equal(lines.map((l) => l.trim()).join(""), longSingle, "no characters clipped");
  });

  it("preserves active ANSI color across wrapped chunks of an oversized segment when style resets lines", () => {
    const colored = "\x1b[36malpha · super_long_colored_hint_segment_that_must_wrap_cleanly\x1b[39m";
    const lines = wrapFooterHints(colored, 24, {
      indent: "  ",
      style: (s) => `\x1b[2m${s}\x1b[0m`,
    });
    assert.ok(lines.length >= 3);
    for (const line of lines) {
      assert.ok(visibleWidth(line) <= 24, `line exceeds 24 cols: ${visibleWidth(line)}`);
      assert.ok(line.includes("\x1b[36m"), `continuation line lost cyan color: ${JSON.stringify(line)}`);
    }
  });
});

// ── 2. Multiline footer wiring across overlays & submenus ────────────

describe("overlay footer multiline wiring", () => {
  it("OverlayListDashboard wraps long footers without clipping and respects terminal rows", () => {
    const rows = 18;
    const dash = new OverlayListDashboard(
      fakeTui({ rows }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Machines",
        summary: () => "machines",
        footerHints:
          "↑↓/jk select · Enter detail · n add · e edit · t hub token · x delete · Esc close",
        listItems: () => [{ id: "m1" }],
        rowParts: (item) => ({ glyph: "●", title: item.id, idLabel: "", rightParts: [] }),
      },
      { index: 0, id: "m1" },
      () => {},
    );
    try {
      const rendered = dash.render(45);
      const joined = rendered.join("\n");
      assert.ok(joined.includes("t hub token"));
      assert.ok(joined.includes("x delete"));
      assert.ok(joined.includes("Esc close"));
      assert.ok(rendered.length <= rows, `rendered ${rendered.length} lines > ${rows} rows`);
      for (const line of rendered) {
        assert.ok(visibleWidth(line) <= 45, `line exceeds 45 cols: "${line}"`);
      }
    } finally {
      dash.dispose();
    }
  });

  it("OverlayScrollDetail wraps long detail footers at narrow width", () => {
    const detail = new OverlayScrollDetail(
      fakeTui({ rows: 20 }),
      fakeTheme(),
      {
        footerHints: "↑↓/jk scroll · PgUp/PgDn page · r quote · x delete · Esc back",
        tickMs: 60_000,
        getHeader: () => "Detail",
        getBodyLines: () => ["body line"],
      },
      () => {},
    );
    try {
      const rendered = detail.render(38);
      const joined = rendered.join("\n");
      assert.ok(joined.includes("x delete"));
      assert.ok(joined.includes("Esc back"));
      for (const line of rendered) {
        assert.ok(visibleWidth(line) <= 38);
      }
    } finally {
      detail.dispose();
    }
  });

  it("settings-tui-submenus wrap all submenu footer hints without clipping", () => {
    initTheme();
    const theme = fakeTheme();
    const submenus: Array<{ name: string; comp: Component; expected: string }> = [
      {
        name: "InputSubmenu",
        comp: new InputSubmenu("Test", "val", "hint", theme, () => {}),
        expected: "Esc cancel",
      },
      {
        name: "NumberInputSubmenu",
        comp: new NumberInputSubmenu("Port", "8080", { type: "int", min: 1, max: 65535 } as never, theme, () => {}),
        expected: "Esc cancel",
      },
      {
        name: "PickerSubmenu",
        comp: new PickerSubmenu("Pick", [{ value: "a", label: "A" }], theme, () => {}),
        expected: "Type to filter",
      },
      {
        name: "SelectSubmenu",
        comp: new SelectSubmenu("Mode", ["a", "b"], "a", theme, () => {}),
        expected: "Esc cancel",
      },
      {
        name: "AgentOverridesSubmenu",
        comp: new AgentOverridesSubmenu("Overrides", {}, ["worker"], theme, () => {}, [], []),
        expected: "Esc close",
      },
      {
        name: "StringListSubmenu",
        comp: new StringListSubmenu("Allowlist", ["git *"], theme, () => {}),
        expected: "Esc save & close",
      },
    ];

    for (const { name, comp, expected } of submenus) {
      const lines = comp.render(24);
      const joined = lines.join("\n");
      assert.ok(joined.includes(expected), `${name} clipped "${expected}" at 24 cols:\n${joined}`);
    }
  });

  it("OverlayActivityView wraps footer hints cleanly at narrow width", () => {
    const view = new OverlayActivityView(
      fakeTui({ rows: 18 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Async",
        pollMs: 60_000,
        listEvents: () => [],
      },
      () => {},
    );
    try {
      const lines = view.render(42);
      const joined = lines.join("\n");
      assert.ok(joined.includes("Esc close"));
      assert.ok(joined.includes("Enter details"));
      assert.ok(lines.length <= 18);
    } finally {
      view.dispose();
    }
  });

  it("QaListOverlay wraps footer hints cleanly at narrow width", () => {
    const qa = new QaListOverlay(
      fakeTui({ rows: 18 }),
      fakeTheme(),
      [],
      { index: 0 },
      () => {},
      "",
      fakeKeybindings(),
      { canNavigateTree: true, allBranchPairs: [] },
    );
    const lines = qa.render(38);
    const joined = lines.join("\n");
    assert.ok(joined.includes("g jump"));
    assert.ok(joined.includes("Esc close"));
    assert.ok(lines.length <= 18);
  });

  it("SettingsOverlay wraps legend and hints cleanly at narrow width without clipping", () => {
    initTheme();
    const overlay = new SettingsOverlay(
      fakeTui({ rows: 22 }),
      fakeTheme(),
      process.cwd(),
      undefined,
      "project",
      () => {},
      () => {},
    );
    const lines = overlay.render(42);
    const joined = lines.join("\n");
    assert.ok(joined.includes(" default"));
    assert.ok(joined.includes("Del remove"));
    assert.ok(joined.includes("Esc close"));
    assert.ok(lines.length <= 22, `SettingsOverlay rendered ${lines.length} lines > 22 rows`);
  });

  it("SettingsOverlay preserves wrapped submenu footer hints on short narrow terminals", () => {
    initTheme();
    const overlay = new SettingsOverlay(
      fakeTui({ rows: 12 }),
      fakeTheme(),
      process.cwd(),
      undefined,
      "global",
      () => {},
      () => {},
      undefined,
      {
        categories: [
          {
            label: "Test",
            keys: ["pidash_bind"],
          },
        ],
      },
    );
    // Open submenu for the first item via Enter
    overlay.handleInput("\r");
    const lines = overlay.render(22);
    const joined = lines.join("\n");
    assert.ok(joined.includes("Esc: cancel") || joined.includes("Esc cancel"), `submenu footer clipped:\n${joined}`);
  });

  it("fitSubmenuLines keeps the selected middle row and wrapped footer visible in long submenus", () => {
    const agents = Array.from({ length: 30 }, (_, i) => `agent-${String(i).padStart(2, "0")}`);
    const submenu = new AgentOverridesSubmenu("Agent Overrides", {}, agents, fakeTheme(), () => {}, [], []);
    // Navigate down 18 rows into the middle of the list
    for (let i = 0; i < 18; i++) submenu.handleInput("\x1b[B");
    const raw = submenu.render(42);
    const fitted = fitSubmenuLines(raw, 10);
    assert.equal(fitted.length, 10);
    const joined = fitted.join("\n");
    assert.ok(joined.includes("Agent Overrides"), "submenu header stays visible");
    assert.ok(joined.includes("❯ agent-18"), `selected middle agent hidden:\n${joined}`);
    assert.ok(joined.includes("Esc close"), `wrapped footer hidden:\n${joined}`);
  });

  it("fitSubmenuLines keeps the selected row, then the search line, when almost nothing fits", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ value: `m${i}`, label: `m${i}` }));
    const raw = new PickerSubmenu("Select model", items, fakeTheme(), () => {}, "m9").render(60);
    const shown = (rows: number) => {
      const text = fitSubmenuLines(raw, rows).join("\n");
      return { selected: /→ m9\b/.test(text), search: text.includes("🔍"), title: text.includes("Select model"), hints: text.includes("Esc cancel") };
    };
    assert.deepEqual(shown(1), { selected: true, search: false, title: false, hints: false });
    assert.deepEqual(shown(2), { selected: true, search: true, title: false, hints: false });
    assert.deepEqual(shown(6), { selected: true, search: true, title: true, hints: true });
  });
});

// ── 3. InOverlayFormView (Explicit Save) ─────────────────────────────

describe("InOverlayFormView (Explicit Save)", () => {
  it("supports navigation, inline editing, dirty tracking, Explicit Save, and Esc discard", () => {
    const saved: Array<Record<string, unknown>> = [];
    let cancelled = 0;

    const form = new InOverlayFormView(fakeTheme(), {
      title: "Add Machine",
      fields: [
        { key: "name", label: "Name", type: "text", value: "alpha", required: true },
        { key: "port", label: "Port", type: "number", value: 22, integer: true, min: 1, max: 65535 },
        { key: "tls", label: "TLS", type: "toggle", value: false },
        {
          key: "mode",
          label: "Mode",
          type: "select",
          value: "ssh",
          options: ["ssh", { value: "rex", label: "Rex" }],
        },
        { key: "readonly", label: "ID", type: "text", value: "fixed", disabled: true },
      ],
      onSave: (vals) => saved.push(vals),
      onCancel: () => { cancelled++; },
    });

    assert.equal(form.isDirty(), false);

    // Inline edit field 0 ("name"): Enter, type "-2", Esc cancels field edit
    form.handleInput("\r");
    sendText(form, "-2");
    form.handleInput("\x1b");
    assert.equal(form.getValues().name, "alpha");
    assert.equal(form.isDirty(), false);
    assert.equal(cancelled, 0, "Esc during field edit must NOT cancel the form");

    // Inline edit field 0 again and commit with Enter (draft updated, onSave NOT called)
    form.handleInput("\r");
    sendText(form, "-prod");
    form.handleInput("\r");
    assert.equal(form.getValues().name, "alpha-prod");
    assert.equal(form.isDirty(), true);
    assert.equal(saved.length, 0, "committing a single field must not auto-save");
    assert.ok(form.render(60).join("\n").includes("● unsaved"));

    // Navigate down with `j` to Port (index 1), edit to 2222
    form.handleInput("j");
    form.handleInput("\r");
    form.handleInput("\x7f"); // backspace '2'
    form.handleInput("\x7f"); // backspace '2'
    sendText(form, "2222");
    form.handleInput("\r");
    assert.equal(form.getValues().port, 2222);

    // Navigate down to TLS (index 2), toggle with Space
    form.handleInput("\x1b[B");
    form.handleInput(" ");
    assert.equal(form.getValues().tls, true);

    // Navigate down to Mode (index 3), cycle with Enter
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    assert.equal(form.getValues().mode, "rex");

    // Navigate down to disabled field (index 4), Enter must be ignored
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    sendText(form, "nope");
    assert.equal(form.getValues().readonly, "fixed");

    // Navigate down to [ Save ] row (index 5) and press Enter -> Explicit Save
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      name: "alpha-prod",
      port: 2222,
      tls: true,
      mode: "rex",
      readonly: "fixed",
    });
    assert.equal(cancelled, 0);
  });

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

  it("rejects unavailable select values on Explicit Save until a valid option is chosen", () => {
    const saved: Array<Record<string, unknown>> = [];
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Select Check",
      fields: [
        {
          key: "mode",
          label: "Mode",
          type: "select",
          value: "stale-removed-option",
          options: ["ssh", "rex"],
        },
      ],
      onSave: (vals) => saved.push(vals),
      onCancel: () => {},
    });

    form.handleInput("\x13");
    assert.equal(saved.length, 0);
    assert.equal(form.getErrors().mode, "Must be one of the available options");

    // Cycle to a valid option and save
    form.handleInput("\r");
    form.handleInput("\x13");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].mode, "rex");
  });

  it("fits short terminals (rows = 6) without overflowing viewport height", () => {
    const form = new InOverlayFormView(fakeTheme(), {
      title: "Tiny",
      getRows: () => 6,
      fields: [{ key: "a", label: "A", type: "text", value: "v" }],
      onSave: () => {},
      onCancel: () => {},
    });
    const rendered = form.render(80);
    assert.ok(rendered.length <= 6, `expected <= 6 lines on 6-row terminal, got ${rendered.length}`);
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

  it("InOverlayChoiceView navigates skipping disabled options and supports shortcuts", () => {
    const picked: string[] = [];
    let cancelled = 0;
    const view = new InOverlayChoiceView(fakeTheme(), {
      title: "Pick Action",
      options: [
        { value: "disabled", label: "Unavailable", disabled: true, shortcut: "1" },
        { value: "start", label: "Start", shortcut: "s" },
        { value: "stop", label: "Stop", shortcut: "x" },
      ],
      onSelect: (val) => picked.push(val),
      onCancel: () => { cancelled++; },
    });

    // Initial selection skips disabled index 0 -> starts at "start"
    view.handleInput("\r");
    assert.deepEqual(picked, ["start"]);

    // Down moves to "stop"
    view.handleInput("j");
    view.handleInput("\r");
    assert.deepEqual(picked, ["start", "stop"]);

    // Disabled shortcut "1" ignored; active shortcut "s" selects immediately
    view.handleInput("1");
    assert.deepEqual(picked, ["start", "stop"]);
    view.handleInput("s");
    assert.deepEqual(picked, ["start", "stop", "start"]);

    view.handleInput("\x1b");
    assert.equal(cancelled, 1);
  });

  it("InOverlayInputView supports prefill, validation, submit, and Esc cancel", () => {
    const submitted: string[] = [];
    let cancelled = 0;
    const view = new InOverlayInputView(fakeTheme(), {
      title: "Rename",
      label: "New name",
      initialValue: "old",
      trim: true,
      validate: (val) => (val.length < 4 ? "At least 4 chars" : undefined),
      onSubmit: (val) => submitted.push(val),
      onCancel: () => { cancelled++; },
    });

    // "old" (3 chars) fails validation
    view.handleInput("\r");
    assert.deepEqual(submitted, []);
    assert.ok(view.render(50).join("\n").includes("⚠ At least 4 chars"));

    // Typing clears error and appends to prefill
    sendText(view, "-v2 ");
    view.handleInput("\r");
    assert.deepEqual(submitted, ["old-v2"]);

    view.handleInput("\x1b");
    assert.equal(cancelled, 1);
  });

  it("keeps actionable controls visible when message is long on a short terminal", () => {
    const longMsg = Array.from({ length: 12 }, (_, i) => `Warning detail line ${i + 1}`);

    const confirm = new InOverlayConfirmView(fakeTheme(), {
      title: "Confirm",
      message: longMsg,
      confirmLabel: "Proceed",
      cancelLabel: "Abort",
      getRows: () => 10,
      onConfirm: () => {},
      onCancel: () => {},
    });
    const confirmLines = confirm.render(60);
    assert.ok(confirmLines.length <= 10);
    assert.ok(confirmLines.join("\n").includes("[ Proceed ]"));
    assert.ok(confirmLines.join("\n").includes("[ Abort ]"));

    const input = new InOverlayInputView(fakeTheme(), {
      title: "Prompt",
      message: longMsg,
      label: "Token",
      initialValue: "abc",
      getRows: () => 10,
      onSubmit: () => {},
      onCancel: () => {},
    });
    const inputLines = input.render(60);
    assert.ok(inputLines.length <= 10);
    assert.ok(inputLines.join("\n").includes("abc"));

    const choice = new InOverlayChoiceView(fakeTheme(), {
      title: "Choose",
      message: longMsg,
      options: [
        { value: "one", label: "First Option" },
        { value: "two", label: "Second Option" },
      ],
      getRows: () => 10,
      onSelect: () => {},
      onCancel: () => {},
    });
    const choiceLines = choice.render(60);
    assert.ok(choiceLines.length <= 10);
    assert.ok(choiceLines.join("\n").includes("First Option"));
  });
});

// ── 5. OverlayListDashboard view-stack & openListDetailOverlay ───────

describe("OverlayListDashboard view-stack", () => {
  it("pushes/pops FormView and nested ConfirmView inside the same overlay without closing", () => {
    const items = [{ id: "1", name: "alpha" }];
    const closedWith: Array<string | null> = [];
    let confirmPopped = 0;

    const dash = new OverlayListDashboard<string, { id: string; name: string }>(
      fakeTui({ rows: 24 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Demo",
        summary: () => "items",
        listItems: () => items,
        rowParts: (item) => ({ glyph: "●", title: item.name, idLabel: item.id, rightParts: [] }),
        onKey: (key, _item, _sel, notify, viewCtx) => {
          if (key === "n" && viewCtx) {
            viewCtx.stack.push(({ theme, pop }) =>
              new InOverlayFormView(theme, {
                title: "Add Item",
                fields: [{ key: "name", label: "Name", type: "text", value: "", required: true }],
                onSave: (vals) => {
                  // Push a nested confirmation view on top of the form!
                  viewCtx.stack.push(
                    ({ pop: popConfirm }) =>
                      new InOverlayConfirmView(theme, {
                        title: "Confirm Add",
                        message: `Add ${String(vals.name)}?`,
                        onConfirm: () => {
                          items.push({ id: String(items.length + 1), name: String(vals.name) });
                          notify(`Added ${String(vals.name)}`);
                          popConfirm();
                          popConfirm(); // idempotent: must NOT pop parent form!
                          pop();
                        },
                        onCancel: popConfirm,
                      }),
                    { onPop: () => { confirmPopped++; } },
                  );
                },
                onCancel: pop,
              }),
            );
            return "redraw";
          }
          return false;
        },
      },
      { index: 0, id: "1" },
      (val) => closedWith.push(val),
    );

    try {
      assert.equal(dash.viewDepth, 0);
      assert.ok(dash.render(80).join("\n").includes("alpha"));

      // Press 'n' -> pushes InOverlayFormView (depth 1) without closing dashboard
      dash.handleInput("n");
      assert.equal(dash.viewDepth, 1);
      assert.deepEqual(closedWith, []);
      assert.ok(dash.render(80).join("\n").includes("Add Item"));

      // Edit field and press Ctrl+S -> pushes nested ConfirmView (depth 2)
      dash.handleInput("\r");
      sendText(dash, "beta");
      dash.handleInput("\x13");
      assert.equal(dash.viewDepth, 2);
      assert.ok(dash.render(80).join("\n").includes("Add beta?"));

      // Press 'y' to confirm -> pops ConfirmView & FormView back to list (depth 0)
      dash.handleInput("y");
      assert.equal(confirmPopped, 1);
      assert.equal(dash.viewDepth, 0);
      assert.deepEqual(closedWith, []);

      // Underlying list immediately reflects the newly added item + notice banner
      const listFrame = dash.render(80).join("\n");
      assert.ok(listFrame.includes("beta"));
      assert.ok(listFrame.includes("Added beta"));
    } finally {
      dash.dispose();
    }
  });

  it("disposes all stacked child views cleanly when the dashboard is disposed", () => {
    let childDisposed = 0;
    const dash = new OverlayListDashboard(
      fakeTui({ rows: 20 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Demo",
        summary: () => "items",
        listItems: () => [{ id: "1" }],
        rowParts: (item) => ({ glyph: "●", title: item.id, idLabel: "", rightParts: [] }),
      },
      { index: 0, id: "1" },
      () => {},
    );

    dash.pushView({
      render: () => ["child"],
      invalidate: () => {},
      dispose: () => { childDisposed++; },
    });
    assert.equal(dash.viewDepth, 1);
    dash.dispose();
    assert.equal(childDisposed, 1);
    assert.equal(dash.viewDepth, 0);
  });

  it("popToRoot unwinds multiple stacked views top-down and restores the root list", () => {
    const events: string[] = [];
    const dash = new OverlayListDashboard(
      fakeTui({ rows: 20 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Root",
        summary: () => "root",
        listItems: () => [{ id: "1" }],
        rowParts: (item) => ({ glyph: "●", title: `row-${item.id}`, idLabel: "", rightParts: [] }),
      },
      { index: 0, id: "1" },
      () => {},
    );
    try {
      dash.pushView(
        { render: () => ["v1"], invalidate: () => {}, dispose: () => { events.push("dispose:1"); } },
        { onPop: () => { events.push("pop:1"); } },
      );
      dash.pushView(
        { render: () => ["v2"], invalidate: () => {}, dispose: () => { events.push("dispose:2"); } },
        { onPop: () => { events.push("pop:2"); } },
      );
      assert.equal(dash.viewDepth, 2);

      dash.viewStack.popToRoot();
      assert.equal(dash.viewDepth, 0);
      assert.deepEqual(events, ["dispose:2", "pop:2", "dispose:1", "pop:1"]);
      assert.ok(dash.render(80).join("\n").includes("row-1"));
    } finally {
      dash.dispose();
    }
  });

  it("handles nullish onEnterPush return without crashing and falls through to close(item.id)", () => {
    const closedWith: Array<string | null> = [];
    const dash = new OverlayListDashboard<string, { id: string }>(
      fakeTui({ rows: 20 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Root",
        summary: () => "root",
        listItems: () => [{ id: "item-1" }],
        rowParts: (item) => ({ glyph: "●", title: item.id, idLabel: "", rightParts: [] }),
      },
      { index: 0, id: "item-1" },
      (val) => closedWith.push(val),
      [],
      false,
      undefined,
      4000,
      () => null,
    );
    try {
      assert.equal(dash.pushView(() => null), false);
      assert.equal(dash.viewDepth, 0);
      dash.handleInput("\r");
      assert.equal(dash.viewDepth, 0);
      assert.deepEqual(closedWith, ["item-1"]);
    } finally {
      dash.dispose();
    }
  });

  it("wires tui.terminal.rows automatically to pushed primitive views on short terminals", () => {
    const dash = new OverlayListDashboard(
      fakeTui({ rows: 12 }),
      fakeTheme(),
      fakeKeybindings(),
      {
        title: "Root",
        summary: () => "root",
        listItems: () => [{ id: "1" }],
        rowParts: (item) => ({ glyph: "●", title: item.id, idLabel: "", rightParts: [] }),
      },
      { index: 0, id: "1" },
      () => {},
    );
    try {
      dash.pushView(
        ({ theme, pop }) =>
          new InOverlayFormView(theme, {
            title: "Short Form",
            fields: [{ key: "name", label: "Name", type: "text", value: "a" }],
            onSave: pop,
            onCancel: pop,
          }),
      );
      const lines = dash.render(80);
      assert.ok(lines.length <= 12, `pushed form overflowed 12-row terminal (${lines.length} lines)`);
    } finally {
      dash.dispose();
    }
  });

  it("openListDetailOverlay with pushDetailInPlace stays in a SINGLE ctx.ui.custom session", async () => {
    let customCalls = 0;
    let rows = [{ id: "a" }, { id: "b" }];
    const frames: string[] = [];

    const custom = (<T,>(
      factory: (tui: never, theme: never, kb: never, done: (val: T) => void) => Component & { dispose?: () => void },
    ) => {
      customCalls++;
      return new Promise<T>((resolve) => {
        const comp = factory(
          fakeTui({ rows: 22 }) as never,
          fakeTheme() as never,
          fakeKeybindings() as never,
          (val) => {
            comp.dispose?.();
            resolve(val);
          },
        );
        // Script: Space select 'a', Enter pushes detail in place, 'x' deletes 'a' and closes detail, Esc closes list
        comp.handleInput?.(" ");
        frames.push(comp.render(80).join("\n"));
        comp.handleInput?.("\r");
        frames.push(comp.render(80).join("\n"));
        comp.handleInput?.("x");
        frames.push(comp.render(80).join("\n"));
        comp.handleInput?.("\x1b");
      });
    }) satisfies ExtensionUIContext["custom"];

    const ctx = fakeCommandCtx({ notify: () => {}, custom });
    await openListDetailOverlay(ctx, {
      emptyMessage: "Empty",
      pushDetailInPlace: true,
      listSpec: {
        title: "Jobs",
        summary: () => "jobs",
        listItems: () => rows,
        rowParts: (item) => ({ glyph: "●", title: item.id, idLabel: "", rightParts: [] }),
        selectable: true,
      },
      createDetail: (item, tui, theme, done) =>
        new OverlayScrollDetail(
          tui,
          theme,
          {
            footerHints: "x delete · Esc back",
            tickMs: 60_000,
            getHeader: () => `DETAIL:${item.id}`,
            getBodyLines: () => [`body:${item.id}`],
            onX: () => {
              rows = rows.filter((r) => r.id !== item.id);
              return true;
            },
          },
          done,
        ),
    });

    assert.equal(customCalls, 1, "pushDetailInPlace must NOT close/reopen ctx.ui.custom");
    assert.ok(frames[0].includes("1 selected"));
    assert.ok(frames[1].includes("DETAIL:a"), "Enter pushed detail onto view-stack");
    assert.ok(!frames[2].includes("1 selected"), "deleted row pruned from multi-selection on pop");
    assert.ok(frames[2].includes("b"), "underlying list refreshed seamlessly on pop");
  });
});
