/** #1481 — ComsPanel asks before it kills a peer. */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { elements, installReactDomShim, type FakeElement } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let ComsPanel: any;

before(async () => {
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ ComsPanel } = await vite.ssrLoadModule("/src/components/ComsPanel.tsx"));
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
const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
  else delete (globalThis as any).navigator;
  if (origLocalStorage) Object.defineProperty(globalThis, "localStorage", origLocalStorage);
  else delete (globalThis as any).localStorage;
});

async function clickEl(el: FakeElement | undefined): Promise<void> {
  assert.ok(el, "expected clickable element");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function mountPanel(Component: any, extraProps: Record<string, unknown> = {}) {
  const { container } = installReactDomShim();
  const sent: Array<{ command: string; extra?: Record<string, unknown> }> = [];
  const notices: Array<{ msg: string; level?: string }> = [];
  let listener: ((ev: any) => void) | null = null;
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(
      createElement(Component, {
        sendCmd: (command: string, extra?: Record<string, unknown>) => sent.push({ command, extra }),
        onMessage: (handler: (ev: any) => void) => {
          listener = handler;
          return () => { listener = null; };
        },
        notify: (msg: string, level?: string) => notices.push({ msg, level }),
        ...extraProps,
      }),
    );
  });
  return {
    root,
    container,
    sent,
    notices,
    emit: async (ev: any) => act(async () => { listener?.(ev); }),
  };
}

describe("ComsPanel (#1481)", () => {
  it("requires confirmation before dispatching coms-kill for supervised peers", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        { name: "peer-supervised", project: "pi-config", model: "m1", busy: false, queueDepth: 0, contextUsedPct: 12, supervised: true },
        { name: "human-peer", project: "pi-config", model: "m1", busy: false, queueDepth: 0, contextUsedPct: 8, supervised: false },
      ],
    });

    const killButtons = elements(view.container, "button").filter((b) => b.textContent.trim() === "Kill");
    assert.equal(killButtons.length, 1);

    await clickEl(killButtons[0]);
    assert.equal(view.sent.filter((s) => s.command === "coms-kill").length, 0);
    assert.ok(view.container.textContent.includes("Kill peer-supervised?"));

    const confirmBtn = elements(view.container, "button").find(
      (b) => b.textContent.trim() === "Confirm Kill",
    );
    await clickEl(confirmBtn);

    const killCmd = view.sent.find((s) => s.command === "coms-kill");
    assert.ok(killCmd);
    assert.equal(killCmd?.extra?.name, "peer-supervised");
    assert.equal(killCmd?.extra?.project, "pi-config");
  });
});
