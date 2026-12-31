/**
 * #1537 — Focused single-behavior unit and component tests for PiDash URL deep-linking
 * (`?session=<sessionId>`, `?peer=<comsName>`, optional `&project=<comsProject>`).
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import {
  matchDeepLinkSession,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let App: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ App } = await vite.ssrLoadModule("/src/App.tsx"));
});

after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => { pidashInternals[key] = value; },
  });
}

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  emitOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emitMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const mounted: Root[] = [];
const originalLocalStorage = globalThis.localStorage;
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;
const originalLocation = globalThis.location;

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  FakeWebSocket.instances = [];
  if (originalLocalStorage === undefined) {
    delete (globalThis as any).localStorage;
  } else {
    Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
  }
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  if (originalLocation === undefined) {
    delete (globalThis as any).location;
  } else {
    Object.defineProperty(globalThis, "location", { value: originalLocation, configurable: true, writable: true });
  }
});

function installMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return map;
}

function makeSession(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    pid: 1000,
    cwd: "/home/dev/git/pi-config",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: "2026-01-01T00:00:00Z",
    lastActivity: 1000,
    active: true,
    activity: "idle",
    ...overrides,
  };
}

function watchedSessionIds(ws: FakeWebSocket): string[] {
  return ws.sent
    .filter((msg) => msg.type === "watch" && typeof msg.sessionId === "string")
    .map((msg) => msg.sessionId as string);
}

async function mountApp(opts: {
  search: string;
  initialSessions: SessionInfo[];
  storage?: Record<string, string>;
  width?: number;
}) {
  const { container, document: doc } = installReactDomShim();
  if (opts.width) globalThis.innerWidth = opts.width;
  const origCreateElement = doc.createElement;
  doc.createElement = (tag: string) => {
    const el = origCreateElement(tag);
    if (String(tag).toLowerCase() === "select") {
      Object.defineProperty(el, "options", {
        get: () => elements(el, "option"),
      });
    }
    return el;
  };
  installMockStorage(opts.storage ?? {});
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: "127.0.0.1:19190", search: opts.search },
    configurable: true,
    writable: true,
  });
  let currentSessions = opts.initialSessions;
  globalThis.fetch = (async () => ({
    ok: true,
    json: async () => currentSessions.map((s) => ({ ...s })),
  })) as unknown as typeof fetch;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(createElement(App));
  });
  const ws = FakeWebSocket.instances.at(-1)!;
  await act(async () => {
    ws.emitOpen();
  });
  // Flush microtasks so /api/sessions fetch + restore effect settle.
  await act(async () => {
    await Promise.resolve();
  });
  return {
    container,
    ws,
    setSessions: (next: SessionInfo[]) => { currentSessions = next; },
  };
}

describe("matchDeepLinkSession (#1537)", () => {
  it("disambiguates same-named peers using exact comsProject", () => {
    const projA = makeSession("s-a", { comsName: "worker", comsProject: "proj-a", active: true });
    const projB = makeSession("s-b", { comsName: "worker", comsProject: "proj-b", active: false });
    assert.equal(
      matchDeepLinkSession([projA, projB], { peer: "worker", project: "proj-b" })?.sessionId,
      "s-b",
    );
  });
});

describe("App URL deep-link integration (#1537)", () => {
  it("cancels a pending deep-link immediately upon manual session selection", async () => {
    const manual = makeSession("manual-session", { pid: 101, name: "Manual Pick" });
    const lateTarget = makeSession("late-target", { pid: 202, comsName: "late-peer" });

    const { container, ws, setSessions } = await mountApp({
      search: "?peer=late-peer",
      initialSessions: [manual],
    });

    assert.deepEqual(watchedSessionIds(ws), []);

    const manualRow = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "manual-session");
    assert.ok(manualRow, "expected manual-session row in sidebar");
    await act(async () => {
      manualRow.dispatchEvent(new (globalThis as any).MouseEvent("click", { bubbles: true }));
    });
    assert.deepEqual(watchedSessionIds(ws), ["manual-session"]);

    setSessions([manual, lateTarget]);
    await act(async () => {
      ws.emitMessage({ type: "session_added", session: lateTarget });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.deepEqual(watchedSessionIds(ws), ["manual-session"]);
  });
});

describe("New session dialog (#2357)", () => {
  const click = (el: any) => act(async () => { el.dispatchEvent(new Event("click", { bubbles: true })); });
  const button = (container: any, label: string) => elements(container, "button").find((b) => b.getAttribute("aria-label") === label || b.textContent === label)!;
  const sessions = [
    makeSession("a1", { name: "First", cwd: "/home/dev/alpha" }),
    makeSession("a2", { name: "Second", cwd: "/home/dev/alpha", activity: "working" }),
    makeSession("b1", { name: "Other", cwd: "/home/dev/beta" }),
    makeSession("sub", { cwd: "/home/dev/beta", subagentChild: true, parentSessionId: "b1" }),
    makeSession("peer", { cwd: "/home/dev/beta", supervisedPeer: true }),
    makeSession("gone", { cwd: "/home/dev/gamma", active: false }),
  ];
  const saved = { "pidash-state": JSON.stringify({ sidebarWidth: 280, sidebarCollapsed: false, watchPid: null, watchSessionId: "a1" }) };
  const sentTo = (ws: FakeWebSocket) => ws.sent.filter((m) => m.command === "new-session").map((m) => m.sessionId);

  it("offers every open Pi, also two of one project, and creates in the chosen one", async () => {
    const { container, ws } = await mountApp({ search: "", initialSessions: sessions, storage: saved });
    await click(button(container, "New session"));
    const select = elements(container, "select").find((el) => el.getAttribute("id") === "new-session-target")!;
    assert.deepEqual(
      elements(select, "option").map((o) => o.textContent),
      ["alpha · First · main", "alpha · Second · main · working", "beta · Other · main"],
    );
    (select as any).value = "b1";
    await act(async () => { select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(button(container, "Create"));
    assert.deepEqual(sentTo(ws), ["b1"]);
    assert.deepEqual(watchedSessionIds(ws), ["a1", "b1"]);
  });

  it("does not follow the new session after the user went to another one", async () => {
    const { container, ws, setSessions } = await mountApp({ search: "", initialSessions: sessions, storage: saved });
    const row = (id: string) => elements(container, "div").find((el) => el.getAttribute("data-session-id") === id)!;
    await click(button(row("b1"), "New session here"));
    await click(button(container, "Create"));
    await click(row("a2"));
    const created = makeSession("b2", { cwd: "/home/dev/beta" });
    setSessions([...sessions, created]);
    await act(async () => { ws.emitMessage({ type: "session_added", session: created }); });
    assert.ok(row("b2"));
    assert.deepEqual(watchedSessionIds(ws), ["a1", "b1", "a2"]);
  });
});
