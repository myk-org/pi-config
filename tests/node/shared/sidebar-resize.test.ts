/** The resize bar of the sidebars, on a fake element: no browser, port or file. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { attachSidebarResize, loadSidebarWidth, SIDEBAR_WIDTH } from "../../../extensions/shared/ui/sidebar-resize.js";

function setup(t: any, stored: Record<string, string> = {}, fallback?: number) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => stored[key] ?? null, setItem: (key: string, value: string) => { stored[key] = value; } },
  });
  t.after(() => before ? Object.defineProperty(globalThis, "localStorage", before) : Reflect.deleteProperty(globalThis, "localStorage"));
  const listeners: Record<string, (event: any) => void> = {};
  const attributes: Record<string, string> = {};
  const handle: any = {
    focus() {}, setPointerCapture() {},
    setAttribute: (name: string, value: string) => { attributes[name] = value; },
    addEventListener: (name: string, listener: (event: any) => void) => { listeners[name] = listener; },
    removeEventListener: (name: string) => { delete listeners[name]; },
  };
  const widths: number[] = [];
  const detach = attachSidebarResize(handle, (width) => widths.push(width), fallback);
  const fire = (name: string, event: object = {}) => listeners[name]?.({ button: 0, preventDefault() {}, stopPropagation() {}, ...event });
  return { fire, detach, attributes, listeners, stored, width: () => widths.at(-1) };
}

it("drags within the limits and saves once the pointer is released", (t) => {
  const bar = setup(t);
  assert.equal(bar.width(), SIDEBAR_WIDTH.initial);
  bar.fire("pointermove", { clientX: 900 });
  assert.equal(bar.width(), SIDEBAR_WIDTH.initial, "moving without a press does nothing");
  bar.fire("pointerdown", { clientX: 280, pointerId: 1 });
  bar.fire("pointermove", { clientX: 340 });
  assert.equal(bar.width(), 340);
  assert.deepEqual(bar.stored, {}, "nothing is saved while dragging");
  bar.fire("pointermove", { clientX: 5000 });
  bar.fire("lostpointercapture");
  assert.equal(loadSidebarWidth(), SIDEBAR_WIDTH.max);
  bar.fire("pointermove", { clientX: 300 });
  assert.equal(bar.width(), SIDEBAR_WIDTH.max);
});

it("works with the keyboard, and a double click brings the default width back", (t) => {
  const bar = setup(t);
  bar.fire("keydown", { key: "ArrowRight" });
  assert.equal(bar.width(), SIDEBAR_WIDTH.initial + SIDEBAR_WIDTH.step);
  assert.equal(bar.attributes["aria-valuenow"], String(loadSidebarWidth()));
  bar.fire("keydown", { key: "Home" });
  bar.fire("keydown", { key: "ArrowLeft" });
  assert.equal(bar.width(), SIDEBAR_WIDTH.min);
  bar.fire("dblclick");
  assert.equal(loadSidebarWidth(), SIDEBAR_WIDTH.initial);
  bar.detach();
  assert.deepEqual(bar.listeners, {});
});

it("keeps the width of an older version until a new one is saved, and ignores damaged values", (t) => {
  assert.equal(setup(t, {}, 333).width(), 333);
  assert.equal(setup(t, { "pi-sidebar-width": "410" }, 333).width(), 410);
  assert.equal(setup(t, { "pi-sidebar-width": "x" }, NaN).width(), SIDEBAR_WIDTH.initial);
});
