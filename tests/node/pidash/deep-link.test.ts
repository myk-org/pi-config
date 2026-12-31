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
  DEEP_LINK_INACTIVE_PEER_SETTLE_MS,
  isDefinitiveDeepLinkMatch,
  matchDeepLinkSession,
  parsePidashDeepLink,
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

describe("parsePidashDeepLink (#1537)", () => {
  it("parses the session query parameter", () => {
    assert.deepEqual(parsePidashDeepLink("?session=123:/work/app"), { session: "123:/work/app" });
  });

  it("parses the peer query parameter", () => {
    assert.deepEqual(parsePidashDeepLink("?peer=peer-1537"), { peer: "peer-1537" });
  });

  it("parses peer with a project disambiguator", () => {
    assert.deepEqual(
      parsePidashDeepLink("?peer=peer-1537&project=home__dev__git__pi-config"),
      { peer: "peer-1537", project: "home__dev__git__pi-config" },
    );
  });

  it("trims whitespace from deep-link parameter values", () => {
    assert.deepEqual(
      parsePidashDeepLink("?session=%20s-1%20&peer=%20worker%20&project=%20proj-a%20"),
      { session: "s-1", peer: "worker", project: "proj-a" },
    );
  });

  it("parses a query string without a leading question mark", () => {
    assert.deepEqual(parsePidashDeepLink("peer=worker&project=proj-a"), { peer: "worker", project: "proj-a" });
  });

  it("returns null for an empty query string", () => {
    assert.equal(parsePidashDeepLink(""), null);
    assert.equal(parsePidashDeepLink("?"), null);
    assert.equal(parsePidashDeepLink(null), null);
    assert.equal(parsePidashDeepLink(undefined), null);
  });

  it("returns null for whitespace-only deep-link parameters", () => {
    assert.equal(parsePidashDeepLink("?session=%20%20&peer=%09"), null);
  });

  it("returns null when only project is provided without session or peer", () => {
    assert.equal(parsePidashDeepLink("?project=home__dev__git__pi-config"), null);
  });

  it("returns null for unrelated query parameters", () => {
    assert.equal(parsePidashDeepLink("?foo=bar&baz=1"), null);
  });
});

describe("matchDeepLinkSession (#1537)", () => {
  it("matches an exact sessionId", () => {
    const s1 = makeSession("s1");
    const s2 = makeSession("s2");
    assert.equal(matchDeepLinkSession([s1, s2], { session: "s2" })?.sessionId, "s2");
  });

  it("prioritizes exact sessionId over peer when both are present", () => {
    const byId = makeSession("s-exact", { comsName: "other" });
    const byPeer = makeSession("s-peer", { comsName: "target-peer" });
    assert.equal(
      matchDeepLinkSession([byPeer, byId], { session: "s-exact", peer: "target-peer" })?.sessionId,
      "s-exact",
    );
  });

  it("falls back to peer when sessionId is missing from the session list", () => {
    const byPeer = makeSession("s-peer", { comsName: "target-peer", comsProject: "proj-a" });
    assert.equal(
      matchDeepLinkSession([byPeer], { session: "missing", peer: "target-peer", project: "proj-a" })?.sessionId,
      "s-peer",
    );
  });

  it("matches a peer by comsName when no project filter is specified", () => {
    const s1 = makeSession("s1", { comsName: "alpha" });
    const s2 = makeSession("s2", { comsName: "beta" });
    assert.equal(matchDeepLinkSession([s1, s2], { peer: "beta" })?.sessionId, "s2");
  });

  it("prefers an active peer over an inactive peer with the same comsName", () => {
    const inactive = makeSession("s-old", { comsName: "worker", active: false });
    const active = makeSession("s-live", { comsName: "worker", active: true });
    assert.equal(matchDeepLinkSession([inactive, active], { peer: "worker" })?.sessionId, "s-live");
  });

  it("selects an inactive peer when no active peer shares the comsName", () => {
    const inactive = makeSession("s-old", { comsName: "worker", active: false });
    assert.equal(matchDeepLinkSession([inactive], { peer: "worker" })?.sessionId, "s-old");
  });

  it("disambiguates same-named peers using exact comsProject", () => {
    const projA = makeSession("s-a", { comsName: "worker", comsProject: "proj-a", active: true });
    const projB = makeSession("s-b", { comsName: "worker", comsProject: "proj-b", active: false });
    assert.equal(
      matchDeepLinkSession([projA, projB], { peer: "worker", project: "proj-b" })?.sessionId,
      "s-b",
    );
  });

  it("prefers an active peer within the matching comsProject", () => {
    const inactiveB = makeSession("s-b-old", { comsName: "worker", comsProject: "proj-b", active: false });
    const activeB = makeSession("s-b-live", { comsName: "worker", comsProject: "proj-b", active: true });
    const activeA = makeSession("s-a-live", { comsName: "worker", comsProject: "proj-a", active: true });
    assert.equal(
      matchDeepLinkSession([activeA, inactiveB, activeB], { peer: "worker", project: "proj-b" })?.sessionId,
      "s-b-live",
    );
  });

  it("returns null when comsName exists only in a different comsProject", () => {
    const projA = makeSession("s-a", { comsName: "worker", comsProject: "proj-a", active: true });
    assert.equal(matchDeepLinkSession([projA], { peer: "worker", project: "proj-b" }), null);
  });

  it("returns null cleanly when no session matches the target", () => {
    const s1 = makeSession("s1", { comsName: "alpha", comsProject: "proj-a" });
    assert.equal(matchDeepLinkSession([s1], { session: "nonexistent" }), null);
    assert.equal(matchDeepLinkSession([s1], { peer: "ghost" }), null);
    assert.equal(matchDeepLinkSession([], { session: "s1" }), null);
    assert.equal(matchDeepLinkSession([s1], null), null);
  });
});

describe("isDefinitiveDeepLinkMatch (#1537)", () => {
  it("treats exact sessionId match as definitive even when inactive", () => {
    const inactive = makeSession("s1", { active: false });
    assert.equal(isDefinitiveDeepLinkMatch(inactive, { session: "s1" }), true);
  });

  it("treats active peer match as definitive", () => {
    const active = makeSession("s1", { active: true, comsName: "worker" });
    assert.equal(isDefinitiveDeepLinkMatch(active, { peer: "worker" }), true);
  });

  it("treats inactive peer match as provisional", () => {
    const inactive = makeSession("s1", { active: false, comsName: "worker" });
    assert.equal(isDefinitiveDeepLinkMatch(inactive, { peer: "worker" }), false);
  });
});

describe("App URL deep-link integration (#1537)", () => {
  it("selects the ?session= target over stale localStorage on initial load", async () => {
    const stale = makeSession("stale-session", { pid: 101, name: "Stale" });
    const target = makeSession("target-session", { pid: 202, name: "Target" });

    const { ws } = await mountApp({
      search: "?session=target-session",
      initialSessions: [stale, target],
      storage: {
        "pidash-state": JSON.stringify({
          sidebarWidth: 280,
          sidebarCollapsed: false,
          watchPid: 101,
          watchSessionId: "stale-session",
          activePanel: null,
        }),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["target-session"]);
  });

  it("selects the ?peer= target with project disambiguator over stale localStorage", async () => {
    const stale = makeSession("stale-session", { pid: 101, name: "Stale" });
    const wrongProject = makeSession("wrong-proj", {
      pid: 201,
      comsName: "peer-1537",
      comsProject: "other-proj",
      active: true,
    });
    const inactiveTarget = makeSession("inactive-target", {
      pid: 202,
      comsName: "peer-1537",
      comsProject: "home__dev__git__pi-config",
      active: false,
    });
    const activeTarget = makeSession("active-target", {
      pid: 203,
      comsName: "peer-1537",
      comsProject: "home__dev__git__pi-config",
      active: true,
    });

    const { ws } = await mountApp({
      search: "?peer=peer-1537&project=home__dev__git__pi-config",
      initialSessions: [stale, wrongProject, inactiveTarget, activeTarget],
      storage: {
        "pidash-state": JSON.stringify({
          sidebarWidth: 280,
          sidebarCollapsed: false,
          watchPid: 101,
          watchSessionId: "stale-session",
          activePanel: null,
        }),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["active-target"]);
  });

  it("switches from localStorage fallback to a late-arriving session on session_added", async () => {
    const stale = makeSession("stale-session", { pid: 101, name: "Stale" });
    const late = makeSession("late-target", { pid: 303, name: "Late Peer" });

    const { ws, setSessions } = await mountApp({
      search: "?session=late-target",
      initialSessions: [stale],
      storage: {
        "pidash-state": JSON.stringify({
          sidebarWidth: 280,
          sidebarCollapsed: false,
          watchPid: 101,
          watchSessionId: "stale-session",
          activePanel: null,
        }),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["stale-session"]);

    setSessions([stale, late]);
    await act(async () => {
      ws.emitMessage({ type: "session_added", session: late });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.deepEqual(watchedSessionIds(ws), ["stale-session", "late-target"]);
  });

  it("resolves a late-arriving peer when session_updated populates COMS metadata", async () => {
    const peerWithoutMeta = makeSession("peer-sess", { pid: 404, name: "Booting Peer" });

    const { ws } = await mountApp({
      search: "?peer=peer-1537&project=proj-x",
      initialSessions: [peerWithoutMeta],
    });

    assert.deepEqual(watchedSessionIds(ws), []);

    await act(async () => {
      ws.emitMessage({
        type: "session_updated",
        session: { sessionId: "peer-sess", comsName: "peer-1537", comsProject: "proj-x" },
      });
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-sess"]);
  });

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

  it("falls back to saved localStorage session for an unmatched deep-link target", async () => {
    const existing = makeSession("existing-session", { pid: 101, name: "Existing" });

    const { ws } = await mountApp({
      search: "?session=does-not-exist",
      initialSessions: [existing],
      storage: {
        "pidash-state": JSON.stringify({
          sidebarWidth: 280,
          sidebarCollapsed: false,
          watchPid: 101,
          watchSessionId: "existing-session",
          activePanel: null,
        }),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["existing-session"]);
  });

  it("leaves no session selected for an unmatched deep-link when localStorage is empty", async () => {
    const existing = makeSession("existing-session", { pid: 101, name: "Existing" });

    const { container, ws } = await mountApp({
      search: "?session=does-not-exist",
      initialSessions: [existing],
    });

    assert.deepEqual(watchedSessionIds(ws), []);
    assert.match(container.textContent, /Select a session/);
  });

  it("promotes a provisional inactive peer match when an active peer arrives during the settling window", async () => {
    const inactivePeer = makeSession("peer-old", {
      pid: 101,
      comsName: "worker",
      comsProject: "proj-a",
      active: false,
    });
    const activePeer = makeSession("peer-live", {
      pid: 202,
      comsName: "worker",
      comsProject: "proj-a",
      active: true,
    });

    const { ws, setSessions } = await mountApp({
      search: "?peer=worker&project=proj-a",
      initialSessions: [inactivePeer],
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);

    setSessions([inactivePeer, activePeer]);
    await act(async () => {
      ws.emitMessage({ type: "session_added", session: activePeer });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-old", "peer-live"]);
  });

  it("commits an inactive peer match after the settling timeout expires", async () => {
    const inactivePeer = makeSession("peer-old", {
      pid: 101,
      comsName: "worker",
      comsProject: "proj-a",
      active: false,
    });
    const lateActivePeer = makeSession("peer-live", {
      pid: 202,
      comsName: "worker",
      comsProject: "proj-a",
      active: true,
    });

    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const settleCallbacks: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === DEEP_LINK_INACTIVE_PEER_SETTLE_MS) {
        settleCallbacks.push(fn);
        return 777 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: any) => {
      if (id === 777) return;
      origClearTimeout(id);
    }) as typeof clearTimeout;

    try {
      const { ws, setSessions } = await mountApp({
        search: "?peer=worker&project=proj-a",
        initialSessions: [inactivePeer],
      });

      assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);
      assert.equal(settleCallbacks.length, 1);

      await act(async () => {
        settleCallbacks[0]();
      });

      setSessions([inactivePeer, lateActivePeer]);
      await act(async () => {
        ws.emitMessage({ type: "session_added", session: lateActivePeer });
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("cancels a provisional inactive peer match upon manual session selection", async () => {
    const inactivePeer = makeSession("peer-old", {
      pid: 101,
      comsName: "worker",
      comsProject: "proj-a",
      active: false,
    });
    const manualPick = makeSession("manual-session", { pid: 102, name: "Manual Pick" });
    const activePeer = makeSession("peer-live", {
      pid: 202,
      comsName: "worker",
      comsProject: "proj-a",
      active: true,
    });

    const { container, ws, setSessions } = await mountApp({
      search: "?peer=worker&project=proj-a",
      initialSessions: [inactivePeer, manualPick],
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);

    const manualRow = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "manual-session");
    assert.ok(manualRow, "expected manual-session row in sidebar");
    await act(async () => {
      manualRow.dispatchEvent(new (globalThis as any).MouseEvent("click", { bubbles: true }));
    });
    assert.deepEqual(watchedSessionIds(ws), ["peer-old", "manual-session"]);

    setSessions([inactivePeer, manualPick, activePeer]);
    await act(async () => {
      ws.emitMessage({ type: "session_added", session: activePeer });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-old", "manual-session"]);
  });

  it("restores localStorage normally when only unrelated query parameters exist", async () => {
    const saved = makeSession("saved-session", { pid: 101, name: "Saved" });
    const other = makeSession("other-session", { pid: 202, name: "Other" });

    const { ws } = await mountApp({
      search: "?foo=bar",
      initialSessions: [other, saved],
      storage: {
        "pidash-state": JSON.stringify({
          sidebarWidth: 280,
          sidebarCollapsed: false,
          watchPid: 101,
          watchSessionId: "saved-session",
          activePanel: null,
        }),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["saved-session"]);
  });

  it("preserves the deep-linked session across WebSocket reconnect", async () => {
    const stale = makeSession("stale-session", { pid: 101, name: "Stale" });
    const target = makeSession("target-session", { pid: 202, name: "Target" });

    const origSetTimeout = globalThis.setTimeout;
    const reconnectCallbacks: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === 3000) {
        reconnectCallbacks.push(fn);
        return 999 as unknown as ReturnType<typeof setTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof setTimeout;

    try {
      const { ws } = await mountApp({
        search: "?session=target-session",
        initialSessions: [stale, target],
        storage: {
          "pidash-state": JSON.stringify({
            sidebarWidth: 280,
            sidebarCollapsed: false,
            watchPid: 101,
            watchSessionId: "stale-session",
            activePanel: null,
          }),
        },
      });
      assert.deepEqual(watchedSessionIds(ws), ["target-session"]);

      await act(async () => {
        ws.close();
      });
      assert.equal(reconnectCallbacks.length, 1);

      await act(async () => {
        reconnectCallbacks[0]();
      });
      const reconnectedWs = FakeWebSocket.instances.at(-1)!;
      await act(async () => {
        reconnectedWs.emitOpen();
      });
      await act(async () => {
        await Promise.resolve();
      });

      assert.deepEqual(watchedSessionIds(reconnectedWs), ["target-session"]);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("auto-expands a collapsed parent group in SessionSidebar for a deep-linked nested peer", async () => {
    const parent = makeSession("parent-100", {
      pid: 100,
      cwd: "/home/dev/git/pi-config",
      comsName: "feature-manager",
      comsProject: "home__dev__git__pi-config",
    });
    const nestedPeer = makeSession("peer-200", {
      pid: 200,
      cwd: "/home/dev/git/pi-config/.worktrees/issue-1537",
      comsName: "peer-1537-pidash-deeplink",
      comsProject: "home__dev__git__pi-config",
      supervisedPeer: true,
      parentSessionId: "parent-100",
    });

    const { container, ws } = await mountApp({
      search: "?peer=peer-1537-pidash-deeplink&project=home__dev__git__pi-config",
      initialSessions: [parent, nestedPeer],
      storage: {
        "pidash-collapsed-projects-v2": JSON.stringify(["dir:pi-config", "peers:session:parent-100"]),
      },
    });

    assert.deepEqual(watchedSessionIds(ws), ["peer-200"]);
    const peerRow = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "peer-200");
    assert.ok(peerRow, "expected collapsed project and parent peer group to auto-expand for deep-linked peer");
  });
});

describe("A refresh returns to the last place (#2357)", () => {
  const click = (el: any) => act(async () => { el.dispatchEvent(new Event("click", { bubbles: true })); });
  const overviewButton = (container: any) => elements(container, "button").find((b) => b.getAttribute("aria-pressed") !== null && b.textContent.startsWith("Overview"))!;
  const overviewShown = (container: any) => elements(container, "main").some((el) => el.getAttribute("data-testid") === "pidash-overview");
  const storage = () => ({ "pidash-state": localStorage.getItem("pidash-state")! });
  const one = makeSession("one", { name: "One" });
  const saved = (state: object) => ({ "pidash-state": JSON.stringify({ sidebarWidth: 280, sidebarCollapsed: false, watchPid: null, watchSessionId: "one", ...state }) });

  it("opens the overview again, and the session after it was left", async () => {
    let view = await mountApp({ search: "", initialSessions: [one], storage: saved({}) });
    assert.equal(overviewShown(view.container), false);
    await click(overviewButton(view.container));

    view = await mountApp({ search: "", initialSessions: [one], storage: storage() });
    assert.equal(overviewShown(view.container), true);
    assert.deepEqual(watchedSessionIds(view.ws), ["one"], "the chat behind it is still the last session");
  });

  it("keeps the sidebar of a wide window after a visit in a narrow one", async () => {
    const sidebarShown = (container: any) => overviewButton(container) !== undefined;
    let view = await mountApp({ search: "", initialSessions: [one], storage: saved({}), width: 390 });
    assert.equal(sidebarShown(view.container), false);
    globalThis.innerWidth = 1200;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    assert.equal(sidebarShown(view.container), true, "after making the window wide");

    await mountApp({ search: "", initialSessions: [one], storage: saved({}), width: 390 });
    view = await mountApp({ search: "", initialSessions: [one], storage: storage() });
    assert.equal(sidebarShown(view.container), true, "after a refresh");

    view = await mountApp({ search: "", initialSessions: [one], storage: saved({ sidebarCollapsed: true }), width: 390 });
    globalThis.innerWidth = 1200;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    assert.equal(sidebarShown(view.container), false, "hidden by the user");
  });

  it("opens a linked session, not the saved overview, and Back returns to it from the overview", async () => {
    const urls: string[] = [];
    const originalHistory = (window as any).history;
    const keep = (_s: unknown, _t: string, url: string) => { urls.push(url); };
    (window as any).history = { replaceState: keep, pushState: keep };
    try {
      const { container } = await mountApp({ search: "?session=one", initialSessions: [one], storage: saved({ overviewOpen: true }) });
      assert.equal(overviewShown(container), false);
      assert.equal(urls.length, 0);
      await click(overviewButton(container));
      assert.deepEqual(urls, ["?session=one", "?view=overview"]);
      (globalThis as any).location.search = "?session=one";
      await act(async () => { window.dispatchEvent(new Event("popstate")); });
      assert.equal(overviewShown(container), false);
      assert.equal(urls.length, 2, "going back adds no entry");
    } finally {
      (window as any).history = originalHistory;
    }
  });

  it("does not follow a link any more when its session appears after the overview was opened", async () => {
    const offline = makeSession("peer-old", { comsName: "worker", active: false });
    const { container, ws, setSessions } = await mountApp({ search: "?peer=worker", initialSessions: [offline] });
    assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);
    await click(overviewButton(container));

    const online = makeSession("peer-new", { comsName: "worker" });
    setSessions([offline, online]);
    await act(async () => ws.emitMessage({ type: "session_added", session: online }));
    await act(async () => { await Promise.resolve(); });
    assert.deepEqual(watchedSessionIds(ws), ["peer-old"]);
    assert.equal(overviewShown(container), true);
  });

  it("keeps the saved session while the server shows none", async () => {
    await mountApp({ search: "", initialSessions: [], storage: saved({}) });
    assert.equal(JSON.parse(storage()["pidash-state"]).watchSessionId, "one");
  });

  it("opens a running subagent again, or its parent when it has ended", async () => {
    const sub = makeSession("sub", { subagentChild: true, parentSessionId: "one" });
    const state = saved({ watchSubagentId: "sub" });
    const running = await mountApp({ search: "", initialSessions: [one, sub], storage: state });
    assert.deepEqual(watchedSessionIds(running.ws), ["sub"]);
    assert.equal(JSON.parse(storage()["pidash-state"]).watchSubagentId, "sub");

    const ended = await mountApp({ search: "", initialSessions: [one], storage: state });
    assert.deepEqual(watchedSessionIds(ended.ws), ["one"]);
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

  it("starts from a session row with that Pi chosen, and goes back on cancel", async () => {
    const { container, ws } = await mountApp({ search: "", initialSessions: sessions, storage: saved });
    const row = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "a2")!;
    await click(button(row, "New session here"));
    assert.deepEqual(watchedSessionIds(ws), ["a1", "a2"]);
    await click(button(container, "Cancel"));
    assert.deepEqual(watchedSessionIds(ws), ["a1", "a2", "a1"]);
    assert.deepEqual(sentTo(ws), []);
  });

  it("opens the created session, which has another id in the same Pi", async () => {
    const { container, ws, setSessions } = await mountApp({ search: "", initialSessions: sessions, storage: saved });
    const row = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "b1")!;
    await click(button(row, "New session here"));
    await click(button(container, "Create"));
    const elsewhere = makeSession("elsewhere", { cwd: "/home/dev/beta", pid: 2000 });
    setSessions([...sessions, elsewhere, makeSession("b2", { cwd: "/home/dev/beta" })]);
    await act(async () => { ws.emitMessage({ type: "session_added", session: elsewhere }); });
    assert.deepEqual(watchedSessionIds(ws), ["a1", "b1", "b2"]);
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

  it("offers only the models of the chosen Pi", async () => {
    const { container, ws } = await mountApp({ search: "", initialSessions: sessions, storage: saved });
    await click(button(container, "New session"));
    const models = (id: string, name: string) => ({ type: "models-list", sourceSessionId: id, models: [{ id: name, name, provider: "p" }] });
    const dialog = elements(container, "select").find((el) => el.getAttribute("id") === "new-session-target")!.parentNode!.parentNode as any;
    assert.match(dialog.textContent, /Loading models/);
    await act(async () => { ws.emitMessage(models("a1", "Mine")); ws.emitMessage(models("b1", "Late answer")); });
    assert.match(dialog.textContent, /Mine/);
    assert.doesNotMatch(dialog.textContent, /Late answer/);
    await act(async () => { ws.emitMessage({ type: "models-list", sourceSessionId: "a1", models: [] }); });
    assert.match(dialog.textContent, /No models found/);
  });

  it("leaves no session open when it is cancelled on an overview without one", async () => {
    const { container, ws } = await mountApp({ search: "", initialSessions: sessions });
    await click(button(container, "New session"));
    assert.equal(watchedSessionIds(ws).length, 1);
    await click(button(container, "Cancel"));
    assert.equal(elements(container, "div").some((el) => el.getAttribute("data-testid") === "pidash-session-header"), false);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });
    const state = JSON.parse(globalThis.localStorage.getItem("pidash-state") ?? "{}");
    assert.equal(state.watchSessionId ?? null, null);
  });
});

it("opens the session of the folder that another page shows (#2382)", () => {
  const target = parsePidashDeepLink("?worktree=%2Fhome%2Fdev%2Fapp");
  const inFolder = (id: string, cwd: string, active = true) => makeSession(id, { cwd, active });
  const find = (...sessions: any[]) => matchDeepLinkSession(sessions, target)?.sessionId;
  assert.equal(find(inFolder("other", "/home/dev/app2"), inFolder("wt", "/home/dev/app/.worktrees/x"), inFolder("main", "/home/dev/app")), "main");
  assert.equal(find(inFolder("old", "/home/dev/app", false), inFolder("wt", "/home/dev/app/.worktrees/x")), "wt");
  assert.equal(find(inFolder("other", "/home/dev/app2")), undefined);
});
