/**
 * #1710 — Focused single-behavior unit tests for PiDash SkillsPanel
 * (collapsible by default, untruncated expanded trigger lists, visible Copy
 * buttons, and SidePanel tab wiring).
 */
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
let SkillsPanel: any;
let SidePanel: any;

before(async () => {
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  ({ SkillsPanel } = await vite.ssrLoadModule("/src/components/SkillsPanel.tsx"));
  ({ SidePanel } = await vite.ssrLoadModule("/src/components/SidePanel.tsx"));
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
const origFetch = globalThis.fetch;
const origNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  globalThis.fetch = origFetch;
  if (origNavigator) Object.defineProperty(globalThis, "navigator", origNavigator);
  else delete (globalThis as any).navigator;
});

function installClipboardSpy(): string[] {
  const copied: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    },
  });
  return copied;
}

async function clickEl(el: FakeElement | undefined): Promise<void> {
  assert.ok(el, "expected clickable element");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

const LONG_BASH_TRIGGER = "git worktree add --track -b feat/very-long-branch-name origin/main";

function mockSkillsFetch(loaded: any[] = []) {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      cwd: "/tmp/demo",
      total: loaded.length,
      adoptedCount: loaded.filter((s) => s.adopted).length,
      unmarkedAdoptableCount: loaded.filter((s) => s.adoptable && !s.adopted).length,
      triggeredCount: loaded.filter(
        (s) =>
          !s.disableModelInvocation &&
          (s.triggers.keywords.length + s.triggers.tools.length + s.triggers.bash.length > 0),
      ).length,
      adopted: loaded.filter((s) => s.adopted).map((s) => s.name),
      unmarkedAdoptable: loaded.filter((s) => s.adoptable && !s.adopted).map((s) => s.name),
      loaded,
    }),
  })) as any;
}

const SAMPLE_SKILL = {
  name: "pr-workflow",
  scope: "project",
  origin: "top-level",
  adoptable: true,
  adopted: true,
  disableModelInvocation: false,
  triggers: {
    keywords: ["start work on"],
    tools: ["coms_peer_spawn", "TaskBulkCreate"],
    bash: [LONG_BASH_TRIGGER],
  },
};

async function mountSkillsPanel() {
  const { container } = installReactDomShim();
  const root = createRoot(container);
  mounted.push(root);
  await act(async () => {
    root.render(createElement(SkillsPanel, { cwd: "/tmp/demo" }));
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

describe("SkillsPanel (#1710)", () => {
  it("renders skill trigger details collapsed by default", async () => {
    mockSkillsFetch([SAMPLE_SKILL]);
    const container = await mountSkillsPanel();

    assert.ok(container.textContent.includes("pr-workflow"));
    assert.ok(container.textContent.includes("4 triggers"));
    assert.equal(container.textContent.includes(LONG_BASH_TRIGGER), false);
  });

  it("reveals full untruncated trigger lists when a skill card is expanded", async () => {
    mockSkillsFetch([SAMPLE_SKILL]);
    const container = await mountSkillsPanel();

    const toggleBtn = elements(container, "button").find((b) => b.textContent.includes("pr-workflow"));
    await clickEl(toggleBtn);

    assert.ok(container.textContent.includes("start work on"));
    assert.ok(container.textContent.includes("coms_peer_spawn"));
    assert.ok(container.textContent.includes("TaskBulkCreate"));
    assert.ok(container.textContent.includes(LONG_BASH_TRIGGER));
  });

  it("copies skill trigger metadata when clicking the visible Copy button", async () => {
    const copied = installClipboardSpy();
    mockSkillsFetch([SAMPLE_SKILL]);
    const container = await mountSkillsPanel();

    const copyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy pr-workflow metadata");
    await clickEl(copyBtn);

    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes("trigger-tools:"));
    assert.ok(copied[0].includes(LONG_BASH_TRIGGER));
  });

  it("clears previous workspace skills immediately when cwd changes and surfaces fetch errors", async () => {
    mockSkillsFetch([SAMPLE_SKILL]);
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(createElement(SkillsPanel, { cwd: "/tmp/workspace-a" }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.ok(container.textContent.includes("pr-workflow"));

    // Switching to workspace-b with a failing request must not keep workspace-a's skills visible
    globalThis.fetch = (async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
    })) as any;

    await act(async () => {
      root.render(createElement(SkillsPanel, { cwd: "/tmp/workspace-b" }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(container.textContent.includes("pr-workflow"), false);
    assert.ok(container.textContent.includes("Failed to load skills"));
    assert.ok(container.textContent.includes("HTTP 500"));
  });

  it("wires the Skills tab into SidePanel", async () => {
    mockSkillsFetch([]);
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SidePanel, {
          session: {
            sessionId: "s-1",
            name: "demo",
            cwd: "/tmp/demo",
            active: true,
            model: "m",
            streaming: false,
          },
          activeTab: "skills",
          onTabChange: () => {},
          onClose: () => {},
          send: () => {},
          onMessage: () => () => {},
        }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const skillsTab = elements(container, "button").find((b) => b.textContent.trim() === "Skills");
    assert.ok(skillsTab, "expected Skills tab in SidePanel");
    assert.ok(container.textContent.includes("No skills discovered for this workspace."));
  });
});
