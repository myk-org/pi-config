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

const require = createRequire(import.meta.url);
const { JSDOM } = require("jsdom") as {
  JSDOM: new (html: string, opts?: { url?: string }) => {
    window: Window & {
      HTMLFormElement: unknown;
      KeyboardEvent: typeof KeyboardEvent;
      close: () => void;
    };
  };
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

describe("Podman sandbox labels in App (#1542)", () => {
  it("formats Podman worktree tab label with peer name before branch", async () => {
    const { formatWorktreeLabel } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    assert.equal(
      formatWorktreeLabel({
        branch: "feat/issue-1542",
        sandbox: "podman",
        peerName: "peer-1542",
        containerName: "pi-peer-proj-1542-deadbeef",
      }),
      "peer-1542 · feat/issue-1542",
    );
  });

  it("replaces generic workspace repo label with peer name for Podman sandboxes", async () => {
    const { formatSessionRepoLabel } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    assert.equal(
      formatSessionRepoLabel({
        repo: "workspace",
        sandbox: "podman",
        peerName: "peer-1542",
        containerName: "pi-peer-proj-1542-deadbeef",
      }),
      "peer-1542",
    );
  });

  it("renders Podman header badge with whale icon", async () => {
    const prevStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (k: string) =>
        k === "pidiff-session"
          ? JSON.stringify({
              sessionId: "7:/sb/workspace",
              cwd: "/sb/workspace",
              branch: "feat/issue-1542",
              repo: "pi-config",
              sandbox: "podman",
              containerName: "pi-peer-proj-1542-deadbeef",
              peerName: "peer-1542",
              worktrees: [
                {
                  path: "/sb/workspace",
                  branch: "feat/issue-1542",
                  head: "abc",
                  isMain: true,
                  sandbox: "podman",
                  containerName: "pi-peer-proj-1542-deadbeef",
                  peerName: "peer-1542",
                },
                { path: "/repo/main", branch: "main", head: "def", isMain: false },
              ],
            })
          : null,
      setItem() {},
      removeItem() {},
    } as unknown as Storage;
    try {
      const { App } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
      const html = renderToString(createElement(App));
      assert.match(html, /data-pidiff-sandbox="podman"/);
      assert.match(html, /data-pidiff-sandbox-tab="podman"/);
      assert.match(html, /🐳/);
      assert.match(html, /peer-1542/);
      assert.doesNotMatch(html, /\(root\)/);
    } finally {
      globalThis.localStorage = prevStorage;
    }
  });

  it("preserves contentUnavailable metadata in prepareDiffFiles", async () => {
    const { prepareDiffFiles } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const prepared = prepareDiffFiles([
      {
        name: "huge.bin",
        oldContents: "",
        newContents: "",
        status: "modified",
        area: "unstaged",
        contentUnavailable: true,
        unavailableReason: "oversized",
      },
    ]);
    assert.equal(prepared.length, 1);
    assert.equal(prepared[0].contentUnavailable, true);
    assert.equal(prepared[0].unavailableReason, "oversized");
  });

  it("renders pending comments inside the unavailable-file preview card", async () => {
    const { UnavailableFileCard } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(UnavailableFileCard, {
        file: { path: "huge.bin", area: "unstaged", unavailableReason: "oversized" },
        comments: [
          {
            globalIndex: 0,
            comment: { file: "huge.bin", line: 12, side: "new", body: "Please check binary size" },
          },
        ],
        editingCommentIndex: null,
        editingCommentDraft: "",
        onEditComment: () => {},
        onChangeEditingDraft: () => {},
        onSaveEditedComment: () => {},
        onCancelEditComment: () => {},
        onDeleteComment: () => {},
        onResolveComment: () => {},
        onReplyComment: () => {},
      }),
    );
    assert.match(html, /data-pidiff-unavailable="oversized"/);
    assert.match(html, /file exceeds 10 MiB limit/);
    assert.match(html, /Please check binary size/);
  });

  it("renders inline edit form inside the unavailable-file card when editingCommentIndex matches", async () => {
    const { UnavailableFileCard } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
    const html = renderToString(
      createElement(UnavailableFileCard, {
        file: { path: "huge.bin", area: "unstaged", unavailableReason: "oversized" },
        comments: [
          {
            globalIndex: 0,
            comment: { file: "huge.bin", line: 12, side: "new", body: "Editable unavailable comment" },
          },
        ],
        editingCommentIndex: 0,
        editingCommentDraft: "Editable unavailable comment",
        onEditComment: () => {},
        onChangeEditingDraft: () => {},
        onSaveEditedComment: () => {},
        onCancelEditComment: () => {},
        onDeleteComment: () => {},
        onResolveComment: () => {},
        onReplyComment: () => {},
      }),
    );
    assert.match(html, /data-pidiff-unavailable-edit-form="true"/);
    assert.match(html, /Editable unavailable comment/);
    assert.match(html, /Save/);
  });

  it("saves the draft on Cmd+Enter inside UnavailableFileCard", async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.window = dom.window as unknown as Window & typeof globalThis;
    globalThis.document = dom.window.document;

    const saved: Array<{ index: number; body: string }> = [];
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      const { UnavailableFileCard } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
      await act(async () => {
        root.render(
          createElement(UnavailableFileCard, {
            file: { path: "huge.bin", area: "unstaged", unavailableReason: "oversized" },
            comments: [{ globalIndex: 0, comment: { file: "huge.bin", line: 1, side: "new", body: "old" } }],
            editingCommentIndex: 0,
            editingCommentDraft: "edited via shortcut",
            onEditComment: () => {},
            onChangeEditingDraft: () => {},
            onSaveEditedComment: (index, body) => { saved.push({ index, body }); },
            onCancelEditComment: () => {},
            onDeleteComment: () => {},
            onResolveComment: () => {},
            onReplyComment: () => {},
          }),
        );
      });
      const textarea = container.querySelector("textarea");
      assert.ok(textarea, "expected edit textarea");
      await act(async () => {
        textarea.focus();
        textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true }));
      });
      assert.deepEqual(saved, [{ index: 0, body: "edited via shortcut" }]);
    } finally {
      await act(async () => { root.unmount(); });
      dom.window.close();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      if (prevActEnv === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      else (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  it("cancels inline editing on Escape inside UnavailableFileCard", async () => {
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost/" });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.window = dom.window as unknown as Window & typeof globalThis;
    globalThis.document = dom.window.document;

    let cancelled = 0;
    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      const { UnavailableFileCard } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
      await act(async () => {
        root.render(
          createElement(UnavailableFileCard, {
            file: { path: "huge.bin", area: "unstaged", unavailableReason: "oversized" },
            comments: [{ globalIndex: 0, comment: { file: "huge.bin", line: 1, side: "new", body: "old" } }],
            editingCommentIndex: 0,
            editingCommentDraft: "draft",
            onEditComment: () => {},
            onChangeEditingDraft: () => {},
            onSaveEditedComment: () => {},
            onCancelEditComment: () => { cancelled += 1; },
            onDeleteComment: () => {},
            onResolveComment: () => {},
            onReplyComment: () => {},
          }),
        );
      });
      const textarea = container.querySelector("textarea");
      assert.ok(textarea, "expected edit textarea");
      await act(async () => {
        textarea.focus();
        textarea.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      assert.equal(cancelled, 1);
    } finally {
      await act(async () => { root.unmount(); });
      dom.window.close();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      if (prevActEnv === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      else (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });

  it("wires UnavailableFileCard inside App when diff_update marks a commented file unavailable", async () => {
    const prevStorage = globalThis.localStorage;
    const prevWs = globalThis.WebSocket;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevHtmlFormElement = (globalThis as Record<string, unknown>).HTMLFormElement;
    const prevActEnv = (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
      url: "http://localhost/",
    });
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as Record<string, unknown>).HTMLFormElement = dom.window.HTMLFormElement;
    globalThis.window = dom.window as unknown as Window & typeof globalThis;
    globalThis.document = dom.window.document;

    let lastSocket: { onmessage?: (e: { data: string }) => void; onopen?: () => void } | null = null;
    globalThis.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      onmessage?: (e: { data: string }) => void;
      onopen?: () => void;
      constructor() {
        lastSocket = this;
      }
      send() {}
      close() {}
    } as unknown as typeof WebSocket;
    globalThis.localStorage = {
      getItem: (k: string) => {
        if (k === "pidiff-session") {
          return JSON.stringify({ sessionId: "s1", cwd: "/tmp/proj", branch: "main", repo: "proj", worktrees: [] });
        }
        if (k === "pidiff-comments") {
          return JSON.stringify([{ file: "huge.bin", line: 3, side: "new", body: "Pending on unavailable file" }]);
        }
        return null;
      },
      setItem() {},
      removeItem() {},
    } as unknown as Storage;

    const container = dom.window.document.getElementById("root")!;
    const root = createRoot(container);
    try {
      const { App } = await import("../../../extensions/pidiff/pidiff-ui/src/App.tsx");
      await act(async () => {
        root.render(createElement(App));
      });
      await act(async () => {
        lastSocket?.onopen?.();
        lastSocket?.onmessage?.({
          data: JSON.stringify({
            type: "sessions-list",
            sessions: [{ sessionId: "s1", cwd: "/tmp/proj", branch: "main", repo: "proj", worktrees: [] }],
          }),
        });
        lastSocket?.onmessage?.({
          data: JSON.stringify({
            type: "diff_update",
            mode: "branch",
            branch: "main",
            cwd: "/tmp/proj",
            committed: [],
            staged: [],
            unstaged: [
              {
                name: "huge.bin",
                oldContents: "",
                newContents: "",
                status: "modified",
                contentUnavailable: true,
                unavailableReason: "oversized",
              },
            ],
          }),
        });
      });
      const rendered = container.innerHTML;
      assert.match(rendered, /data-pidiff-unavailable="oversized"/);
      assert.match(rendered, /Pending on unavailable file/);
    } finally {
      await act(async () => { root.unmount(); });
      dom.window.close();
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      if (prevHtmlFormElement === undefined) delete (globalThis as Record<string, unknown>).HTMLFormElement;
      else (globalThis as Record<string, unknown>).HTMLFormElement = prevHtmlFormElement;
      if (prevActEnv === undefined) delete (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT;
      else (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      globalThis.WebSocket = prevWs;
      globalThis.localStorage = prevStorage;
    }
  });
});
