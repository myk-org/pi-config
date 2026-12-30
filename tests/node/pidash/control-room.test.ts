/** #2357 — state grouping, overview answers, and the header of the open session. */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { flattenSidebarSessions, partitionSidebarSessions } from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { groupSidebarByState } from "../../../extensions/pidash/pidash-ui/src/lib/session-state.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let Overview: any;
let SessionHeader: any;
let HubStatus: any;
let MessageList: any;
const mounted: Root[] = [];

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({ root: path.resolve("extensions/pidash/pidash-ui"), server: { middlewareMode: true, hmr: false }, appType: "custom" });
  ({ Overview } = await vite.ssrLoadModule("/src/components/Overview.tsx"));
  ({ HubStatus } = await vite.ssrLoadModule("/src/components/HubStatus.tsx"));
  ({ SessionHeader } = await vite.ssrLoadModule("/src/components/SessionHeader.tsx"));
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

describe("sidebar groups by state (#2357)", () => {
  it("puts each session with its peers and subagents where the most urgent of them belongs", () => {
    const sessions = [
      session("quiet"),
      session("gone", { active: false, activity: "working" }),
      session("busy", { activity: "working" }),
      session("parent"),
      session("peer", { supervisedPeer: true, parentSessionId: "parent", cwd: "/home/dev/parent/.worktrees/x", activity: "waiting_for_input" }),
      session("helper", { subagentChild: true, parentSessionId: "parent" }),
      session("lost-peer", { supervisedPeer: true, runningAsyncAgents: 1 }),
      session("kept", { activity: "waiting_for_input" }),
    ];
    const parts = byState(sessions, ["kept"]);
    assert.deepEqual(parts.groups.map((g) => [g.name, g.nodes.map((n) => n.session.sessionId)]), [
      ["Needs you", ["parent"]],
      ["Working", ["busy", "lost-peer"]],
      ["Idle", ["quiet", "gone"]],
    ]);
    const order = flattenSidebarSessions(parts).map((s) => s.sessionId);
    assert.deepEqual(order, ["kept", "parent", "helper", "peer", "busy", "lost-peer", "quiet", "gone"]);
  });

  it("leaves out empty groups", () => {
    assert.deepEqual(byState([session("a")]).groups.map((g) => g.name), ["Idle"]);
  });
});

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

  it("lists and counts subagents, and does not answer for them", async () => {
    globalThis.fetch = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as any;
    const sent: any[] = [];
    const sub = (id: string, parentSessionId: string, extra = {}) => session(id, { subagentChild: true, subagentAgent: id, parentSessionId, ...extra });
    const sessions = [session("parent"), sub("asking", "parent", { activity: "waiting_for_input" }), sub("orphan", "gone", { activity: "working" })];
    const container = await render(Overview, {
      byState: byState(sessions), activeCwd: null, statsRevision: "", connected: true, hasSession: true, hotkeysPaused: false,
      onOpen: () => {}, onAnswer: () => {}, send: (m: any) => sent.push(m), onMessage: () => () => {},
    });
    assert.match(container.textContent, /1 session needs you/);
    assert.match(container.textContent, /Peers and subagents of these sessions.*asking/);
    assert.match(container.textContent, /orphan/);
    assert.deepEqual(sent, []);
  });
});

describe("Overview link to PiDiff (#2370)", () => {
  const link = async (pidiff: object) => {
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ pidiff }) })) as any;
    const container = await render(Overview, {
      byState: byState([session("one")]), activeCwd: null, statsRevision: "", connected: true, hasSession: true, hotkeysPaused: false,
      onOpen: () => {}, onAnswer: () => {}, send: () => {}, onMessage: () => () => {},
    });
    return elements(container, "a").find((a) => a.textContent.trim() === "PiDiff");
  };

  it("opens the list of sessions, and is gone while PiDiff is off", async () => {
    assert.match((await link({ running: true, port: 19290, bind: "0.0.0.0" }))?.getAttribute("href") ?? "", /:19290\/\?view=sessions$/);
    assert.equal(await link({ running: false, port: null }), undefined);
  });
});

describe("HubStatus card (#2357)", () => {
  it("is collapsed until its header is clicked", async () => {
    const service = { hub: "running", pidash: "running", pidiff: "stopped", statuspage: "running" };
    globalThis.fetch = (async () => ({ ok: true, json: async () => ({ piWs: { running: true, port: 19192, bind: "192.0.2.10" }, service }) })) as any;
    const container = await render(HubStatus, { connected: true, card: true });
    assert.match(container.textContent, /pi-ws-server.*running/);
    assert.doesNotMatch(container.textContent, /192\.0\.2\.10/);

    await act(async () => elements(container, "button")[0].dispatchEvent(new Event("click", { bubbles: true })));
    assert.match(container.textContent, /bind: 192\.0\.2\.10/);
    assert.match(container.textContent, /hub running · PiDash running · PiDiff stopped · Status Page running/);
  });
});

describe("SessionHeader (#2357)", () => {
  const props = {
    tokens: null, send: () => {}, onMessage: () => () => {}, activePanel: "tasks", onCompact: () => {},
    searchQuery: "", onSearchQuery: () => {}, searchType: "all", onSearchType: () => {}, searchTypes: [],
  };
  const labels = (c: any) => elements(c, "button").map((b) => b.textContent.trim()).filter(Boolean);

  it("opens and closes every panel, and compacts", async () => {
    const opened: Array<string | null> = [];
    let compacted = 0;
    const container = await render(SessionHeader, { ...props, session: session("s"), onPanelChange: (t: string | null) => opened.push(t), onCompact: () => { compacted += 1; } });
    assert.deepEqual(labels(container), ["Chat", "Tasks", "Worktrees", "Coms", "Memory", "MCP", "Q&A", "Usage", "Settings"]);
    for (const b of elements(container, "button")) await act(async () => b.dispatchEvent(new Event("click", { bubbles: true })));
    assert.deepEqual(opened, [null, null, "worktrees", "coms", "memory", "mcp", "qa", "usage", "settings"]);
    assert.equal(compacted, 1);
  });

  it("has no controls for a read-only subagent", async () => {
    const container = await render(SessionHeader, { ...props, session: session("s", { subagentChild: true }), onPanelChange: () => {} });
    assert.deepEqual(elements(container, "button").map((b) => b.getAttribute("title")), ["Search messages"]);
  });
});

describe("chat steps (#2357)", () => {
  it("shows the last steps of a long turn, all of them after a click, and every match while searching", async () => {
    const messages = [
      { id: "u", role: "user", text: "go" },
      ...Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, role: "thinking", text: `step-${i}` })),
      { id: "a", role: "assistant", text: "done" },
    ];
    const container = await render(MessageList, { messages });
    assert.equal(container.textContent.includes("step-2"), false);
    assert.equal(container.textContent.includes("step-3"), true);
    const more = elements(container, "button").find((b) => b.textContent.includes("Show 3 earlier steps"));
    await act(async () => more!.dispatchEvent(new Event("click", { bubbles: true })));
    assert.equal(container.textContent.includes("step-0"), true);

    const found = await render(MessageList, { messages, searchQuery: "step" });
    assert.equal(found.textContent.includes("step-0"), true);
  });
});

describe("prompt rail (#2357)", () => {
  it("lists the prompts with the start of the answer, and jumps to the one that was clicked", async () => {
    const container = await render(MessageList, { messages: [
      { id: "u1", role: "user", text: "First question\nwith details" },
      { id: "t1", role: "thinking", text: "hm" },
      { id: "a1", role: "assistant", text: "First answer" },
      { id: "a2", role: "assistant", text: "More" },
      { id: "u2", role: "user", text: "Second question" },
    ] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); }); // the chat is shown after its replay
    const rail = elements(container, "nav").find((el) => el.getAttribute("data-testid") === "prompt-rail")!;
    const ticks = elements(rail, "button");
    assert.deepEqual(ticks.map((b) => b.getAttribute("aria-label")), ["Jump to prompt: First question", "Jump to prompt: Second question"]);

    (ticks[0] as any).closest = () => rail;
    await act(async () => ticks[0].dispatchEvent(new Event("focusin", { bubbles: true })));
    assert.match(rail.textContent!, /First question.*First answer$/);

    // The DOM shim has no selectors: hand the chat its prompt rows.
    const rows = elements(container, "div").filter((el) => el.getAttribute("data-prompt-id"));
    const jumped: string[] = [];
    for (const row of rows as any[]) {
      row.dataset = { promptId: row.getAttribute("data-prompt-id") };
      row.scrollIntoView = () => jumped.push(row.dataset.promptId);
    }
    for (const el of elements(container, "div") as any[]) el.querySelectorAll = () => rows;
    await act(async () => ticks[1].dispatchEvent(new Event("click", { bubbles: true })));
    assert.ok(jumped.length > 0 && jumped.every((id) => id === "u2"), jumped.join());

    // The place is held while rows get their real height, but not against the next jump.
    await act(async () => ticks[0].dispatchEvent(new Event("click", { bubbles: true })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    jumped.length = 0;
    await act(async () => ticks[1].dispatchEvent(new Event("click", { bubbles: true })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    assert.ok(jumped.length > 3 && jumped.every((id) => id === "u2"), jumped.join());

    // Nor against the user, who scrolls right after it.
    await act(async () => rows[0].dispatchEvent(new Event("wheel", { bubbles: true })));
    jumped.length = 0;
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
    assert.deepEqual(jumped, []);
  });

  it("is not there for a single prompt", async () => {
    const container = await render(MessageList, { messages: [{ id: "u1", role: "user", text: "Only one" }] });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1600)); });
    assert.equal(elements(container, "nav").length, 0);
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

  it("shows a table with its cells, and leaves bars that are no table as text", async () => {
    const container = await render(MessageList, { messages: [{
      id: "a1", role: "assistant", text: "| Group | When |\n|---|:--|\n| **Idle** | `a|b` or c\\|d |\n| | last |\n\n| not a table |",
    }] });
    assert.equal(elements(container, "table").length, 1);
    assert.deepEqual(elements(container, "th").map((c) => c.textContent), ["Group", "When"]);
    assert.deepEqual(elements(container, "td").map((c) => c.textContent), ["Idle", "a|b or c|d", "", "last"]);
    assert.ok(elements(container, "pre").some((p) => p.textContent === "| not a table |"));
  });
});
