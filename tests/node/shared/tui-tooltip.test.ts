import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiInputListener, TuiMouseEvent } from "@earendil-works/pi-tui";
import {
  deleteKittyImage,
  getCapabilities,
  setCapabilities,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { renderQrPng, renderQrUnicodeLines } from "../../../extensions/shared/qr-unicode.js";
import {
  attachTooltipTui,
  buildPreviewTooltipContent,
  computeTooltipPlacement,
  detachTooltipTui,
  dismissTooltip,
  disposeTooltips,
  getTooltipController,
  isPointInRect,
  parseSgrMouseSequence,
  renderTooltipBox,
  showTooltip,
  togglePinnedTooltip,
  TUI_TOOLTIP_CONTROLLER_SYMBOL,
  TuiTooltipController,
  wrapHoverPreview,
} from "../../../extensions/shared/tui-tooltip.js";

interface OverlayRecord {
  component: Component;
  options: OverlayOptions | undefined;
  hidden: boolean;
  hideCalls: number;
  handle: OverlayHandle;
}

function createFakeTui(cols = 100, rows = 30) {
  const overlays: OverlayRecord[] = [];
  const inputListeners = new Set<TuiInputListener>();
  const terminalWrites: string[] = [];
  let renderRequests = 0;

  const tui = {
    terminal: {
      columns: cols,
      rows,
      write(data: string) {
        terminalWrites.push(data);
      },
    },
    inputListeners,
    requestRender() {
      renderRequests++;
    },
    addInputListener(listener: TuiInputListener) {
      inputListeners.add(listener);
      return () => {
        inputListeners.delete(listener);
      };
    },
    removeInputListener(listener: TuiInputListener) {
      inputListeners.delete(listener);
    },
    showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
      const record: OverlayRecord = {
        component,
        options,
        hidden: false,
        hideCalls: 0,
        handle: {
          hide() {
            record.hidden = true;
            record.hideCalls++;
          },
          setHidden(h: boolean) {
            record.hidden = h;
          },
          isHidden() {
            return record.hidden;
          },
          focus() {},
          unfocus() {},
          isFocused() {
            return false;
          },
          getBounds() {
            if (record.hidden) return undefined;
            const lines = component.render(cols);
            return {
              row: typeof options?.row === "number" ? options.row : 0,
              col: typeof options?.col === "number" ? options.col : 0,
              width: typeof options?.width === "number" ? options.width : 20,
              height: lines.length,
            };
          },
        },
      };
      overlays.push(record);
      return record.handle;
    },
  } as unknown as TUI;

  const dispatchInput = (data: string) => {
    for (const listener of [...inputListeners]) {
      const res = listener(data);
      if (res?.consume) return res;
    }
    return undefined;
  };

  const activeOverlays = () => overlays.filter((o) => !o.hidden);

  return {
    tui,
    overlays,
    activeOverlays,
    inputListeners,
    terminalWrites,
    dispatchInput,
    getRenderRequests: () => renderRequests,
  };
}

function makeMouseEvent(overrides: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
  return {
    type: "move",
    button: "none",
    x: 2,
    y: 0,
    screenX: 12,
    screenY: 28,
    width: 20,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("tui-tooltip core primitive", () => {
  const savedSupervised = process.env.PI_COMS_SUPERVISED_PEER;

  afterEach(() => {
    if (savedSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = savedSupervised;
  });

  it("parses SGR mouse move, press, release, and wheel sequences into zero-based coords", () => {
    const move = parseSgrMouseSequence("\x1b[<35;15;29M");
    assert.ok(move);
    assert.equal(move.x, 14);
    assert.equal(move.y, 28);
    assert.equal(move.isMove, true);
    assert.equal(move.isPress, false);
    assert.equal(move.isWheel, false);

    const press = parseSgrMouseSequence("\x1b[<0;5;10M");
    assert.ok(press);
    assert.equal(press.x, 4);
    assert.equal(press.y, 9);
    assert.equal(press.isPress, true);
    assert.equal(press.isMove, false);

    const wheel = parseSgrMouseSequence("\x1b[<64;5;10M");
    assert.ok(wheel);
    assert.equal(wheel.isWheel, true);

    assert.equal(parseSgrMouseSequence("hello"), null);
  });

  it("clamps bordered tooltip boxes strictly within maxWidth and maxLines with truncation indicator", () => {
    const rendered = renderTooltipBox(
      {
        title: "Very Long Tooltip Title That Exceeds Narrow Width",
        lines: [
          "Line one with a very long sentence that must wrap cleanly across multiple lines inside the box.",
          "Line two",
          "Line three",
          "Line four",
          "Line five",
          "Line six",
        ],
      },
      { maxWidth: 32, maxLines: 4 },
    );

    assert.ok(rendered.width <= 32, `width ${rendered.width} should be <= 32`);
    assert.equal(rendered.height, 6); // top border + 4 content lines + bottom border
    for (const line of rendered.lines) {
      assert.equal(visibleWidth(line), rendered.width);
    }
    assert.ok(rendered.lines[0].startsWith("╭─"));
    assert.ok(rendered.lines[0].endsWith("╮"));
    assert.ok(rendered.lines[rendered.lines.length - 1].startsWith("╰"));
    assert.ok(rendered.lines.some((l) => l.includes("more line")));
  });

  it("places tooltip above trigger near bottom and flips below trigger near top", () => {
    const above = computeTooltipPlacement(
      30,
      5,
      { screenX: 10, screenY: 28, triggerRect: { x: 10, y: 28, width: 10, height: 1 } },
      80,
      30,
    );
    assert.equal(above.row, 23);
    assert.equal(above.col, 10);

    const below = computeTooltipPlacement(
      30,
      5,
      { screenX: 75, screenY: 1, triggerRect: { x: 75, y: 1, width: 5, height: 1 } },
      80,
      30,
    );
    assert.equal(below.row, 2);
    assert.equal(below.col, 49); // clamped inside 80 cols with 1-col margin
  });

  it("enforces strictly one active non-capturing overlay at a time", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();
    ctrl.attach(fake.tui);

    const shownA = ctrl.show({
      triggerId: "slot:async",
      content: { title: "Agents", lines: ["worker · 12s"] },
      anchor: { screenX: 5, screenY: 28, triggerRect: { x: 0, y: 28, width: 12, height: 1 } },
    });
    assert.equal(shownA, true);
    assert.equal(fake.activeOverlays().length, 1);
    assert.equal(fake.overlays[0].options?.nonCapturing, true);

    const shownB = ctrl.show({
      triggerId: "slot:crons",
      content: { title: "Crons", lines: ["nightly · active"] },
      anchor: { screenX: 20, screenY: 28, triggerRect: { x: 15, y: 28, width: 12, height: 1 } },
    });
    assert.equal(shownB, true);
    assert.equal(fake.overlays[0].hidden, true);
    assert.equal(fake.overlays[0].hideCalls, 1);
    assert.equal(fake.activeOverlays().length, 1);
    assert.equal(ctrl.getActiveState()?.triggerId, "slot:crons");

    ctrl.dispose();
    assert.equal(fake.activeOverlays().length, 0);
  });

  it("dismisses unpinned hover tooltip when SGR pointer moves outside trigger bounds", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();
    ctrl.attach(fake.tui);

    // Ensure our listener inserts before existing listeners (e.g. TuiAltScreen.handleViewportInput)
    let altScreenSawMove = false;
    fake.tui.addInputListener(() => {
      altScreenSawMove = true;
      return { consume: true };
    });

    ctrl.show({
      triggerId: "footer:async",
      content: { title: "Agents", lines: ["running"] },
      anchor: { screenX: 5, screenY: 28, triggerRect: { x: 2, y: 28, width: 10, height: 1 } },
    });
    assert.equal(fake.activeOverlays().length, 1);

    // Move INSIDE trigger bounds (col=6 -> x=5, row=29 -> y=28): stays open
    fake.dispatchInput("\x1b[<35;6;29M");
    assert.equal(fake.activeOverlays().length, 1);
    assert.equal(altScreenSawMove, true);

    // Move OUTSIDE trigger bounds (col=6 -> x=5, row=10 -> y=9): dismisses cleanly
    fake.dispatchInput("\x1b[<35;6;10M");
    assert.equal(fake.activeOverlays().length, 0);

    ctrl.dispose();
  });

  it("supports click-pin toggle fallback and Esc / outside-click dismissal", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();
    ctrl.attach(fake.tui);

    const req = {
      triggerId: "footer:ctx",
      content: { title: "Context", lines: ["54.0%"] },
      anchor: { screenX: 10, screenY: 28, triggerRect: { x: 8, y: 28, width: 12, height: 1 } },
    };

    // Pin on first click
    assert.equal(ctrl.togglePin(req), true);
    assert.equal(ctrl.getActiveState()?.pinned, true);

    // Moving mouse outside trigger does NOT dismiss a pinned tooltip
    fake.dispatchInput("\x1b[<35;1;1M");
    assert.equal(fake.activeOverlays().length, 1);

    // Hovering a different trigger does NOT clobber the pinned tooltip
    assert.equal(
      ctrl.show({
        triggerId: "footer:async",
        content: { title: "Agents", lines: ["idle"] },
        anchor: { screenX: 1, screenY: 28 },
      }),
      false,
    );
    assert.equal(ctrl.getActiveState()?.triggerId, "footer:ctx");

    // Hovering the SAME pinned trigger also MUST NOT unpin it
    assert.equal(ctrl.show(req, { pinned: false }), false);
    assert.equal(ctrl.getActiveState()?.pinned, true);
    fake.dispatchInput("\x1b[<35;1;1M");
    assert.equal(fake.activeOverlays().length, 1);

    // Esc dismisses pinned tooltip and consumes Esc so parent overlay/agent isn't aborted
    const escResult = fake.dispatchInput("\x1b");
    assert.deepEqual(escResult, { consume: true });
    assert.equal(fake.activeOverlays().length, 0);

    // Re-pin and verify second click on same trigger toggles off
    assert.equal(ctrl.togglePin(req), true);
    assert.equal(ctrl.togglePin(req), false);
    assert.equal(fake.activeOverlays().length, 0);

    // Re-pin and verify clicking outside both trigger and overlay dismisses without consuming
    assert.equal(ctrl.togglePin(req), true);
    const clickOutside = fake.dispatchInput("\x1b[<0;1;1M");
    assert.equal(clickOutside, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    ctrl.dispose();
  });

  it("is a strict no-op when headless or when no interactive TUI is available", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();

    // No attached TUI
    assert.equal(
      ctrl.show({
        triggerId: "none",
        content: { title: "Test", lines: ["hello"] },
        anchor: { screenX: 0, screenY: 0 },
      }),
      false,
    );

    ctrl.attach(fake.tui);

    // Non-UI context
    assert.equal(
      ctrl.show({
        triggerId: "headless",
        content: { title: "Test", lines: ["hello"] },
        anchor: { screenX: 0, screenY: 0 },
        ctx: { hasUI: false, mode: "rpc" },
      }),
      false,
    );
    assert.equal(fake.activeOverlays().length, 0);

    // Supervised COMS peer env forces hasInteractiveTui -> false
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    assert.equal(
      ctrl.show({
        triggerId: "supervised",
        content: { title: "Test", lines: ["hello"] },
        anchor: { screenX: 0, screenY: 0 },
        ctx: { hasUI: true, mode: "tui", ui: { custom() {} } },
      }),
      false,
    );
    assert.equal(fake.activeOverlays().length, 0);

    ctrl.dispose();
  });

  it("cleans up overlays and input listeners with zero leaks on detach and dispose", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();
    const detach = ctrl.attach(fake.tui);

    assert.equal(ctrl.isAttached(), true);
    assert.equal(fake.inputListeners.size, 1);

    ctrl.show({
      triggerId: "footer:worktrees",
      content: { title: "Worktrees", lines: ["feat/a"] },
      anchor: { screenX: 4, screenY: 28 },
    });
    assert.equal(fake.activeOverlays().length, 1);

    detach();
    assert.equal(ctrl.isAttached(), false);
    assert.equal(fake.activeOverlays().length, 0);
    assert.equal(fake.inputListeners.size, 0);
  });

  it("wrapHoverPreview shows preview when collapsed, suppresses when expanded, and respects pinOnClick", () => {
    const fake = createFakeTui();
    const ctrl = new TuiTooltipController();
    ctrl.attach(fake.tui);

    const collapsed = wrapHoverPreview(new Text("collapsed card", 0, 0), {
      triggerId: "card:1",
      expanded: false,
      pinOnClick: true,
      controller: ctrl,
      getPreview: () => buildPreviewTooltipContent("Card 1", "Line A\nLine B\nLine C"),
    });

    const moveRes = collapsed.handleMouse?.(makeMouseEvent({ type: "move" }));
    assert.equal(moveRes?.handled, true);
    assert.equal(fake.activeOverlays().length, 1);
    assert.ok(fake.overlays[0].component.render(80).join("\n").includes("Line A"));

    // Click pins on custom message card (pinOnClick: true)
    const clickRes = collapsed.handleMouse?.(makeMouseEvent({ type: "click", button: "left" }));
    assert.equal(clickRes?.handled, true);
    assert.equal(ctrl.getActiveState()?.pinned, true);

    // Click-to-expand tool card (pinOnClick: false) dismisses tooltip and lets parent MouseRegion handle click
    const toolCard = wrapHoverPreview(new Text("tool card", 0, 0), {
      triggerId: "tool:1",
      expanded: false,
      pinOnClick: false,
      controller: ctrl,
      getPreview: () => buildPreviewTooltipContent("subagent", "Tool output line"),
    });
    ctrl.dismiss();
    toolCard.handleMouse?.(makeMouseEvent({ type: "move" }));
    assert.equal(ctrl.getActiveState()?.triggerId, "tool:1");
    const toolClick = toolCard.handleMouse?.(makeMouseEvent({ type: "click", button: "left" }));
    assert.equal(toolClick, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    // Expanded card suppresses hover preview completely
    const expanded = wrapHoverPreview(new Text("expanded card", 0, 0), {
      triggerId: "card:2",
      expanded: true,
      controller: ctrl,
      getPreview: () => buildPreviewTooltipContent("Card 2", "Should not show"),
    });
    const expandedMove = expanded.handleMouse?.(makeMouseEvent({ type: "move" }));
    assert.equal(expandedMove, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    assert.equal(isPointInRect(5, 5, { x: 5, y: 5, width: 1, height: 1 }), true);
    assert.equal(isPointInRect(6, 5, { x: 5, y: 5, width: 1, height: 1 }), false);

    ctrl.dispose();
  });

  it("preserves ANSI SGR color sequences while stripping unsafe control sequences", () => {
    const rendered = renderTooltipBox(
      {
        title: "\x1b[38;5;39mColored Title\x1b[39m\x1b]0;evil\x07",
        lines: ["\x1b[32m● active\x1b[39m \x1b[2Jclean\x07"],
      },
      { maxWidth: 48, maxLines: 4 },
    );
    const joined = rendered.lines.join("\n");
    assert.ok(joined.includes("\x1b[32m"), "expected SGR foreground escape to be preserved");
    assert.ok(joined.includes("\x1b[39m"), "expected SGR reset escape to be preserved");
    assert.ok(!joined.includes("[32m") || joined.includes("\x1b[32m"), "must not leave bare [32m text");
    assert.ok(!joined.includes("evil"), "OSC title sequence must be stripped");
    assert.ok(!joined.includes("\x1b[2J"), "non-SGR CSI clear sequence must be stripped");
    assert.ok(!joined.includes("\x07"), "BEL control char must be stripped");
  });

  it("bounds huge single-line previews without stalling hover", () => {
    const huge = "x".repeat(250_000);
    const start = performance.now();
    const preview = buildPreviewTooltipContent("TaskGet", huge, { maxLines: 10, maxWidth: 60 });
    assert.ok(preview);
    const rendered = renderTooltipBox(preview, { maxWidth: 60, maxLines: 10 });
    const elapsedMs = performance.now() - start;

    assert.equal(rendered.height, 12); // top + 10 lines + bottom
    assert.ok(rendered.lines.some((l) => l.includes("…")));
    assert.ok(elapsedMs < 500, `huge preview render should stay fast (took ${elapsedMs.toFixed(1)}ms)`);
  });

  it("exercises exported global helpers (attachTooltipTui, showTooltip, togglePinnedTooltip, dismissTooltip, detachTooltipTui)", () => {
    const fake = createFakeTui(100, 30);
    try {
      attachTooltipTui(fake.tui);
      assert.equal(getTooltipController().isAttached(), true);

      const req = {
        triggerId: "global:helper:1",
        content: { title: "Helper Test", lines: ["hello from global helper"] },
        anchor: { screenX: 10, screenY: 28, triggerRect: { x: 8, y: 28, width: 10, height: 1 } },
      };

      assert.equal(showTooltip(req), true);
      assert.equal(fake.activeOverlays().length, 1);
      assert.equal(getTooltipController().getActiveState()?.pinned, false);

      assert.equal(togglePinnedTooltip(req), true);
      assert.equal(getTooltipController().getActiveState()?.pinned, true);

      // onlyUnpinned must leave pinned tooltip active
      assert.equal(dismissTooltip({ onlyUnpinned: true }), false);
      assert.equal(fake.activeOverlays().length, 1);

      // Unconditional dismiss closes pinned tooltip
      assert.equal(dismissTooltip({ triggerId: "global:helper:1" }), true);
      assert.equal(fake.activeOverlays().length, 0);

      // Second togglePin opens then toggles closed
      assert.equal(togglePinnedTooltip(req), true);
      assert.equal(togglePinnedTooltip(req), false);
      assert.equal(fake.activeOverlays().length, 0);

      detachTooltipTui(fake.tui);
      assert.equal(getTooltipController().isAttached(), false);
      assert.equal(fake.inputListeners.size, 0);
    } finally {
      disposeTooltips();
    }
  });

  it("renders a compact 18x9 inline image tooltip box for Kitty without footerHint while unpinned", () => {
    const savedCaps = getCapabilities();
    const url = "http://192.168.10.20:19190";
    const png = renderQrPng(url, { quietZone: 2, moduleSize: 6 })!;
    const unicodeFallback = renderQrUnicodeLines(url, { quietZone: 1, ansi: true })!;
    const content = {
      title: "pi-dash QR",
      lines: unicodeFallback,
      image: { ...png, maxWidthCells: 14, maxHeightCells: 7 },
      footerHint: "ignored while unpinned",
    };

    try {
      setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
      const box = renderTooltipBox(content, { maxWidth: 40, maxLines: 20 });

      assert.equal(box.width, 18);
      assert.equal(box.height, 9); // top border + 7 image rows + bottom border
      assert.ok(typeof box.imageId === "number" && box.imageId > 0);
      assert.ok(box.lines[0].startsWith("╭─") && box.lines[0].endsWith("╮"));
      assert.ok(box.lines[1].includes("\x1b_G"));
      assert.ok(box.lines[1].includes("C=1"));
      assert.ok(box.lines[1].endsWith(" │"));
      assert.ok(box.lines[box.lines.length - 1].startsWith("╰"));
      for (const line of box.lines) {
        assert.equal(visibleWidth(line), box.width);
      }
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("appends footerHint row to inline image tooltip box when pinned", () => {
    const savedCaps = getCapabilities();
    const png = renderQrPng("http://192.168.10.20:19190", { quietZone: 2, moduleSize: 6 })!;
    try {
      setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
      const pinnedBox = renderTooltipBox(
        {
          title: "pi-dash QR",
          lines: ["fallback"],
          image: { ...png, maxWidthCells: 14, maxHeightCells: 7 },
          footerHint: "scan",
        },
        { maxWidth: 40, maxLines: 20, pinned: true },
      );

      assert.equal(pinnedBox.width, 18);
      assert.equal(pinnedBox.height, 10);
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("renders a compact 18x9 inline image tooltip box for iTerm2", () => {
    const savedCaps = getCapabilities();
    const png = renderQrPng("http://192.168.10.20:19190", { quietZone: 2, moduleSize: 6 })!;
    try {
      setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
      const box = renderTooltipBox(
        {
          title: "pi-dash QR",
          lines: ["fallback"],
          image: { ...png, maxWidthCells: 14, maxHeightCells: 7 },
        },
        { maxWidth: 40, maxLines: 20 },
      );

      assert.equal(box.width, 18);
      assert.equal(box.height, 9);
      assert.equal(box.imageId, undefined);
      // Rows 1..6 are cleared interior rows, row 7 moves cursor up 6 rows and emits OSC 1337
      assert.ok(!box.lines[1].includes("\x1b]1337;"));
      assert.ok(box.lines[7].includes("\x1b[6A\x1b]1337;File="));
      assert.ok(box.lines[7].endsWith(" │"));
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("falls back seamlessly to compact Unicode lines when terminal reports images: null", () => {
    const savedCaps = getCapabilities();
    const url = "http://192.168.10.20:19190";
    const png = renderQrPng(url, { quietZone: 2, moduleSize: 6 })!;
    const unicodeFallback = renderQrUnicodeLines(url, { quietZone: 1, ansi: true })!;
    try {
      setCapabilities({ images: null, trueColor: true, hyperlinks: false });
      const box = renderTooltipBox(
        {
          title: "pi-dash QR",
          lines: unicodeFallback,
          image: { ...png, maxWidthCells: 14, maxHeightCells: 7 },
        },
        { maxWidth: 40, maxLines: 20 },
      );

      assert.equal(box.imageId, undefined);
      assert.equal(box.width, visibleWidth(unicodeFallback[0]) + 4);
      assert.equal(box.height, unicodeFallback.length + 2);
      assert.ok(box.lines[1].includes("\x1b[30;47m"));
      assert.ok(!box.lines.join("\n").includes("\x1b_G"));
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("reuses active Kitty image ID on repeated hover over the same trigger", () => {
    const savedCaps = getCapabilities();
    const fake = createFakeTui(100, 30);
    const ctrl = new TuiTooltipController();
    const pngA = renderQrPng("http://192.168.10.20:19190", { quietZone: 2, moduleSize: 6 })!;

    try {
      setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
      ctrl.attach(fake.tui);

      const reqA = {
        triggerId: "footer:pidash",
        content: {
          title: "pi-dash QR",
          lines: ["fallback A"],
          image: { ...pngA, maxWidthCells: 14, maxHeightCells: 7 },
        },
        anchor: { screenX: 10, screenY: 28, triggerRect: { x: 8, y: 28, width: 10, height: 1 } },
      };

      assert.equal(ctrl.show(reqA), true);
      const renderedFirst = fake.overlays[0].component.render(100).join("\n");
      const idMatchFirst = /i=(\d+)/.exec(renderedFirst);
      assert.ok(idMatchFirst, "expected Kitty image ID in rendered overlay");

      assert.equal(ctrl.show(reqA), true);
      assert.equal(fake.terminalWrites.length, 0);
      assert.equal(fake.overlays.length, 1);
    } finally {
      ctrl.dispose();
      setCapabilities(savedCaps);
    }
  });

  it("deletes previous Kitty image ID when replacing tooltip with another image", () => {
    const savedCaps = getCapabilities();
    const fake = createFakeTui(100, 30);
    const ctrl = new TuiTooltipController();
    const pngA = renderQrPng("http://192.168.10.20:19190", { quietZone: 2, moduleSize: 6 })!;
    const pngB = renderQrPng("http://192.168.10.20:19290", { quietZone: 2, moduleSize: 6 })!;

    try {
      setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
      ctrl.attach(fake.tui);

      assert.equal(
        ctrl.show({
          triggerId: "footer:pidash",
          content: {
            title: "pi-dash QR",
            lines: ["fallback A"],
            image: { ...pngA, maxWidthCells: 14, maxHeightCells: 7 },
          },
          anchor: { screenX: 10, screenY: 28, triggerRect: { x: 8, y: 28, width: 10, height: 1 } },
        }),
        true,
      );
      const renderedA = fake.overlays[0].component.render(100).join("\n");
      const idMatchA = /i=(\d+)/.exec(renderedA);
      assert.ok(idMatchA, "expected Kitty image ID in rendered overlay");
      const idA = Number.parseInt(idMatchA[1], 10);

      assert.equal(
        ctrl.show({
          triggerId: "footer:pidiff",
          content: {
            title: "pi-diff QR",
            lines: ["fallback B"],
            image: { ...pngB, maxWidthCells: 14, maxHeightCells: 7 },
          },
          anchor: { screenX: 25, screenY: 28, triggerRect: { x: 22, y: 28, width: 10, height: 1 } },
        }),
        true,
      );
      assert.ok(fake.terminalWrites.includes(deleteKittyImage(idA)));
    } finally {
      ctrl.dispose();
      setCapabilities(savedCaps);
    }
  });

  it("deletes active Kitty image ID when dismissing tooltip", () => {
    const savedCaps = getCapabilities();
    const fake = createFakeTui(100, 30);
    const ctrl = new TuiTooltipController();
    const png = renderQrPng("http://192.168.10.20:19290", { quietZone: 2, moduleSize: 6 })!;

    try {
      setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
      ctrl.attach(fake.tui);

      assert.equal(
        ctrl.show({
          triggerId: "footer:pidiff",
          content: {
            title: "pi-diff QR",
            lines: ["fallback"],
            image: { ...png, maxWidthCells: 14, maxHeightCells: 7 },
          },
          anchor: { screenX: 25, screenY: 28, triggerRect: { x: 22, y: 28, width: 10, height: 1 } },
        }),
        true,
      );
      const rendered = fake.overlays[0].component.render(100).join("\n");
      const idMatch = /i=(\d+)/.exec(rendered);
      assert.ok(idMatch, "expected Kitty image ID in rendered overlay");
      const imageId = Number.parseInt(idMatch[1], 10);

      assert.equal(ctrl.dismiss(), true);
      assert.ok(fake.terminalWrites.includes(deleteKittyImage(imageId)));
    } finally {
      ctrl.dispose();
      setCapabilities(savedCaps);
    }
  });

  it("replaces stale pre-reload tooltip controller version while preserving hoverPreviewSeq", () => {
    const g = globalThis as Record<PropertyKey, unknown>;
    const savedStore = g[TUI_TOOLTIP_CONTROLLER_SYMBOL];
    let disposed = 0;
    const staleController = {
      show: () => false,
      dispose: () => {
        disposed += 1;
      },
    };

    try {
      g[TUI_TOOLTIP_CONTROLLER_SYMBOL] = {
        version: 1,
        controller: staleController,
        hoverPreviewSeq: 42,
      };

      const fresh = getTooltipController();
      const replacedStore = g[TUI_TOOLTIP_CONTROLLER_SYMBOL] as {
        version?: number;
        controller: TuiTooltipController;
        hoverPreviewSeq: number;
      };

      assert.equal(disposed, 1);
      assert.notEqual(fresh, staleController as unknown);
      assert.ok(fresh instanceof TuiTooltipController);
      assert.equal(replacedStore.version, 2);
      assert.equal(replacedStore.hoverPreviewSeq, 42);
    } finally {
      g[TUI_TOOLTIP_CONTROLLER_SYMBOL] = savedStore;
    }
  });
});
