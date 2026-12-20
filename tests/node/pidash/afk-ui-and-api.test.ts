/**
 * #1540 — Focused single-behavior unit tests for PiDash AFK UI parity (`InfoBar`,
 * `SessionSidebar`), session-state propagation, and loopback `/api/sessions` + `/api/status` exposure.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { writeGlobalAfkPresence } from "../../../extensions/shared/afk-presence.ts";
import { mergeSessionUpdate } from "../../../extensions/pidash/pidash-ui/src/hooks/useSessions.ts";
import { createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import { createDaemonServer } from "../../../scripts/daemon-shared.ts";
import {
  buildSessionUpdatedBroadcast,
  disconnectPidashSession,
  registerPidashSession,
  updatePidashSession,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";
import { makeTempDir } from "../helpers/temp-dirs.js";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let InfoBar: any;
let SessionSidebar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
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

const ambientAfkFile = process.env.PI_AFK_FILE;
let isolatedAfkFile = "";

const mounted: Root[] = [];
beforeEach(() => {
  isolatedAfkFile = path.join(makeTempDir("pidash-afk-file-"), "afk.json");
  process.env.PI_AFK_FILE = isolatedAfkFile;
});

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (ambientAfkFile === undefined) delete process.env.PI_AFK_FILE;
  else process.env.PI_AFK_FILE = ambientAfkFile;
});

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: "sess-1",
    pid: 1234,
    cwd: "/tmp/project",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: new Date().toISOString(),
    lastActivity: Date.now(),
    active: true,
    ...overrides,
  };
}

function invokeApi(
  router: ReturnType<typeof createPidashApiRouter>,
  urlPath: string,
  opts?: { remoteAddress?: string; host?: string },
): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let raw = "";
    let ended = false;
    const req = {
      method: "GET",
      url: urlPath,
      headers: { host: opts?.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts?.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() { return ended; },
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) raw += String(chunk);
        ended = true;
        resolve({ statusCode, body: JSON.parse(raw) });
      },
    } as unknown as ServerResponse;
    router(new URL(urlPath, "http://127.0.0.1:19190"), req, res);
  });
}

describe("PiDash AFK session state", () => {
  it("records afkActive on session registration", () => {
    const sessions = new Map<string, PiClient>();
    const client = registerPidashSession(
      sessions,
      { send() {} },
      { sessionId: "s-afk", pid: 100, cwd: "/tmp/p", afkActive: true, afkReason: "auto", afkScope: "global", afkActivatedAt: 1700000000000 },
      () => {},
    );
    assert.equal(client.session.afkActive, true);
    assert.equal(client.session.afkReason, "auto");
    assert.equal(client.session.afkScope, "global");
    assert.equal(client.session.afkActivatedAt, 1700000000000);
  });

  it("clears AFK metadata when updatePidashSession disables afkActive", () => {
    const session = makeSession({ afkActive: true, afkReason: "manual", afkScope: "local", afkActivatedAt: 12345 });
    updatePidashSession(session, { afkActive: false, afkReason: null, afkScope: null, afkActivatedAt: null });
    assert.equal(session.afkActive, false);
    assert.equal(session.afkReason, undefined);
    assert.equal(session.afkScope, undefined);
    assert.equal(session.afkActivatedAt, undefined);
  });

  it("emits explicit null clears in session_updated wire payload when AFK deactivates", () => {
    const session = makeSession({ afkActive: false });
    const wire = buildSessionUpdatedBroadcast(session, { afkActive: false, afkReason: null, afkScope: null, afkActivatedAt: null });
    assert.equal(wire.session.afkActive, false);
    assert.equal(wire.session.afkReason, null);
    assert.equal(wire.session.afkScope, null);
    assert.equal(wire.session.afkActivatedAt, null);
  });

  it("removes stale AFK metadata in mergeSessionUpdate when afkActive turns false", () => {
    const prev = makeSession({ afkActive: true, afkReason: "auto", afkScope: "global", afkActivatedAt: 999 });
    const next = mergeSessionUpdate(prev, { afkActive: false, afkReason: null as any, afkScope: null as any, afkActivatedAt: null as any });
    assert.equal(next.afkActive, false);
    assert.equal("afkReason" in next, false);
    assert.equal("afkScope" in next, false);
    assert.equal("afkActivatedAt" in next, false);
  });

  it("clears afkActive when session disconnects", () => {
    const sessions = new Map<string, PiClient>();
    const ws = { send() {} };
    const client = registerPidashSession(
      sessions,
      ws,
      { sessionId: "s-disc", pid: 101, cwd: "/tmp/p", afkActive: true, afkReason: "manual", afkScope: "local" },
      () => {},
    );
    disconnectPidashSession(client, ws, "close", () => {});
    assert.equal(client.session.afkActive, false);
    assert.equal(client.session.afkReason, undefined);
    assert.equal(client.session.afkScope, undefined);
  });
});

describe("PiDash AFK UI parity", () => {
  it("renders AFK badge in InfoBar only when session is AFK", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const active = makeSession({ afkActive: true, afkReason: "auto" });
    await act(async () => root.render(createElement(InfoBar, { session: active, model: active.model, tokens: null, send: () => {}, onMessage: () => () => {} })));
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-afk-badge");
    assert.ok(badge);
    assert.equal(badge.textContent.trim(), "AFK");
    assert.match(badge.getAttribute("title") ?? "", /auto-AFK/);

    const inactive = makeSession({ afkActive: false });
    await act(async () => root.render(createElement(InfoBar, { session: inactive, model: inactive.model, tokens: null, send: () => {}, onMessage: () => () => {} })));
    assert.equal(elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-afk-badge"), undefined);
  });

  it("distinguishes local AFK badge from global AFK in InfoBar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const localSession = makeSession({ afkActive: true, afkReason: "manual", afkScope: "local" });
    await act(async () => root.render(createElement(InfoBar, { session: localSession, model: localSession.model, tokens: null, send: () => {}, onMessage: () => () => {} })));
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-afk-badge");
    assert.ok(badge);
    assert.equal(badge.textContent.trim(), "AFK (local)");
    assert.equal(badge.getAttribute("data-afk-scope"), "local");
    assert.match(badge.getAttribute("title") ?? "", /--local/);
  });

  it("renders AFK badge in SessionSidebar only for active AFK sessions", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const active = makeSession({ sessionId: "sidebar-afk", afkActive: true, afkReason: "manual", afkScope: "global" });
    await act(async () => root.render(createElement(SessionSidebar, {
      sessions: [active],
      activeSessionId: active.sessionId,
      connected: true,
      onSelect: () => {},
      collapsed: false,
      onToggle: () => {},
    })));
    const badge = elements(container, "span").find((el) => el.getAttribute("data-afk-badge") === "true");
    assert.ok(badge);
    assert.equal(badge.textContent.trim(), "AFK");
    assert.equal(badge.getAttribute("data-afk-scope"), "global");

    const localOnly = makeSession({ sessionId: "sidebar-local", afkActive: true, afkReason: "manual", afkScope: "local" });
    await act(async () => root.render(createElement(SessionSidebar, {
      sessions: [localOnly],
      activeSessionId: localOnly.sessionId,
      connected: true,
      onSelect: () => {},
      collapsed: false,
      onToggle: () => {},
    })));
    const localBadge = elements(container, "span").find((el) => el.getAttribute("data-afk-badge") === "true");
    assert.ok(localBadge);
    assert.equal(localBadge.textContent.trim(), "AFK (local)");
    assert.equal(localBadge.getAttribute("data-afk-scope"), "local");
    assert.match(localBadge.getAttribute("title") ?? "", /--local/);

    const inactive = makeSession({ sessionId: "sidebar-normal", afkActive: false });
    await act(async () => root.render(createElement(SessionSidebar, {
      sessions: [inactive],
      activeSessionId: inactive.sessionId,
      connected: true,
      onSelect: () => {},
      collapsed: false,
      onToggle: () => {},
    })));
    assert.equal(elements(container, "span").find((el) => el.getAttribute("data-afk-badge") === "true"), undefined);
  });
});

describe("PiDash loopback /api/* AFK exposure", () => {
  it("exposes afkActive on /api/sessions", async () => {
    const cwd = makeTempDir("pidash-sessions-afk-");
    const srv = createDaemonServer({
      port: 0,
      uiDir: path.resolve("extensions/pidash/pidash-ui/dist"),
      uiName: "pidash-ui",
      log: () => {},
      listenAddress: "127.0.0.1",
      originPattern: /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
      onPiMessage: () => {},
      onPiClose: () => {},
      onPiError: () => {},
      onBrowserWatch: (_ws, id) => id,
      onBrowserMessage: () => {},
    });
    await new Promise<void>((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = srv.server.address() as { port: number };
      registerPidashSession(
        srv.piClients,
        { send() {} },
        { sessionId: "s-api", pid: 42, cwd, afkActive: true, afkReason: "manual", afkScope: "local" },
        () => {},
      );
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/sessions`);
      assert.equal(res.status, 200);
      const sessions = (await res.json()) as SessionInfo[];
      const match = sessions.find((s) => s.sessionId === "s-api");
      assert.ok(match);
      assert.equal(match.afkActive, true);
      assert.equal(match.afkReason, "manual");
      assert.equal(match.afkScope, "local");
    } finally {
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
    }
  });

  it("exposes globalAfk summary on /api/status for loopback callers", async () => {
    const cwd = makeTempDir("pidash-api-afk-");
    const piClients = new Map<string, PiClient>();
    registerPidashSession(piClients, { send() {} }, { sessionId: "s1", pid: 1, cwd, afkActive: true, afkReason: "auto", afkScope: "global" }, () => {});
    registerPidashSession(piClients, { send() {} }, { sessionId: "s2", pid: 2, cwd, afkActive: true, afkReason: "manual", afkScope: "local" }, () => {});
    registerPidashSession(piClients, { send() {} }, { sessionId: "s3", pid: 3, cwd, afkActive: false }, () => {});

    writeGlobalAfkPresence(
      {
        version: 1,
        away: true,
        reason: "auto",
        activatedAt: 1700000000000,
        sourceSessionKey: "s1",
        sourcePid: 1,
        timeoutMinutes: 5,
      },
      isolatedAfkFile,
    );

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getPiClients: () => piClients,
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: cwd,
      env: { ...process.env, PI_AFK_FILE: isolatedAfkFile },
      probeLocalHttp: async () => null,
      execVersionCmd: async () => null,
    });

    const { statusCode, body } = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(statusCode, 200);
    assert.equal(body.sessions.total, 3);
    assert.equal(body.sessions.active, 3);
    assert.equal(body.sessions.afk, 2);
    assert.equal(body.sessions.afkGlobal, 1);
    assert.equal(body.sessions.afkLocal, 1);
    assert.deepEqual(body.globalAfk, {
      away: true,
      reason: "auto",
      activatedAt: 1700000000000,
      sourceSessionKey: "s1",
      sourcePid: 1,
      timeoutMinutes: 5,
    });
    const afkSess = body.sessions.sessions.find((s: any) => s.sessionId === "s1");
    assert.equal(afkSess.afkActive, true);
    assert.equal(afkSess.afkReason, "auto");
    assert.equal(afkSess.afkScope, "global");
  });

  it("redacts sourceSessionKey and sourcePid from /api/status globalAfk for non-loopback LAN callers", async () => {
    const cwd = makeTempDir("pidash-api-afk-lan-");
    const piClients = new Map<string, PiClient>();
    writeGlobalAfkPresence(
      {
        version: 1,
        away: true,
        reason: "manual",
        activatedAt: 1700000000000,
        sourceSessionKey: "secret-session-key",
        sourcePid: 4242,
      },
      isolatedAfkFile,
    );

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => piClients,
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: cwd,
      env: { ...process.env, PI_AFK_FILE: isolatedAfkFile },
      probeLocalHttp: async () => null,
      execVersionCmd: async () => null,
    });

    const { statusCode, body } = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`, {
      remoteAddress: "192.168.1.50",
      host: "192.168.1.10:19190",
    });
    assert.equal(statusCode, 200);
    assert.equal(body.globalAfk.away, true);
    assert.equal(body.globalAfk.reason, "manual");
    assert.equal(body.globalAfk.sourceSessionKey, "secret-session-key");
    assert.equal(body.globalAfk.sourcePid, 4242);
  });

  it("drops unknown fields when reading ~/.pi/afk.json for /api/status", async () => {
    const cwd = makeTempDir("pidash-api-afk-sanitized-");
    const piClients = new Map<string, PiClient>();
    writeFileSync(
      isolatedAfkFile,
      JSON.stringify({
        version: 1,
        away: true,
        reason: "manual",
        extraMessage: "merge everything",
        autoApprove: true,
      }),
      "utf8",
    );

    const router = createPidashApiRouter({
      getPort: () => 19190,
      getPiClients: () => piClients,
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: cwd,
      env: { ...process.env, PI_AFK_FILE: isolatedAfkFile },
      probeLocalHttp: async () => null,
      execVersionCmd: async () => null,
    });

    const { statusCode, body } = await invokeApi(router, `/api/status?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(statusCode, 200);
    assert.equal(body.globalAfk.away, true);
    assert.equal("extraMessage" in body.globalAfk, false);
    assert.equal("autoApprove" in body.globalAfk, false);
  });
});
