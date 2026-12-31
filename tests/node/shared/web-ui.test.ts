/** What the three web pages share, on fake elements: no browser, port or file. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { attachSidebarResize, goToPlace, loadSidebarWidth, loadTheme, renderServiceNav, saveChoice, SIDEBAR_WIDTH } from "../../../extensions/shared/ui/web-ui.js";

function fakeGlobal(t: any, name: string, value: unknown) {
  const before = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => before ? Object.defineProperty(globalThis, name, before) : Reflect.deleteProperty(globalThis, name));
}

/** `document.cookie` as browsers do it: a write sets one entry, a read lists all. */
function fakeCookies(t: any, stored: Record<string, string>) {
  fakeGlobal(t, "document", {
    get cookie() { return Object.entries(stored).map(([name, value]) => `${name}=${value}`).join("; "); },
    set cookie(text: string) {
      const [name, value] = text.split(";")[0].split("=");
      stored[name] = value;
    },
    createElement: () => {
      const attributes: Record<string, string> = {};
      return { attributes, setAttribute: (name: string, value: string) => { attributes[name] = value; } };
    },
  });
}

function setup(t: any, stored: Record<string, string> = {}, fallback?: number) {
  fakeCookies(t, stored);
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

it("takes the theme of an older version until the user switches in one of the pages", (t) => {
  fakeCookies(t, {});
  fakeGlobal(t, "localStorage", { getItem: (key: string) => (key === "pidash-theme" ? "light" : null) });
  assert.equal(loadTheme(), "light");
  saveChoice("pi-theme", "dark");
  assert.equal(loadTheme(), "dark");
});

it("links the pages in one order, with the session and folder, and without a dead link", (t) => {
  fakeCookies(t, {});
  let links: any[] = [];
  const nav: any = { setAttribute() {}, replaceChildren: (...children: any[]) => { links = children; } };
  renderServiceNav(nav, "pidiff", { pidash: "http://192.0.2.10:19190/" }, { session: "a b", worktree: "/home/dev/x&y" });
  assert.deepEqual(links.map((link) => link.textContent), ["PiDash", "PiDiff", "Status"]);
  assert.equal(links[0].href, "http://192.0.2.10:19190/?session=a+b&worktree=%2Fhome%2Fdev%2Fx%26y");
  assert.equal(links[1].attributes["aria-current"], "page");
  assert.equal(links[2].href, undefined);
  assert.equal(links[2].attributes["aria-disabled"], "true");
});

it("leaves an address behind that Back can return to", (t) => {
  const entries = ["/"];
  fakeGlobal(t, "window", { history: {
    replaceState: (_state: unknown, _title: string, url: string) => { entries[entries.length - 1] = url; },
    pushState: (_state: unknown, _title: string, url: string) => { entries.push(url); },
  } });
  goToPlace("?session=a", "?session=b");
  goToPlace("?session=b", "?session=b");
  goToPlace(null, "?session=c");
  assert.deepEqual(entries, ["?session=a", "?session=b", "?session=c"]);
});
