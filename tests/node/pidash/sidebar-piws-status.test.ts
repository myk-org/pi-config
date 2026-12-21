/**
 * #1983 — Unit tests for PiDash sidebar pi-ws-server status indicator and popover,
 * plus InfoBar regression guard ensuring pi-ws-server status lives only in SessionSidebar.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim, type FakeElement } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let SessionSidebar: any;
let InfoBar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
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

const mounted: Root[] = [];
const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;
const originalDateNow = Date.now;

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
  Date.now = originalDateNow;
});

function installMockStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return { storage, map };
}

async function flushAsync() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makePiWsPayload(overrides: Record<string, unknown> = {}) {
  return {
    running: true,
    healthy: true,
    status: "ok",
    port: 19310,
    bind: "127.0.0.1",
    pid: 4242,
    sessions: 3,
    peers: 2,
    clients: 4,
    protocolVersion: 1,
    url: "ws://127.0.0.1:19310/ws",
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: "s-1",
    pid: 1,
    cwd: "/tmp/project-alpha",
    branch: "main",
    model: "claude-sonnet",
    startedAt: "now",
    lastActivity: 0,
    active: true,
    ...overrides,
  };
}

function findByTestId(root: FakeElement, testId: string): FakeElement | undefined {
  return elements(root, "").find((el) => typeof el.getAttribute === "function" && el.getAttribute("data-testid") === testId);
}

function triggerLabel(statusEl: FakeElement): string {
  const trigger = elements(statusEl, "button")[0];
  assert.ok(trigger, "pi-ws-server trigger button should exist");
  return elements(trigger, "span").map((span) => span.textContent.trim()).join(" ");
}

interface SidebarRenderOpts {
  sessions?: SessionInfo[];
  activeSessionId?: string | null;
  connected?: boolean;
  collapsed?: boolean;
}

async function renderSidebar(opts: SidebarRenderOpts = {}) {
  installMockStorage();
  const { container, document } = installReactDomShim();
  const root = createRoot(container);
  mounted.push(root);
  const baseProps = {
    sessions: opts.sessions ?? [],
    activeSessionId: opts.activeSessionId ?? null,
    connected: opts.connected ?? true,
    collapsed: opts.collapsed ?? false,
    onSelect: () => {},
    onToggle: () => {},
  };
  await act(async () => root.render(createElement(SessionSidebar, baseProps)));
  await flushAsync();
  return {
    container,
    document,
    root,
    rerender: async (next: SidebarRenderOpts) => {
      await act(async () => root.render(createElement(SessionSidebar, { ...baseProps, ...next })));
      await flushAsync();
    },
  };
}

function setupDaemonCounter(startMs = 10_000) {
  let nowMs = startMs;
  Date.now = () => nowMs;
  let count = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (!String(input).startsWith("/api/daemons")) return { ok: false, json: async () => ({}) };
    count++;
    return { ok: true, json: async () => ({ piWs: makePiWsPayload({ sessions: count }) }) };
  }) as any;
  return {
    get count() { return count; },
    advance(ms: number) { nowMs += ms; },
  };
}

interface DeferredFetch {
  signal: AbortSignal;
  resolve: (payload: Record<string, unknown>) => void;
}

function setupDeferredDaemonsFetch(): DeferredFetch[] {
  const pending: DeferredFetch[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith("/api/daemons")) {
      return Promise.resolve({ ok: false, json: async () => ({}) });
    }
    return new Promise((resolve) => {
      pending.push({
        signal: init!.signal!,
        resolve: (payload) => resolve({ ok: true, json: async () => ({ piWs: payload }) }),
      });
    });
  }) as any;
  return pending;
}

describe("SessionSidebar pi-ws-server status (#1983)", () => {
  it("renders status badge with zero sessions selected and fetches exact /api/daemons without query params", async () => {
    const daemonUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/daemons")) {
        daemonUrls.push(url);
        return { ok: true, json: async () => ({ piWs: makePiWsPayload({ sessions: 3 }) }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;

    const view = await renderSidebar({ sessions: [], activeSessionId: null });

    assert.deepEqual(daemonUrls, ["/api/daemons"]);
    assert.equal(daemonUrls.some((u) => u.includes("?cwd=")), false);

    const status = findByTestId(view.container, "pidash-piws-status");
    assert.ok(status, "pidash-piws-status should render with zero sessions");
    assert.equal(triggerLabel(status), "● ws · 3");

    const header = findByTestId(view.container, "sidebar-header");
    assert.ok(header, "sidebar-header should exist");
    const headerClass = String((header as any).className ?? header.getAttribute("class") ?? "");
    assert.match(headerClass, /\bflex-wrap\b/, "sidebar header should use flex-wrap so narrow 200px sidebars do not clip right-hand controls");
  });

  it("opens popover with full pi-ws-server details and Copy button on click", async () => {
    const payload = makePiWsPayload({
      bind: "192.168.100.42",
      port: 19455,
      url: "ws://192.168.100.42:19455/ws/pi-hub-untruncated-endpoint",
      sessions: 5,
      peers: 7,
      clients: 11,
      protocolVersion: 1,
    });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/daemons")) {
        return { ok: true, json: async () => ({ piWs: payload }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;

    const view = await renderSidebar({ sessions: [], activeSessionId: null });

    assert.equal(findByTestId(view.document.body, "pidash-piws-popover"), undefined, "popover absent before click");

    const status = findByTestId(view.container, "pidash-piws-status")!;
    const trigger = elements(status, "button")[0]!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushAsync();

    const popover = findByTestId(view.document.body, "pidash-piws-popover");
    assert.ok(popover, "popover should render after clicking trigger");
    const text = popover.textContent;
    assert.match(text, /running/);
    assert.match(text, /bind:\s*192\.168\.100\.42/);
    assert.match(text, /port:\s*19455/);
    assert.match(text, /url:\s*ws:\/\/192\.168\.100\.42:19455\/ws\/pi-hub-untruncated-endpoint/);
    assert.match(text, /sessions:\s*5/);
    assert.match(text, /peers:\s*7/);
    assert.match(text, /clients:\s*11/);
    assert.match(text, /protocol:\s*v1/);

    const copyBtn = elements(popover, "button").find((b) => b.getAttribute("title") === "Copy pi-ws-server status JSON");
    assert.ok(copyBtn, "CopyButton with expected title should be visible inside popover");
  });

  it("renders stopped indicator with em-dash port when pi-ws-server is stopped", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (!String(input).startsWith("/api/daemons")) return { ok: false, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          piWs: makePiWsPayload({
            running: false,
            healthy: false,
            status: "stopped",
            port: null,
            pid: null,
            sessions: 0,
            peers: 0,
            clients: 0,
            url: null,
          }),
        }),
      };
    }) as any;

    const view = await renderSidebar({ sessions: [], activeSessionId: null });
    const status = findByTestId(view.container, "pidash-piws-status")!;
    assert.equal(triggerLabel(status), "○ ws");
    assert.doesNotMatch(status.textContent, /·/);

    const trigger = elements(status, "button")[0]!;
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushAsync();

    const popover = findByTestId(view.document.body, "pidash-piws-popover");
    assert.ok(popover, "stopped popover should open on click");
    assert.match(popover.textContent, /stopped/);
    assert.match(popover.textContent, /port:\s*—/);
  });

  it("re-fetches /api/daemons immediately when connected changes from false to true", async () => {
    const tracker = setupDaemonCounter();
    const view = await renderSidebar({ connected: false });
    assert.equal(tracker.count, 1, "initial mount fetches once");

    tracker.advance(100);
    await view.rerender({ connected: true });
    assert.equal(tracker.count, 2, "connected false -> true bypasses throttle and fetches immediately");
  });

  it("throttles window focus refetches within 1500ms and refetches after 1500ms", async () => {
    const tracker = setupDaemonCounter();
    await renderSidebar({ connected: true });
    assert.equal(tracker.count, 1, "initial mount fetches once");

    tracker.advance(400);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flushAsync();
    assert.equal(tracker.count, 1, "focus within 1500ms is throttled");

    tracker.advance(1500);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flushAsync();
    assert.equal(tracker.count, 2, "focus after 1500ms triggers fetch");

    tracker.advance(200);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flushAsync();
    assert.equal(tracker.count, 2, "immediate second focus within 1500ms is throttled");
  });

  it("skips refetch on visibilitychange while document is hidden", async () => {
    const tracker = setupDaemonCounter();
    const view = await renderSidebar({ connected: true });
    assert.equal(tracker.count, 1, "initial mount fetches once");

    tracker.advance(1500);
    (view.document as any).hidden = true;
    await act(async () => view.document.dispatchEvent(new Event("visibilitychange")));
    await flushAsync();
    assert.equal(tracker.count, 1, "visibilitychange while hidden does not fetch");
  });

  it("refetches on visibilitychange when document becomes visible after 1500ms", async () => {
    const tracker = setupDaemonCounter();
    const view = await renderSidebar({ connected: true });
    assert.equal(tracker.count, 1, "initial mount fetches once");

    tracker.advance(1500);
    (view.document as any).hidden = false;
    await act(async () => view.document.dispatchEvent(new Event("visibilitychange")));
    await flushAsync();
    assert.equal(tracker.count, 2, "visibilitychange when visible after 1500ms triggers fetch");
  });

  it("throttles popover-open refetch within 1500ms and refetches after 1500ms", async () => {
    const tracker = setupDaemonCounter();
    const view = await renderSidebar({ connected: true });
    assert.equal(tracker.count, 1, "initial mount fetches once");

    const trigger = elements(findByTestId(view.container, "pidash-piws-status")!, "button")[0]!;
    tracker.advance(100);
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushAsync();
    assert.equal(tracker.count, 1, "opening popover within 1500ms is throttled");

    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    tracker.advance(1500);
    await act(async () => trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await flushAsync();
    assert.equal(tracker.count, 2, "opening popover after 1500ms triggers fetch");
  });

  it("ignores stale out-of-order /api/daemons responses via sequence guard", async () => {
    const pending = setupDeferredDaemonsFetch();
    const view = await renderSidebar({ connected: false });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].signal.aborted, false);

    await view.rerender({ connected: true });
    assert.equal(pending.length, 2);
    assert.equal(pending[0].signal.aborted, true, "superseded fetch signal is aborted");
    assert.equal(pending[1].signal.aborted, false);

    pending[1].resolve(makePiWsPayload({ sessions: 9 }));
    await flushAsync();
    assert.equal(triggerLabel(findByTestId(view.container, "pidash-piws-status")!), "● ws · 9");

    pending[0].resolve(makePiWsPayload({ sessions: 1 }));
    await flushAsync();
    assert.equal(
      triggerLabel(findByTestId(view.container, "pidash-piws-status")!),
      "● ws · 9",
      "stale out-of-order response must be ignored",
    );
  });

  it("aborts in-flight /api/daemons request on unmount", async () => {
    const pending = setupDeferredDaemonsFetch();
    const view = await renderSidebar({ connected: false });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].signal.aborted, false);

    await act(async () => view.root.unmount());
    mounted.pop();
    assert.equal(pending[0].signal.aborted, true, "unmount aborts in-flight fetch signal");
  });

  it("hides previously rendered status pill without throwing when /api/daemons fetch rejects", async () => {
    let shouldReject = false;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (!String(input).startsWith("/api/daemons")) return { ok: false, json: async () => ({}) };
      if (shouldReject) throw new Error("network failure");
      return { ok: true, json: async () => ({ piWs: makePiWsPayload({ sessions: 3 }) }) };
    }) as any;

    const view = await renderSidebar({ connected: false });
    assert.ok(findByTestId(view.container, "pidash-piws-status"), "status pill rendered after initial fetch");

    shouldReject = true;
    await view.rerender({ connected: true });
    assert.equal(
      findByTestId(view.container, "pidash-piws-status"),
      undefined,
      "status pill should be cleared when subsequent fetch rejects",
    );
  });

  it("leaves status pill absent without throwing when /api/daemons returns ok: false", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/daemons")) {
        return { ok: false, status: 500, json: async () => ({ error: "internal server error" }) };
      }
      return { ok: false, json: async () => ({}) };
    }) as any;

    const view = await renderSidebar({ sessions: [], activeSessionId: null });
    assert.equal(
      findByTestId(view.container, "pidash-piws-status"),
      undefined,
      "status pill should stay absent on non-ok HTTP response",
    );
  });

  it("skips fetching /api/daemons when sidebar is collapsed", async () => {
    const daemonCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/daemons")) daemonCalls.push(url);
      return { ok: true, json: async () => ({ piWs: makePiWsPayload() }) };
    }) as any;

    const view = await renderSidebar({ collapsed: true });
    assert.deepEqual(daemonCalls, []);
    assert.equal(view.container.textContent, "");
  });
});

describe("InfoBar pi-ws-server regression (#1983)", () => {
  it("renders no pi-ws-server status badge or popover even when /api/daemons returns running piWs", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return {
        ok: true,
        json: async () => ({
          piWs: makePiWsPayload({ sessions: 4 }),
          statuspage: { running: false },
        }),
      };
    }) as any;

    const { container, document } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const active = makeSession();
    await act(async () => root.render(createElement(InfoBar, {
      session: active,
      model: active.model,
      tokens: null,
      send: () => {},
      onMessage: () => () => {},
      activePanel: null,
      onOpenPanel: () => {},
      onCompact: () => {},
    })));
    await flushAsync();

    assert.ok(urls.some((u) => u.startsWith("/api/daemons")), "InfoBar fetched /api/daemons");
    assert.equal(findByTestId(document.body, "pidash-piws-status"), undefined);
    assert.equal(findByTestId(document.body, "pidash-piws-popover"), undefined);
  });
});
