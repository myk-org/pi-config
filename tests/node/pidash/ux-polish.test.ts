/**
 * #1448 — Unit and component tests for PiDash UX polish:
 * 1. Browser tab title formatting (`document.title`)
 * 2. Sidebar Pin, Archived, auto-unarchive, cross-tab sync, 200-ID cap
 * 3. Keyboard-first `1`–`9` prompt option selection and multi-line custom answer `<textarea>`
 * 4. One-click Copy output button on tool cards
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { StrictMode, act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import {
  ARCHIVED_SESSIONS_STORAGE_KEY,
  PINNED_SESSIONS_STORAGE_KEY,
  flattenSidebarSessions,
  formatDocumentTitle,
  partitionSidebarSessions,
  shouldPausePromptHotkeys,
  stripToolResultPrefix,
  toggleArchivedSession,
  togglePinnedSession,
  unarchiveSessionId,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { useSidebarSessionFlags } from "../../../extensions/pidash/pidash-ui/src/hooks/useSidebarSessionFlags.ts";
import type { ChatMessage, SessionInfo } from "../../../extensions/shared/types.ts";
import { promptMessage } from "../../../extensions/shared/pidash-transcript-reducer.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let SessionSidebar: any;
let MessageList: any;
let MessageItem: any;
let ToolGroup: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
  ({ MessageList, MessageItem, ToolGroup } = await vite.ssrLoadModule("/src/components/MessageList.tsx"));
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
const originalLocalStorage = globalThis.localStorage;
const originalClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, "clipboard");

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
  if (globalThis.navigator) {
    if (originalClipboard) Object.defineProperty(globalThis.navigator, "clipboard", originalClipboard);
    else delete (globalThis.navigator as any).clipboard;
  }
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

function makeSession(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    pid: 1,
    cwd: `/work/${sessionId}`,
    branch: "main",
    model: "claude-sonnet",
    startedAt: "2026-01-01T00:00:00Z",
    lastActivity: 0,
    active: true,
    activity: "idle",
    ...overrides,
  };
}

describe("formatDocumentTitle (#1448)", () => {
  it("formats selected, unnamed, waiting/prompt [!] active, and offline session titles", () => {
    assert.equal(formatDocumentTitle(null), "PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "Auth Refactor", activity: "idle" })), "Auth Refactor — PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "", cwd: "/home/dev/pi-config/" })), "pi-config — PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "", cwd: "/home/dev/peer/workspace", supervisedPeer: true, comsName: "docs-peer" })), "docs-peer — PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "Deploy", activity: "waiting_for_input", active: true })), "[!] Deploy — PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "Review", activity: "idle", active: true }), true), "[!] Review — PiDash");
    assert.equal(formatDocumentTitle(makeSession("s1", { name: "Old", activity: "waiting_for_input", active: false }), true), "Old — PiDash");
  });
});

describe("sidebar state helpers (#1448)", () => {
  it("keeps pin and archive mutually exclusive, handles unarchive, and partitions/flattens buckets", () => {
    const pinned = togglePinnedSession(new Set(), new Set(["s1"]), "s1");
    assert.equal(pinned.pinned.has("s1"), true);
    assert.equal(pinned.archived.has("s1"), false);
    assert.equal(togglePinnedSession(pinned.pinned, new Set(), "s1").isPinned, false);

    const archived = toggleArchivedSession(new Set(["s1"]), new Set(), "s1");
    assert.equal(archived.archived.has("s1"), true);
    assert.equal(archived.pinned.has("s1"), false);
    assert.equal(unarchiveSessionId(archived.archived, "s1").changed, true);
    assert.equal(unarchiveSessionId(archived.archived, "s2").changed, false);

    const sPinned = makeSession("s-pin", { cwd: "/work/z", activity: "waiting_for_input" });
    const sWait = makeSession("s-attn", { cwd: "/work/app", activity: "waiting_for_input" });
    const sReg = makeSession("s-reg", { cwd: "/work/app" });
    const sArch = makeSession("s-arch", { activity: "waiting_for_input" });
    const parts = partitionSidebarSessions([sReg, sArch, sPinned, sWait], {
      pinnedIds: new Set(["s-pin"]),
      archivedIds: new Set(["s-arch"]),
    });
    assert.equal("needsAttention" in parts, false);
    assert.deepEqual(flattenSidebarSessions(parts).map((s) => s.sessionId), ["s-pin", "s-reg", "s-attn", "s-arch"]);
  });
});

describe("useSidebarSessionFlags hook (#1448)", () => {
  async function mountFlagsHook(strict = false) {
    const { container } = installReactDomShim();
    let api!: ReturnType<typeof useSidebarSessionFlags>;
    function Probe() {
      api = useSidebarSessionFlags();
      return null;
    }
    const root = createRoot(container);
    mounted.push(root);
    const el = strict ? createElement(StrictMode, null, createElement(Probe)) : createElement(Probe);
    await act(async () => root.render(el));
    return { getApi: () => api };
  }

  it("persists pin/archive/unarchive under StrictMode and syncs across tabs", async () => {
    const { map } = installMockStorage();
    const tabA = await mountFlagsHook(true);
    const tabB = await mountFlagsHook();

    await act(async () => tabA.getApi().togglePin("s-1"));
    await act(async () => tabB.getApi().togglePin("s-2"));
    const saved = (key: string) => JSON.parse(map.get(key) ?? "[]");
    assert.deepEqual(saved(PINNED_SESSIONS_STORAGE_KEY), ["s-1", "s-2"]);

    await act(async () => tabA.getApi().toggleArchive("s-3"));
    assert.deepEqual(saved(ARCHIVED_SESSIONS_STORAGE_KEY), ["s-3"]);
    await act(async () => tabA.getApi().unarchive("s-3"));
    assert.deepEqual(saved(ARCHIVED_SESSIONS_STORAGE_KEY), []);
    map.set(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify(["s-remote"]));

    await act(async () => { window.dispatchEvent(new StorageEvent("storage", { key: PINNED_SESSIONS_STORAGE_KEY })); });
    assert.equal(tabB.getApi().pinned.has("s-remote"), true);
  });

  it("rolls back partial storage failure atomically while preserving in-memory flags", async () => {
    const map = new Map<string, string>([
      [PINNED_SESSIONS_STORAGE_KEY, JSON.stringify([])],
      [ARCHIVED_SESSIONS_STORAGE_KEY, JSON.stringify(["s-arch-1"])],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (k === ARCHIVED_SESSIONS_STORAGE_KEY) throw new Error("QuotaExceededError");
          map.set(k, v);
        },
        removeItem: (k: string) => map.delete(k),
        clear: () => map.clear(),
        key: () => null,
        get length() { return map.size; },
      },
      configurable: true,
      writable: true,
    });
    const { getApi } = await mountFlagsHook();
    await act(async () => getApi().togglePin("s-arch-1"));
    assert.equal(getApi().pinned.has("s-arch-1"), true);
    assert.equal(getApi().archived.has("s-arch-1"), false);
    assert.deepEqual(JSON.parse(map.get(PINNED_SESSIONS_STORAGE_KEY) ?? "[]"), []);
    assert.deepEqual(JSON.parse(map.get(ARCHIVED_SESSIONS_STORAGE_KEY) ?? "[]"), ["s-arch-1"]);
  });
});

describe("SessionSidebar UI sections (#1448, #1499)", () => {
  const baseSidebarProps = {
    connected: true,
    onSelect: () => {},
    collapsed: false,
    onToggle: () => {},
    pinnedSessionIds: new Set<string>(),
    archivedSessionIds: new Set<string>(),
    onTogglePin: () => {},
    onToggleArchive: () => {},
  };

  it("renders inline waiting indicators without Needs attention section, and shows collapsed count badges", async () => {
    installMockStorage();
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);

    const sessions = [
      makeSession("s-wait", { name: "Waiting Chat", cwd: "/work/alpha", activity: "waiting_for_input" }),
      makeSession("s-bridged", { name: "Bridged", cwd: "/work/alpha", activity: "idle" }),
      makeSession("s-arch-wait", { name: "Hidden Waiting", activity: "waiting_for_input" }),
      makeSession("s-arch-coms", { name: "Archived Peer", comsProject: "team-proj", comsName: "peer-arch" }),
    ];

    await act(async () => root.render(createElement(SessionSidebar, {
      ...baseSidebarProps,
      sessions,
      activeSessionId: "s-bridged",
      archivedSessionIds: new Set(["s-arch-wait", "s-arch-coms"]),
      extraAttentionIds: new Set(["s-bridged"]),
    })));

    assert.equal((container.textContent ?? "").includes("Needs attention"), false);
    assert.equal((container.textContent ?? "").includes("Archived Peer"), false);
    assert.equal(elements(container, "div").filter((el) => el.getAttribute("data-session-id") === "s-wait").length, 1);
    assert.equal(elements(container, "div").find((el) => el.getAttribute("data-session-id") === "s-bridged")?.getAttribute("data-waiting"), "true");

    const alphaHeader = elements(container, "div").find((el) => el.getAttribute("role") === "button" && (el.textContent ?? "").includes("alpha"))!;
    await act(async () => alphaHeader.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(elements(alphaHeader, "span").find((el) => el.getAttribute("data-attention-badge") === "true")?.textContent?.trim(), "2");

    const archHeader = elements(container, "div").find((el) => el.getAttribute("role") === "button" && (el.textContent ?? "").includes("Archived"))!;
    assert.equal(archHeader.getAttribute("aria-expanded"), "false");
    assert.equal(elements(archHeader, "span").find((el) => el.getAttribute("data-attention-badge") === "true")?.textContent?.trim(), "1");
    await act(async () => archHeader.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.match(container.textContent ?? "", /Hidden Waiting/);
  });

  it("auto-expands collapsed group or Archived on selection without fighting manual collapse", async () => {
    installMockStorage();
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);

    const sessions = [
      makeSession("s-dir", { name: "In Folder", cwd: "/work/alpha", activity: "waiting_for_input" }),
      makeSession("s-arch", { name: "In Archive", cwd: "/work/beta", activity: "waiting_for_input" }),
      makeSession("s-other", { name: "Other", cwd: "/work/gamma" }),
    ];
    const props = { ...baseSidebarProps, sessions, archivedSessionIds: new Set(["s-arch"]) };

    await act(async () => root.render(createElement(SessionSidebar, { ...props, activeSessionId: "s-other" })));
    const alphaHeader = elements(container, "div").find((el) => el.getAttribute("role") === "button" && (el.textContent ?? "").includes("alpha"))!;
    await act(async () => alphaHeader.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(alphaHeader.getAttribute("aria-expanded"), "false");

    await act(async () => root.render(createElement(SessionSidebar, { ...props, activeSessionId: "s-dir" })));
    assert.equal(alphaHeader.getAttribute("aria-expanded"), "true");

    // Manual collapse stays closed when activeSessionId doesn't change
    await act(async () => alphaHeader.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => root.render(createElement(SessionSidebar, { ...props, activeSessionId: "s-dir", sessions: [...sessions] })));
    assert.equal(alphaHeader.getAttribute("aria-expanded"), "false");

    await act(async () => root.render(createElement(SessionSidebar, { ...props, activeSessionId: "s-arch" })));
    const archHeader = elements(container, "div").find((el) => el.getAttribute("role") === "button" && (el.textContent ?? "").includes("Archived"))!;
    assert.equal(archHeader.getAttribute("aria-expanded"), "true");
  });

  it("invokes pin and archive actions without selecting the row", async () => {
    installMockStorage();
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const selected: string[] = [];
    const pinned: string[] = [];
    const archived: string[] = [];

    await act(async () => root.render(createElement(SessionSidebar, {
      ...baseSidebarProps,
      sessions: [makeSession("s-1", { name: "Alpha" })],
      activeSessionId: null,
      onSelect: (s: SessionInfo) => selected.push(s.sessionId),
      onTogglePin: (id: string) => pinned.push(id),
      onToggleArchive: (id: string) => archived.push(id),
    })));

    await act(async () => elements(container, "button").find((b) => b.getAttribute("aria-label") === "Pin session")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    await act(async () => elements(container, "button").find((b) => b.getAttribute("aria-label") === "Archive session")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.deepEqual(pinned, ["s-1"]);
    assert.deepEqual(archived, ["s-1"]);
    assert.deepEqual(selected, []);
  });
});

describe("AskPromptCard 1-9 hotkeys and multi-line custom answer (#1448)", () => {
  it("renders keycaps, selects on unmodified digit, and ignores repeat/modifiers/inputs/out-of-range", async () => {
    const { container, document } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let chosen: [string, string] | null = null;
    const msg: ChatMessage = { id: "m-ask", role: "ask_user" as any, text: "Pick", className: "ask|ask-1|select|Dev|||Staging|||Prod" };

    await act(async () => root.render(createElement(MessageItem, { msg, onAskResponse: (id: string, value: string) => { chosen = [id, value]; } })));
    assert.deepEqual(elements(container, "kbd").map((k) => k.textContent), ["1", "2", "3"]);

    const input = document.createElement("input");
    input.focus();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.focus();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
    document.body.focus();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", repeat: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "9", bubbles: true }));
    });
    assert.equal(chosen, null);

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true })); });
    assert.deepEqual(chosen, ["ask-1", "Staging"]);
  });

  it("requires focus inside confirm cards for number hotkeys", async () => {
    const { container, document } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let chosen: [string, string] | null = null;
    const msg: ChatMessage = { id: "m-cfm", role: "ask_user" as any, text: "Proceed?", className: "ask|ask-c|confirm|Yes|||No" };

    await act(async () => root.render(createElement(MessageItem, { msg, onAskResponse: (id: string, value: string) => { chosen = [id, value]; } })));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
    assert.equal(chosen, null);

    const yesBtn = elements(container, "button").find((b) => b.textContent?.includes("Yes"))!;
    yesBtn.focus();
    await act(async () => { yesBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true })); });
    assert.deepEqual(chosen, ["ask-c", "__denied__"]);
  });

  it("routes MessageList number keys to latest unanswered prompt, restores after local answer, respects search/confirm/pause", async () => {
    const { container, document } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);

    assert.equal(shouldPausePromptHotkeys({ showSwitcher: false, showSettings: false, showNewSession: false, hasActivePanel: true, sidebarOpen: false, isMobileViewport: true }), true);
    assert.equal(shouldPausePromptHotkeys({ showSwitcher: false, showSettings: false, showNewSession: false, hasActivePanel: true, sidebarOpen: false, isMobileViewport: false }), false);

    // Paused or newer unanswered confirm or search-filtered newer prompt blocks answering older select
    for (const props of [
      { messages: [{ id: "m1", role: "ask_user" as any, text: "A", className: "ask|a1|select|X|||Y" }], promptHotkeysPaused: true },
      { messages: [{ id: "m1", role: "ask_user" as any, text: "Old", className: "ask|a1|select|X|||Y" }, { id: "m2", role: "ask_user" as any, text: "Cfm", className: "ask|a2|confirm|Yes|||No" }] },
      { messages: [{ id: "m1", role: "ask_user" as any, text: "Alpha", className: "ask|a1|select|X|||Y" }, { id: "m2", role: "ask_user" as any, text: "Beta", className: "ask|a2|select|Z|||W" }], searchQuery: "Alpha" },
    ]) {
      const calls: Array<[string, string]> = [];
      await act(async () => root.render(createElement(MessageList, { ...props, onAskResponse: (id: string, v: string) => calls.push([id, v]) })));
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
      assert.deepEqual(calls, []);
    }

    const calls: Array<[string, string]> = [];
    await act(async () => root.render(createElement(MessageList, {
      messages: [
        { id: "m-old", role: "ask_user" as any, text: "First", className: "ask|ask-old|select|A1|||A2" },
        { id: "m-new", role: "ask_user" as any, text: "Second", className: "ask|ask-new|select|B1|||B2" },
      ],
      onAskResponse: (id: string, value: string) => calls.push([id, value]),
    })));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true })); });
    assert.deepEqual(calls, [["ask-new", "B1"], ["ask-old", "A2"]]);
  });

  it("handles multi-line custom answer Enter submit, Shift+Enter newline, whitespace ignore, and IME guards", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let submitted: [string, string] | null = null;
    const msg: ChatMessage = { id: "m-in", role: "ask_user" as any, text: "Input", className: "ask|ask-in|input|" };

    await act(async () => root.render(createElement(MessageItem, { msg, onAskResponse: (id: string, value: string) => { submitted = [id, value]; } })));
    const textarea = elements(container, "textarea")[0] as HTMLTextAreaElement;

    textarea.value = "   \n\t ";
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    textarea.value = "  const x = 1;\n  return x;\n";
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true } as any));
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true } as any));
    });
    assert.equal(submitted, null);

    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    assert.deepEqual(submitted, ["ask-in", "  const x = 1;\n  return x;\n"]);
  });

  it("takes a typed answer next to the options, only when the question allows it", async () => {
    const { container, document } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const answers: string[][] = [];
    const show = (req: object) => act(async () => root.render(createElement(MessageItem, {
      key: (req as any).id,
      msg: { id: "m", role: "ask_user" as any, ...promptMessage({ type: "extension_ui_request", method: "select", title: "Pick", options: ["Dev", "Prod"], ...req } as any) },
      onAskResponse: (...args: string[]) => { answers.push(args); },
    })));

    await show({ id: "approval" });
    assert.equal(elements(container, "textarea").length, 0);

    await show({ id: "ask", freeText: true });
    const textarea = elements(container, "textarea")[0] as HTMLTextAreaElement;
    assert.ok(elements(container, "button").some((b) => b.textContent.includes("Prod")));
    textarea.focus();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true })); });
    assert.deepEqual(answers, [], "a digit typed into the answer picks no option");

    textarea.value = "Staging first";
    await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    assert.deepEqual(answers, [["ask", "Staging first"]]);
  });
});

describe("tool card Copy output button (#1448)", () => {
  it("strips status prefixes, copies raw bash output from collapsed ToolGroup, and renders Copy on non-bash cards", async () => {
    assert.equal(stripToolResultPrefix("✓ hello\nworld"), "hello\nworld");
    assert.equal(stripToolResultPrefix("✗ exit 1"), "exit 1");

    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const copiedTexts: string[] = [];
    Object.defineProperty(globalThis.navigator, "clipboard", {
      value: { writeText: async (txt: string) => { copiedTexts.push(txt); } },
      configurable: true,
    });

    await act(async () => root.render(createElement(ToolGroup, {
      call: { id: "c1", role: "bash" as any, text: "echo hi", className: "tool-call", meta: { callId: "k1" } },
      result: { id: "r1", role: "bash" as any, text: "✓ hi\nthere", className: "tool-result", meta: { callId: "k1" } },
    })));
    const copyBtn = elements(container, "button").find((b) => b.getAttribute("aria-label") === "Copy output")!;
    await act(async () => { copyBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
    assert.deepEqual(copiedTexts, ["hi\nthere"]);
    assert.match(copyBtn.textContent ?? "", /Copied/);

    await act(async () => root.render(createElement(ToolGroup, {
      call: { id: "c2", role: "read" as any, text: "README.md", className: "tool-call", meta: { callId: "k2" } },
      result: { id: "r2", role: "read" as any, text: "✓ contents", className: "tool-result", meta: { callId: "k2" } },
    })));
    assert.ok(elements(container, "button").find((b) => b.getAttribute("aria-label") === "Copy output"));
  });
});
