/** #1448 — number hotkeys answer only the prompt the user means. */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import {
  shouldPausePromptHotkeys,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import type { ChatMessage } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let MessageList: any;
let MessageItem: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ MessageList, MessageItem } = await vite.ssrLoadModule("/src/components/MessageList.tsx"));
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

describe("AskPromptCard 1-9 hotkeys and multi-line custom answer (#1448)", () => {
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
});
