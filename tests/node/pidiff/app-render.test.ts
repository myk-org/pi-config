/**
 * Render App and RefreshButton to verify presentation over DiffSessionController.
 * Run with: npx tsx --test tests/node/pidiff/app-render.test.ts
 */
import { createRequire, register } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import React, { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { createLogger } from "../../../extensions/pidiff/pidiff-ui/src/lib/create-logger.ts";

interface JsdomInstance {
  window: Window & typeof globalThis & { close: () => void };
}
const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new (html: string) => JsdomInstance;
};

(globalThis as { __PIDIFF_DEBUG?: boolean }).__PIDIFF_DEBUG = true;

const log = createLogger("pidiff-ui");
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../..");
register(pathToFileURL(join(here, "pierre-mock-loader.mjs")).href);

(globalThis as { React?: typeof React }).React = React;
const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: { hardwareConcurrency: 2 } as Navigator,
});
after(() => {
  delete (globalThis as { __pidiffTestStale?: boolean }).__pidiffTestStale;
  if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  else delete (globalThis as { navigator?: Navigator }).navigator;
});
globalThis.window = { location: { protocol: "http:", host: "localhost" } } as Window & typeof globalThis;
globalThis.Worker = class { constructor() {} } as unknown as typeof Worker;
globalThis.WebSocket = class {
  static OPEN = 1;
  readyState = 0;
  send() {}
  close() {}
} as unknown as typeof WebSocket;
globalThis.localStorage = {
  getItem: (k: string) => {
    log.debug("localStorage getItem", k);
    return k === "pidiff-session"
      ? JSON.stringify({ sessionId: "s1", cwd: "/tmp/proj", branch: "main", repo: "proj", worktrees: [] })
      : null;
  },
  setItem() {},
  removeItem() {},
} as unknown as Storage;

beforeEach(() => {
  delete (globalThis as { __pidiffTestStale?: boolean }).__pidiffTestStale;
});

describe("App presentation over DiffSessionController", () => {
  it("mounts a header Refresh control when a session is active", async () => {
    const { App } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(createElement(App));
    assert.match(html, /data-pidiff-refresh="true"/);
    assert.match(html, /data-pidiff-refresh-slot="header"/);
  });

  it("renders header Refresh disabled while disconnected", async () => {
    const { App } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(createElement(App));
    assert.match(html, /data-pidiff-refresh-slot="header"/);
    assert.match(html, /disabled/);
    assert.doesNotMatch(html, /data-spinning="true"/);
  });

  it("mounts a banner Refresh control when stale", async () => {
    (globalThis as { __pidiffTestStale?: boolean }).__pidiffTestStale = true;
    const { App } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(createElement(App));
    assert.match(html, /data-pidiff-refresh-slot="banner"/);
  });

  it("contains no inline request-diffs bypasses in App.tsx", () => {
    const appSrc = readFileSync(join(repoRoot, "extensions/pidiff/pidiff-ui/src/App.tsx"), "utf8");
    assert.doesNotMatch(appSrc, /request-diffs/);
    assert.doesNotMatch(appSrc, /useWebSocket/);
  });
});

describe("RefreshButton", () => {
  it("renders an enabled control when idle", async () => {
    const { RefreshButton } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(RefreshButton, {
        button: { disabled: false, spinning: false, unmountBody: false },
        onRefresh: () => {},
        slot: "header",
      }),
    );
    assert.match(html, /Refresh/);
    assert.match(html, /data-pidiff-refresh="true"/);
    assert.doesNotMatch(html, /disabled/);
  });

  it("renders a disabled spinning control while refreshing", async () => {
    const { RefreshButton } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(RefreshButton, {
        button: { disabled: true, spinning: true, unmountBody: false },
        onRefresh: () => {},
        slot: "banner",
      }),
    );
    assert.match(html, /disabled/);
    assert.match(html, /data-spinning="true"/);
  });

  it("invokes onRefresh when clicked", async () => {
    const { RefreshButton } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    let clicks = 0;
    const vnode = RefreshButton({
      button: { disabled: false, spinning: false, unmountBody: false },
      onRefresh: () => { clicks += 1; },
      slot: "header",
    }) as { type: string; props: { onClick: () => void } };
    assert.equal(vnode.type, "button");
    vnode.props.onClick();
    assert.equal(clicks, 1);
  });
});

describe("CommitsBar (#1544)", () => {
  const LONG_COMMITS = [
    {
      hash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      short: "aaaa111",
      subject: "feat(pidiff): very long commit subject line designed to exceed standard viewport widths when rendered twice",
      date: "2026-11-28",
    },
    {
      hash: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
      short: "bbbb222",
      subject: "fix(pidiff): another very long commit subject line that must truncate cleanly inside flex-1 min-w-0",
      date: "2026-11-27",
    },
  ];

  it("constrains CommitSelect wrappers with flex-1 min-w-0", async () => {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(CommitsBar, {
        commits: LONG_COMMITS,
        commitFrom: LONG_COMMITS[1].hash,
        commitTo: LONG_COMMITS[0].hash,
        onChangeFrom: () => {},
        onChangeTo: () => {},
        onSwap: () => {},
        onCompare: () => {},
      }),
    );
    const wrappers = html.match(/class="flex-1 min-w-0"/g) ?? [];
    assert.equal(wrappers.length, 2);
  });

  it("truncates CommitSelect elements with w-full min-w-0 truncate", async () => {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(CommitsBar, {
        commits: LONG_COMMITS,
        commitFrom: LONG_COMMITS[1].hash,
        commitTo: LONG_COMMITS[0].hash,
        onChangeFrom: () => {},
        onChangeTo: () => {},
        onSwap: () => {},
        onCompare: () => {},
      }),
    );
    const selects = html.match(/<select[^>]*class="[^"]*w-full min-w-0[^"]*truncate[^"]*"/g) ?? [];
    assert.equal(selects.length, 2);
  });

  it("marks the Compare button shrink-0", async () => {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(CommitsBar, {
        commits: LONG_COMMITS,
        commitFrom: LONG_COMMITS[1].hash,
        commitTo: LONG_COMMITS[0].hash,
        onChangeFrom: () => {},
        onChangeTo: () => {},
        onSwap: () => {},
        onCompare: () => {},
      }),
    );
    assert.match(html, /data-pidiff-compare-commits="true"[^>]*class="[^"]*shrink-0[^"]*"/);
  });

  it("marks the Swap button shrink-0 with descriptive title", async () => {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(CommitsBar, {
        commits: LONG_COMMITS,
        commitFrom: LONG_COMMITS[1].hash,
        commitTo: LONG_COMMITS[0].hash,
        onChangeFrom: () => {},
        onChangeTo: () => {},
        onSwap: () => {},
        onCompare: () => {},
      }),
    );
    assert.match(html, /data-pidiff-swap-commits="true"[^>]*class="[^"]*shrink-0[^"]*"[^>]*title="Swap base and head commits"/);
  });

  it("disables Swap when commitFrom is empty", async () => {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(CommitsBar, {
        commits: [LONG_COMMITS[0]],
        commitFrom: "",
        commitTo: LONG_COMMITS[0].hash,
        onChangeFrom: () => {},
        onChangeTo: () => {},
        onSwap: () => {},
        onCompare: () => {},
      }),
    );
    assert.match(html, /data-pidiff-swap-commits="true"[^>]*disabled/);
  });

  async function withRenderedCommitsBar(
    handlers: { onSwap?: () => void; onCompare?: () => void },
    fn: (container: HTMLElement) => void,
  ): Promise<void> {
    const { CommitsBar } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          createElement(CommitsBar, {
            commits: LONG_COMMITS,
            commitFrom: LONG_COMMITS[1].hash,
            commitTo: LONG_COMMITS[0].hash,
            onChangeFrom: () => {},
            onChangeTo: () => {},
            onSwap: handlers.onSwap ?? (() => {}),
            onCompare: handlers.onCompare ?? (() => {}),
          }),
        );
      });
      fn(container);
    } finally {
      act(() => { root.unmount(); });
      dom.window.close();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  }

  it("invokes onSwap when Swap button is clicked", async () => {
    let swaps = 0;
    await withRenderedCommitsBar({ onSwap: () => { swaps += 1; } }, (container) => {
      const swapBtn = container.querySelector<HTMLButtonElement>('[data-pidiff-swap-commits="true"]');
      assert.ok(swapBtn);
      act(() => { swapBtn.click(); });
      assert.equal(swaps, 1);
    });
  });

  it("invokes onCompare when Compare button is clicked", async () => {
    let compares = 0;
    await withRenderedCommitsBar({ onCompare: () => { compares += 1; } }, (container) => {
      const compareBtn = container.querySelector<HTMLButtonElement>('[data-pidiff-compare-commits="true"]');
      assert.ok(compareBtn);
      act(() => { compareBtn.click(); });
      assert.equal(compares, 1);
    });
  });
});
