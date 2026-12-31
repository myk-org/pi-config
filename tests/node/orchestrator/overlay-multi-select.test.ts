import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  OverlayListDashboard,
  matchesOverlayKey,
  normalizeOverlayKey,
  type OverlayListSpec,
  type OverlayNotify,
  type OverlaySelection,
} from "../../../extensions/orchestrator/overlay-dashboard.ts";
import { createLogger } from "../../../extensions/shared/logger.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

const log = createLogger("overlay-multi-select-test");

interface Row { id: string; status: string }

/** Fake TUI/Theme/KeybindingsManager — only what OverlayListDashboard touches.
 *  `persisted` = the selection a caller kept from a previous open (#1084 round trip). */
function harness(options: {
  selectable?: boolean;
  killAll?: boolean;
  persisted?: string[];
  onNotify?: OverlayNotify;
  noticeTimeoutMs?: number;
} = {}) {
  log.debug("create_harness", { selectable: options.selectable === true });
  const kills: string[][] = [];
  const keyCalls: Array<{ key: string; id: string | undefined; selected: string[] }> = [];
  const composes: Array<{ ids: string[]; missing: readonly string[] }> = [];
  const selectionChanges: string[][] = [];
  let killAllCalls = 0;
  let closedWith: Array<string | null> = [];
  let rows: Row[] = [
    { id: "a", status: "running" },
    { id: "b", status: "queued" },
    { id: "c", status: "running" },
  ];
  const selection: OverlaySelection<string> = { index: 0, id: "a" };
  // Typed against the real contract: a recorder whose signature drifts from OverlayListSpec
  // must fail the compiler (`npm run typecheck:tests`), which is what `any` here used to hide.
  const spec: OverlayListSpec<string, Row> = {
    title: "Jobs",
    summary: (items: readonly Row[]) => `jobs · ${items.length}`,
    footerHints: undefined,
    selectable: options.selectable,
    listItems: () => rows,
    rowParts: (job: Row) => ({
      glyph: "■",
      title: job.id,
      idLabel: job.id.slice(-2),
      rightParts: [job.status],
    }),
    onX: (job: Row) => { kills.push([job.id]); },
    onXSelected: (items: Row[]) => { kills.push(items.map((i) => i.id)); },
    onKillAll: options.killAll === false ? undefined : () => { killAllCalls++; },
    onCompose: (items: Row[], missingIds: readonly string[]) => {
      composes.push({ ids: items.map((i) => i.id), missing: missingIds });
    },
    // Returns false so the built-in keys still act; this only records what onKey was handed.
    onKey: (key: string, item: Row | undefined, selected: readonly Row[]) => {
      keyCalls.push({ key, id: item?.id, selected: selected.map((row) => row.id) });
      return false as const;
    },
    onSelectionChange: (ids: string[]) => { selectionChanges.push(ids); },
  };
  const theme = fakeTheme();
  const tui = fakeTui();
  // Never matches, so the built-in keys act: the assertions are about `onKey` seeing them.
  const kb = fakeKeybindings(() => false);
  const dash = new OverlayListDashboard<string, Row>(
    tui,
    theme,
    kb,
    spec,
    selection,
    (value) => { closedWith.push(value); },
    options.persisted ?? [],
    false,
    options.onNotify,
    options.noticeTimeoutMs,
  );
  return {
    dash,
    selectionChanges,
    spec,
    selection,
    kills,
    keyCalls,
    composes,
    closedWith,
    get killAllCalls() { return killAllCalls; },
    footer: () => dash.render(100).find((l) => l.includes("select")) ?? "",
    press: (key: string) => dash.handleInput(key),
    /** The dashboard owns a 1s render ticker; a test that never closes it keeps the suite alive. */
    dispose: () => { dash.dispose(); },
    setRows: (next: Row[]) => { rows = next; dash.invalidate(); },
    /** The overlay's multi-selection is private — observable through the `x` callback. */
  };
}

describe("OverlayListDashboard multi-select", () => {
  it("x acts on the whole selection, not just the focused row", () => {
    const h = harness({ selectable: true });
    h.press(" "); // select a
    h.press("j"); // focus b
    h.press(" "); // select b
    h.press("x");
    log.debug("case", { via: "multi-x" });
    // Space selects the focused row, so a AND b are both in the selection and x acts on both.
    assert.deepEqual(h.kills, [["a", "b"]]);
    h.dash.dispose();
  });

  it("x with an empty selection still kills the focused row (back-compat)", () => {
    const h = harness({ selectable: true });
    h.press("j");
    h.press("x");
    log.debug("case", { via: "empty-selection-x" });
    assert.deepEqual(h.kills, [["b"]]);
    h.dash.dispose();
  });

  it("multi-select collects rows in list order, skipping removed jobs", () => {
    const h = harness({ selectable: true });
    h.press(" ");
    h.press("j");
    h.press(" ");
    h.press("j");
    h.press(" ");
    // A killed job disappears from the list before x fires.
    h.setRows([
      { id: "b", status: "queued" },
      { id: "c", status: "running" },
    ]);
    h.press("x");
    log.debug("case", { via: "stale-id-filtered" });
    assert.deepEqual(h.kills, [["b", "c"]]);
    h.dash.dispose();
  });
});

describe("OverlayListDashboard compose key (#1084): the selection, like x", () => {

  it("hands over the ids that vanished instead of dropping them (#1084 finding 2)", () => {
    const h = harness({ selectable: true });
    h.press(" "); // select a
    h.press("j");
    h.press(" "); // select b
    h.setRows([{ id: "a", status: "running" }, { id: "c", status: "running" }]); // b left
    h.press("m");
    assert.deepEqual(h.composes, [{ ids: ["a"], missing: ["b"] }]);
  });
});

describe("selection survives a re-opened dashboard (#1084)", () => {

  it("prunes hidden multi-selections when onKey returns redraw", () => {
    const h = harness({ selectable: true });
    try {
      h.spec.onKey = (key: string) => {
        if (key !== "f") return false as const;
        h.setRows([{ id: "b", status: "queued" }]);
        return "redraw" as const;
      };
      h.press(" "); // select a
      h.press("f"); // filter hides a, leaving only b
      h.press("x"); // no visible selection remains, so focused row b is killed
      assert.deepEqual(h.kills, [["b"]]);
    } finally {
      h.dispose();
    }
  });
});

describe("Kitty CSI-u / layout-safe overlay key matching (#1391)", () => {
  it("matches lowercase letters across plain, Kitty CSI-u, lock bits, repeat, and non-Latin layouts", () => {
    for (const seq of [
      "x",
      "\x1b[120u",
      "\x1b[120;1u",
      "\x1b[120;1:2u",
      "\x1b[120;129u",       // NumLock
      "\x1b[120;65u",        // CapsLock
      "\x1b[120:88;65u",     // CapsLock + shifted key
      "\x1b[120;193u",       // CapsLock + NumLock
      "\x1b[1505::120u",     // Hebrew base layout 'x'
      "\x1b[1505::120;129u", // Hebrew + NumLock
      "\x1b[27;1;120~",      // modifyOtherKeys
    ]) {
      assert.equal(matchesOverlayKey(seq, "x"), true, `expected ${JSON.stringify(seq)} to match "x"`);
      assert.equal(matchesOverlayKey(seq, "X"), false, `expected ${JSON.stringify(seq)} NOT to match "X"`);
      assert.equal(normalizeOverlayKey(seq), "x");
    }
  });

  it("matches uppercase bindings via Shift without matching lowercase", () => {
    for (const seq of [
      "X",
      "\x1b[120;2u",
      "\x1b[120:88;2u",
      "\x1b[88;2u",
      "\x1b[120;130u",       // Shift + NumLock
      "\x1b[1505::120;2u",   // Shift + non-Latin base layout 'x'
      "\x1b[27;2;88~",       // modifyOtherKeys Shift+X
    ]) {
      assert.equal(matchesOverlayKey(seq, "X"), true, `expected ${JSON.stringify(seq)} to match "X"`);
      assert.equal(matchesOverlayKey(seq, "x"), false, `expected ${JSON.stringify(seq)} NOT to match "x"`);
      assert.equal(normalizeOverlayKey(seq), "X");
    }
  });

  it("rejects Ctrl-modified letters and Kitty key-release events", () => {
    assert.equal(matchesOverlayKey("\x1b[120;5u", "x"), false, "Ctrl+x must not match plain x");
    assert.equal(matchesOverlayKey("\x1b[120;1:3u", "x"), false, "key release must be ignored");
    assert.equal(matchesOverlayKey("\x1b[120;2:3u", "X"), false, "shifted key release must be ignored");
    assert.equal(normalizeOverlayKey("\x1b[120;1:3u"), "");
  });
});
