/** #2357 — state grouping, overview answers, and the header of the open session. */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { partitionSidebarSessions } from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { groupSidebarByState } from "../../../extensions/pidash/pidash-ui/src/lib/session-state.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let Overview: any;
let MessageList: any;
const mounted: Root[] = [];

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({ root: path.resolve("extensions/pidash/pidash-ui"), server: { middlewareMode: true, hmr: false }, appType: "custom" });
  ({ Overview } = await vite.ssrLoadModule("/src/components/Overview.tsx"));
  ({ MessageList } = await vite.ssrLoadModule("/src/components/MessageList.tsx"));
});
after(() => vite.close());
const originalFetch = globalThis.fetch;
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  globalThis.fetch = originalFetch;
});

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, { configurable: true, get: () => pidashInternals[key], set: (value) => { pidashInternals[key] = value; } });
}

function session(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId, pid: 1, cwd: `/home/dev/${sessionId}`, branch: "main", model: "Gemini 4 Neon", name: sessionId,
    startedAt: new Date(0).toISOString(), lastActivity: 1, active: true, activity: "idle", ...overrides,
  };
}
const byState = (sessions: SessionInfo[], pinned: string[] = []) =>
  groupSidebarByState(partitionSidebarSessions(sessions, { pinnedIds: new Set(pinned), archivedIds: new Set() }));

async function render(component: any, props: object) {
  const { container } = installReactDomShim();
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => root.render(createElement(component, props)));
  return container;
}

describe("Overview (#2357)", () => {
  it("asks for the open questions and sends an answer to the session that asked", async () => {
    globalThis.fetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as any;
    const sent: any[] = [];
    const answers: string[][] = [];
    let receive: (ev: any) => void = () => {};
    const sessions = [session("one", { activity: "waiting_for_input" }), session("two", { activity: "working" })];
    const container = await render(Overview, {
      byState: byState(sessions), activeCwd: null, statsRevision: "", connected: true, hasSession: true, hotkeysPaused: false,
      onOpen: () => {}, onAnswer: (...args: string[]) => answers.push(args), send: (m: any) => sent.push(m),
      onMessage: (handler: any) => { receive = handler; return () => {}; },
    });
    assert.deepEqual(sent, [{ type: "pending-prompts", sessionId: "one" }]);
    assert.match(container.textContent, /1 session needs you/);

    await act(async () => receive({ type: "pending-prompts", sessionId: "one", requests: [{ type: "extension_ui_request", id: "q1", method: "select", title: "Which?", options: ["A", "B"] }] }));
    const option = elements(container, "button").find((b) => b.textContent.trim() === "2B");
    assert.ok(option, "expected the second option");
    await act(async () => option.dispatchEvent(new Event("click", { bubbles: true })));
    assert.deepEqual(answers, [["one", "q1", "B"]]);

    await act(async () => receive({ type: "pending-prompts", sessionId: "one", requests: null }));
    assert.match(container.textContent, /could not be loaded/);
  });
});

describe("chat text (#2357)", () => {
  it("shows web links, and code and links inside bold text, but no other link target", async () => {
    const container = await render(MessageList, { messages: [{
      id: "a1", role: "assistant", text: "See [#1](https://example.com/1). **Press `+` or [help](https://example.com/h)** [no](javascript:alert)",
    }] });
    assert.deepEqual(elements(container, "a").map((a) => [a.textContent, a.getAttribute("href")]), [["#1", "https://example.com/1"], ["help", "https://example.com/h"]]);
    assert.ok(elements(container, "strong").some((b) => b.textContent === "Press + or help"));
    assert.ok(elements(container, "code").some((c) => c.textContent === "+"));
    assert.ok(container.textContent!.includes("[no](javascript:alert)"));
  });
});
