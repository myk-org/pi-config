/**
 * #1481 — Unit tests for PiDash TUI parity across TasksPanel, McpPanel, MemoryPanel,
 * ComsPanel, and SessionSidebar.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { sessionRowDisplayLabel } from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { elements, installReactDomShim, type FakeElement } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let TasksPanel: any;
let McpPanel: any;
let MemoryPanel: any;
let ComsPanel: any;
let QaPanel: any;
let SidePanel: any;
let InfoBar: any;
let SessionSidebar: any;
let DiscordStatusSection: any;
let formatDiscordStatusCopyText: any;
let DecisionModelSection: any;
let formatDecisionModelCopyText: any;
let SkillsSection: any;
let formatSkillsCopyText: any;

before(async () => {
  vite = await createServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true },
    appType: "custom",
  });
  ({ TasksPanel } = await vite.ssrLoadModule("/src/components/TasksPanel.tsx"));
  ({ McpPanel } = await vite.ssrLoadModule("/src/components/McpPanel.tsx"));
  ({ MemoryPanel } = await vite.ssrLoadModule("/src/components/MemoryPanel.tsx"));
  ({ ComsPanel } = await vite.ssrLoadModule("/src/components/ComsPanel.tsx"));
  ({ QaPanel } = await vite.ssrLoadModule("/src/components/QaPanel.tsx"));
  ({ SidePanel } = await vite.ssrLoadModule("/src/components/SidePanel.tsx"));
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
  ({ DiscordStatusSection, formatDiscordStatusCopyText } = await vite.ssrLoadModule("/src/components/DiscordStatusSection.tsx"));
  ({ DecisionModelSection, formatDecisionModelCopyText } = await vite.ssrLoadModule("/src/components/DecisionModelSection.tsx"));
  ({ SkillsSection, formatSkillsCopyText } = await vite.ssrLoadModule("/src/components/SkillsSection.tsx"));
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

function installLocalStorageStub(): void {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
    },
  });
}

async function clickEl(el: FakeElement | undefined): Promise<void> {
  assert.ok(el, "expected clickable element");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function setInputValue(el: FakeElement | undefined, value: string): Promise<void> {
  assert.ok(el, "expected input element");
  await act(async () => {
    (el as any).value = value;
    const reactPropsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    if (reactPropsKey && typeof (el as any)[reactPropsKey]?.onChange === "function") {
      (el as any)[reactPropsKey].onChange({ target: el, currentTarget: el });
    } else {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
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

function sampleTasks() {
  return [
    {
      id: "1",
      subject: "Approve production deploy",
      description: "Verify staging smoke checklist before sign-off",
      status: "pending",
      assignee: "user",
      blockedBy: ["2"],
    },
    {
      id: "2",
      subject: "Run backend migration",
      description: "Apply schema v12 safely",
      status: "in_progress",
      assignee: "llm",
      activeForm: "Applying schema v12",
      blockedBy: [],
    },
    {
      id: "3",
      subject: "Rotate staging token",
      description: "Updated secret in vault",
      status: "completed",
      assignee: "user",
      completedBy: "user",
      completionNote: "Rotated in vault with 30d TTL",
      blockedBy: [],
    },
  ];
}

describe("TasksPanel (#1481)", () => {
  it("renders [you] vs [llm] badges on task cards", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    const text = view.container.textContent;
    assert.ok(text.includes("[you]"));
    assert.ok(text.includes("[llm]"));
    assert.ok(text.includes("Approve production deploy"));
    assert.ok(text.includes("Run backend migration"));
  });

  it("displays open user count badge on Mine [you] filter pill", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    const badge = elements(view.container, "span").find(
      (s) => s.getAttribute("data-testid") === "mine-open-count",
    );
    assert.equal(badge?.textContent.trim(), "1");
  });

  it("filters task list via Mine [you] pill", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    const mineBtn = elements(view.container, "button").find((b) => b.textContent.includes("Mine [you]"));
    await clickEl(mineBtn);
    assert.ok(view.container.textContent.includes("Approve production deploy"));
    assert.ok(view.container.textContent.includes("Rotate staging token"));
    assert.ok(!view.container.textContent.includes("Run backend migration"));
  });

  it("filters task list via Agent [llm] pill", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    const agentBtn = elements(view.container, "button").find((b) => b.textContent.includes("Agent [llm]"));
    await clickEl(agentBtn);
    assert.ok(view.container.textContent.includes("Run backend migration"));
    assert.ok(!view.container.textContent.includes("Approve production deploy"));
  });

  it("filters task list via Open pill", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    const openBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Open");
    await clickEl(openBtn);
    assert.ok(view.container.textContent.includes("Approve production deploy"));
    assert.ok(view.container.textContent.includes("Run backend migration"));
    assert.ok(!view.container.textContent.includes("Rotate staging token"));
  });

  it("expands collapsed task card to show full description, blockedBy, completedBy, completionNote", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });
    assert.ok(!view.container.textContent.includes("Verify staging smoke checklist before sign-off"));
    assert.ok(!view.container.textContent.includes("Rotated in vault with 30d TTL"));

    const toggle1 = elements(view.container, "button").find((b) =>
      b.textContent.includes("Approve production deploy"),
    );
    await clickEl(toggle1);
    assert.ok(view.container.textContent.includes("Verify staging smoke checklist before sign-off"));
    assert.ok(view.container.textContent.includes("#2"));

    const toggle3 = elements(view.container, "button").find((b) =>
      b.textContent.includes("Rotate staging token"),
    );
    await clickEl(toggle3);
    assert.ok(view.container.textContent.includes("Completed by: user"));
    assert.ok(view.container.textContent.includes("Rotated in vault with 30d TTL"));
  });

  it("omits Start button on user-assigned tasks", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: [sampleTasks()[0]] });
    const buttons = elements(view.container, "button").map((b) => b.textContent.trim());
    assert.ok(!buttons.includes("Start"));
    assert.ok(buttons.includes("Done"));
  });

  it("submits user task completion with optional completionNote", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: [sampleTasks()[0]] });
    const doneBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Done");
    await clickEl(doneBtn);

    const noteInput = elements(view.container, "input").find((i) =>
      (i.getAttribute("placeholder") || "").includes("completion note"),
    );
    await setInputValue(noteInput, "Signed off after green smoke run");

    const confirmBtn = elements(view.container, "button").find(
      (b) => b.textContent.trim() === "Confirm Done",
    );
    await clickEl(confirmBtn);

    const last = view.sent.at(-1);
    assert.equal(last?.command, "task-op");
    assert.equal(last?.extra?.op, "complete");
    assert.equal(last?.extra?.taskId, "1");
    assert.equal(last?.extra?.completionNote, "Signed off after green smoke run");
    assert.equal(typeof last?.extra?.requestId, "string");
    // No premature success toast before backend confirms
    assert.equal(view.notices.some((n) => n.msg === "Task completed"), false);

    await view.emit({
      type: "task-op-result",
      op: "complete",
      taskId: "1",
      requestId: last?.extra?.requestId,
      ok: true,
    });
    assert.equal(view.notices.some((n) => n.msg === "Task completed"), true);
  });

  it("reports error toast when user task completion is rejected by backend", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: [sampleTasks()[0]] });
    const doneBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Done");
    await clickEl(doneBtn);

    const confirmBtn = elements(view.container, "button").find(
      (b) => b.textContent.trim() === "Confirm Done",
    );
    await clickEl(confirmBtn);
    const reqId = view.sent.at(-1)?.extra?.requestId;

    await view.emit({
      type: "task-op-result",
      op: "complete",
      taskId: "1",
      requestId: reqId,
      ok: false,
      error: "Task already completed",
    });

    assert.equal(view.notices.some((n) => n.msg === "Task completed"), false);
    assert.equal(view.notices.some((n) => n.level === "error" && n.msg.includes("Task already completed")), true);
  });

  it("tracks concurrent user task completions independently without overwriting the first pending requestId", async () => {
    const view = await mountPanel(TasksPanel);
    const task1 = sampleTasks()[0];
    const task4 = {
      id: "4",
      subject: "Sign off release changelog",
      description: "Verify release notes",
      status: "pending",
      assignee: "user",
      blockedBy: [],
    };
    await view.emit({ type: "tasks-list", tasks: [task1, task4] });

    const cardFor = (id: string) =>
      elements(view.container, "div").find((d) => d.getAttribute("data-task-id") === id);

    // Submit Task #1
    const done1 = elements(cardFor("1")!, "button").find((b) => b.textContent.trim() === "Done");
    await clickEl(done1);
    const confirm1 = elements(cardFor("1")!, "button").find((b) => b.textContent.trim() === "Confirm Done");
    await clickEl(confirm1);
    const req1 = view.sent.at(-1)?.extra?.requestId;
    assert.equal(view.sent.at(-1)?.extra?.taskId, "1");
    assert.equal(typeof req1, "string");

    // Submit Task #4 while Task #1 is still pending
    const done4 = elements(cardFor("4")!, "button").find((b) => b.textContent.trim() === "Done");
    await clickEl(done4);
    const confirm4 = elements(cardFor("4")!, "button").find((b) => b.textContent.trim() === "Confirm Done");
    await clickEl(confirm4);
    const req4 = view.sent.at(-1)?.extra?.requestId;
    assert.equal(view.sent.at(-1)?.extra?.taskId, "4");
    assert.equal(typeof req4, "string");
    assert.notEqual(req4, req1);

    // Task #1 fails — error toast fires for Task #1 and Task #4 stays submitting
    await view.emit({
      type: "task-op-result",
      op: "complete",
      taskId: "1",
      requestId: req1,
      ok: false,
      error: "Task #1 rejected",
    });
    assert.equal(view.notices.some((n) => n.level === "error" && n.msg.includes("Task #1 rejected")), true);
    assert.equal(view.notices.some((n) => n.msg === "Task completed"), false);
    const stillSubmitting4 = elements(cardFor("4")!, "button").find((b) => b.textContent.trim() === "Completing…");
    assert.ok(stillSubmitting4, "Task #4 remains in submitting state");

    // Task #4 succeeds — Task #4's completion form closes and notifies success
    await view.emit({
      type: "task-op-result",
      op: "complete",
      taskId: "4",
      requestId: req4,
      ok: true,
    });
    assert.equal(
      elements(cardFor("4")!, "input").some((i) => (i.getAttribute("placeholder") || "").includes("completion note")),
      false,
      "Task #4 completion form closed",
    );
    assert.equal(view.notices.some((n) => n.msg === "Task completed"), true);
  });

  it("expands blocking task when blockedBy link button is clicked", async () => {
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: sampleTasks() });

    const toggle1 = elements(view.container, "button").find((b) =>
      b.textContent.includes("Approve production deploy"),
    );
    await clickEl(toggle1);
    assert.ok(!view.container.textContent.includes("Apply schema v12 safely"));

    const blockerBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "#2");
    await clickEl(blockerBtn);
    assert.ok(view.container.textContent.includes("Apply schema v12 safely"));
  });

  it("creates user-assigned task when Me [you] assignee is toggled in + New", async () => {
    const view = await mountPanel(TasksPanel);
    const newBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "+ New");
    await clickEl(newBtn);

    const subjectInput = elements(view.container, "input").find(
      (i) => i.getAttribute("placeholder") === "Task subject",
    );
    await setInputValue(subjectInput, "Merge release PR");

    const meBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Me [you]");
    await clickEl(meBtn);

    const createBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Create");
    await clickEl(createBtn);

    const last = view.sent.at(-1);
    assert.equal(last?.command, "task-op");
    assert.equal(last?.extra?.op, "create");
    assert.equal(last?.extra?.subject, "Merge release PR");
    assert.equal(last?.extra?.assignee, "user");
  });

  it("copies full task details via Copy button", async () => {
    const copied = installClipboardSpy();
    const view = await mountPanel(TasksPanel);
    await view.emit({ type: "tasks-list", tasks: [sampleTasks()[0]] });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy task #1",
    );
    await clickEl(copyBtn);
    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes("#1 [pending] [you] Approve production deploy"));
    assert.ok(copied[0].includes("Verify staging smoke checklist before sign-off"));
    assert.ok(copied[0].includes("Blocked by: #2"));
  });
});

describe("McpPanel (#1481)", () => {
  it("preserves full server error exceeding 200 characters without truncation", async () => {
    const longError = `MCP_ERR_${"x".repeat(320)}_TAIL_MARKER`;
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-list",
      servers: [{ name: "jira", status: "error", error: longError }],
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Error details"));
    await clickEl(toggle);
    assert.ok(view.container.textContent.includes(longError));
  });

  it("preserves full opResult output exceeding 1000 characters without truncation", async () => {
    const longOutput = `OAUTH_START_${"y".repeat(1350)}_OAUTH_END`;
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-op-result",
      op: "login",
      server: "jira",
      ok: true,
      output: longOutput,
    });
    assert.ok(view.container.textContent.includes(longOutput));
  });

  it("copies full untruncated server error via Copy button", async () => {
    const copied = installClipboardSpy();
    const longError = `ERR_${"e".repeat(260)}_END`;
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-list",
      servers: [{ name: "jira", status: "error", error: longError }],
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy error for jira",
    );
    await clickEl(copyBtn);
    assert.deepEqual(copied, [longError]);
  });

  it("copies full untruncated command output via Copy button", async () => {
    const copied = installClipboardSpy();
    const longOutput = `OUT_${"z".repeat(1200)}_END`;
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-op-result",
      op: "logout",
      server: "jira",
      ok: true,
      output: longOutput,
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy command output",
    );
    await clickEl(copyBtn);
    assert.deepEqual(copied, [longOutput]);
  });

  it("copies raw MCP output via Copy button", async () => {
    const copied = installClipboardSpy();
    const rawText = `RAW_${"r".repeat(250)}_END`;
    const view = await mountPanel(McpPanel);
    await view.emit({ type: "mcp-list", raw: rawText });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy raw MCP output",
    );
    await clickEl(copyBtn);
    assert.deepEqual(copied, [rawText]);
  });

  it("dispatches mcp-reconnect for a specific server when clicking Reconnect (#1843)", async () => {
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-list",
      servers: [{ name: "jira", status: "failed", error: "connection dropped" }],
    });
    const reconnectBtn = elements(view.container, "button").find(
      (b) => b.textContent.trim() === "Reconnect",
    );
    assert.ok(reconnectBtn, "expected per-server Reconnect button");
    await clickEl(reconnectBtn);
    assert.ok(
      view.sent.some((c: any) => c.command === "mcp-reconnect" && c.extra?.server === "jira"),
      "expected mcp-reconnect command for jira",
    );
  });

  it("dispatches mcp-reconnect for all servers when clicking Reconnect All (#1843)", async () => {
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-list",
      servers: [{ name: "jira", status: "connected" }, { name: "slack", status: "failed" }],
    });
    const reconnectAllBtn = elements(view.container, "button").find(
      (b) => b.textContent.trim() === "Reconnect All",
    );
    assert.ok(reconnectAllBtn, "expected Reconnect All button");
    await clickEl(reconnectAllBtn);
    assert.ok(
      view.sent.some((c: any) => c.command === "mcp-reconnect" && c.extra?.server === "all"),
      "expected mcp-reconnect command for all",
    );
  });

  it("preserves full untruncated reconnect output in McpPanel (#1843)", async () => {
    const longOutput = `RECONNECT_START_${"q".repeat(1200)}_RECONNECT_END`;
    const view = await mountPanel(McpPanel);
    await view.emit({
      type: "mcp-op-result",
      op: "reconnect",
      server: "jira",
      ok: true,
      output: longOutput,
    });
    assert.ok(view.container.textContent.includes(longOutput));
  });

  it("refreshes mcp-list after reconnect completes in McpPanel (#1843)", async () => {
    const view = await mountPanel(McpPanel);
    const listCountBefore = view.sent.filter((c: any) => c.command === "mcp-list").length;
    await view.emit({
      type: "mcp-op-result",
      op: "reconnect",
      server: "jira",
      ok: true,
      output: "Reconnected",
    });
    const listCountAfter = view.sent.filter((c: any) => c.command === "mcp-list").length;
    assert.equal(listCountAfter, listCountBefore + 1);
  });
});

describe("MemoryPanel (#1481)", () => {
  it("copies full Situation Report via Copy button", async () => {
    const copied = installClipboardSpy();
    const report = "# Project Memory\n- [lesson] Keep panels untruncated";
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 42,
      topics: [{ name: "pidash", entryCount: 4, hotness: 9, newestEntry: "2026-11-27" }],
      report,
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy situation report",
    );
    await clickEl(copyBtn);
    assert.deepEqual(copied, [report]);
  });

  it("copies topics list via Copy button", async () => {
    const copied = installClipboardSpy();
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 42,
      topics: [{ name: "pidash", entryCount: 4, hotness: 9, newestEntry: "2026-11-27" }],
      report: "Summary",
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy topics list",
    );
    await clickEl(copyBtn);
    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes("pidash — 4 entries (hotness 9)"));
  });

  it("dispatches memory-status when Refresh button is clicked", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({ type: "memory-status", usagePct: 10, topics: [], report: "ok" });
    const beforeCount = view.sent.filter((s) => s.command === "memory-status").length;
    const refreshBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Refresh");
    await clickEl(refreshBtn);
    const afterCount = view.sent.filter((s) => s.command === "memory-status").length;
    assert.equal(afterCount, beforeCount + 1);
  });

  it("dispatches memory-dream when Dream button is clicked", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({ type: "memory-status", usagePct: 10, topics: [], report: "ok" });
    const dreamBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dream");
    await clickEl(dreamBtn);
    const dreamCmd = view.sent.find((s) => s.command === "memory-dream");
    assert.ok(dreamCmd);

    await view.emit({
      type: "memory-dream-result",
      requestId: dreamCmd?.extra?.requestId,
      ok: true,
      message: "Started background memory consolidation (job d1).",
    });
    assert.ok(view.notices.some((n) => n.msg.includes("job d1")));
  });

  it("times out after 15s when no memory-dream-result arrives, re-enables Dream, and notifies error", async (t) => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({ type: "memory-status", usagePct: 10, topics: [], report: "ok" });

    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const dreamBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dream");
      await clickEl(dreamBtn);

      const dreamingBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dreaming…");
      assert.ok(dreamingBtn, "Dream button enters Dreaming… state");
      assert.equal(dreamingBtn.hasAttribute("disabled"), true);

      await act(async () => {
        t.mock.timers.tick(15_000);
      });

      const reEnabledBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dream");
      assert.ok(reEnabledBtn, "Dream button re-enabled after 15s timeout");
      assert.equal(reEnabledBtn.hasAttribute("disabled"), false);
      assert.ok(
        view.notices.some((n) => n.level === "error" && /timed out/i.test(n.msg)),
        "notifies error on dream timeout",
      );
    } finally {
      t.mock.timers.reset();
    }
  });

  it("resets Dream state on session switch and ignores stale memory-dream-result from previous session", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({ type: "memory-status", usagePct: 10, topics: [], report: "session A" });

    const dreamBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dream");
    await clickEl(dreamBtn);
    const oldRequestId = view.sent.find((s) => s.command === "memory-dream")?.extra?.requestId;
    assert.ok(oldRequestId);
    assert.ok(elements(view.container, "button").find((b) => b.textContent.trim() === "Dreaming…"));

    const sentB: Array<{ command: string; extra?: Record<string, unknown> }> = [];
    const noticesB: Array<{ msg: string; level?: string }> = [];
    let listenerB: ((ev: any) => void) | null = null;
    await act(async () => {
      view.root.render(
        createElement(MemoryPanel, {
          sendCmd: (command: string, extra?: Record<string, unknown>) => sentB.push({ command, extra }),
          onMessage: (handler: (ev: any) => void) => {
            listenerB = handler;
            return () => { listenerB = null; };
          },
          notify: (msg: string, level?: string) => noticesB.push({ msg, level }),
        }),
      );
    });

    const resetBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Dream");
    assert.ok(resetBtn, "Dream button re-enabled after switching watched session");
    assert.equal(resetBtn.hasAttribute("disabled"), false);

    // Late result from session A must be ignored in session B.
    await act(async () => {
      listenerB?.({ type: "memory-dream-result", requestId: oldRequestId, ok: true, message: "late from A" });
    });
    assert.equal(noticesB.length, 0, "stale memory-dream-result does not notify the new session");
  });

  it("renders Lint & Provenance collapsed by default, expands full metrics, and includes Copy button (#1579)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 24,
      topics: [{ name: "lessons", entryCount: 3, hotness: 5, newestEntry: "" }],
      report: "# Project Memory [24%]",
      lint: {
        totalInput: 5,
        kept: 3,
        expired: 1,
        stale: 0,
        deduped: 1,
        lastRunAt: "2026-11-29T12:00:00.000Z",
      },
      provenance: { verifiedQuotes: 2, unverifiedQuotes: 1, withSourceSession: 3 },
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Lint & Provenance"));
    assert.ok(toggle, "Lint & Provenance section toggle rendered");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "collapsed by default");
    assert.ok(
      elements(view.container, "button").find((b) => b.getAttribute("title") === "Copy lint and provenance summary"),
      "visible Copy button on Lint & Provenance section",
    );

    await clickEl(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.match(view.container.textContent ?? "", /Checked: 5/);
    assert.match(view.container.textContent ?? "", /Expired: 1/);
    assert.match(view.container.textContent ?? "", /Deduped: 1/);
    assert.match(view.container.textContent ?? "", /Verified: 2/);
    assert.match(view.container.textContent ?? "", /Unverified: 1/);
  });

  it("renders collapsible Decision Model telemetry section with Copy button (#1855)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 24,
      topics: [{ name: "lessons", entryCount: 3, hotness: 5, newestEntry: "" }],
      report: "# Project Memory [24%]",
      decisionModel: {
        enabled: true,
        provider: "mock-provider",
        modelId: "mock-classifier-v1",
        telemetry: {
          contradictionVerifications: 6,
          contradictionsDetected: 2,
          standingRejections: 1,
          blockedInjectionWrites: 3,
          skippedTrivialDreams: 4,
          filteredNoiseProcedures: 8,
          promotionClassifications: 5,
        },
      },
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Decision Model (on)"));
    assert.ok(toggle, "Decision Model section toggle rendered");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "collapsed by default");
    assert.ok(
      elements(view.container, "button").find((b) => b.getAttribute("title") === "Copy memory decision-model telemetry"),
      "visible Copy button on MemoryPanel Decision Model section",
    );

    await clickEl(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const body = view.container.textContent ?? "";
    assert.match(body, /mock-provider\/mock-classifier-v1/);
    assert.match(body, /Contradictions Checked:\s*6/);
    assert.match(body, /Blocked Injections:\s*3/);
    assert.match(body, /Skipped Dreams:\s*4/);
    assert.match(body, /Filtered Procedures:\s*8/);
    assert.match(body, /Promotions Classified:\s*5/);
  });

  it("renders Efficiency Findings collapsed by default with count badge (#2066)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 20,
      topics: [],
      report: "",
      pendingOptimizationCount: 2,
      pendingOptimizations: [
        {
          id: "opt111111111",
          text: "Quiet noisy test runner",
          targetFile: "scripts/test.sh",
          measuredWaste: "40 KB/run",
          suggestion: "Redirect stdout to temp log",
          evidenceCount: 3,
          reason: "Large output on every run",
          created: "2026-11-28T05:00:00.000Z",
        },
        {
          id: "opt222222222",
          text: "TTY-gate deploy progress bar",
          targetFile: "scripts/deploy.sh",
          measuredWaste: "22 KB/run",
          reason: "Progress bar spams non-TTY logs",
          created: "2026-11-28T05:01:00.000Z",
        },
      ],
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Efficiency Findings"));
    assert.ok(toggle, "Efficiency Findings toggle rendered");
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "collapsed by default");
    assert.ok(toggle.textContent.includes("2"), "shows pending count badge");
    assert.ok(
      elements(view.container, "button").find((b) => b.getAttribute("title") === "Copy efficiency findings"),
      "visible Copy button on Efficiency Findings section",
    );

    await clickEl(toggle);
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const body = view.container.textContent ?? "";
    assert.match(body, /Quiet noisy test runner/);
    assert.match(body, /scripts\/test\.sh/);
    assert.match(body, /TTY-gate deploy progress bar/);
  });

  it("dispatches memory-optimize-run when Run /optimize is clicked (#2066)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 10,
      topics: [],
      report: "",
      pendingOptimizationCount: 1,
      pendingOptimizations: [
        {
          id: "opt111111111",
          text: "Quiet noisy script",
          reason: "Large output",
          created: "2026-11-28T05:00:00.000Z",
        },
      ],
    });

    const runBtn = elements(view.container, "button").find((b) => b.textContent.includes("Run /optimize"));
    assert.ok(runBtn, "Run /optimize button rendered");
    await clickEl(runBtn);

    assert.ok(view.sent.some((s) => s.command === "memory-optimize-run"));
  });

  it("dismisses an efficiency finding via memory-optimize-dismiss (#2066)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 10,
      topics: [],
      report: "",
      pendingOptimizationCount: 1,
      pendingOptimizations: [
        {
          id: "opt111111111",
          text: "Quiet noisy script",
          reason: "Large output",
          created: "2026-11-28T05:00:00.000Z",
        },
      ],
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Efficiency Findings"));
    await clickEl(toggle);

    const dismissBtn = elements(view.container, "button").find((b) => b.getAttribute("title") === "Dismiss finding opt111111111");
    assert.ok(dismissBtn, "Dismiss button rendered");
    await clickEl(dismissBtn);

    const dismissCmd = view.sent.find((s) => s.command === "memory-optimize-dismiss");
    assert.ok(dismissCmd, "sent memory-optimize-dismiss command");
    assert.equal(dismissCmd.extra?.id, "opt111111111");

    await view.emit({
      type: "memory-optimize-dismiss-result",
      ok: true,
      id: "opt111111111",
      dismissed: 1,
      pendingOptimizations: [],
      pendingOptimizationCount: 0,
      message: "Dismissed 1 efficiency finding(s).",
    });

    assert.match(view.container.textContent ?? "", /No pending efficiency findings\./);
  });

  it("updates Efficiency Findings live when memory-optimizations-changed arrives (#2066)", async () => {
    const view = await mountPanel(MemoryPanel);
    await view.emit({
      type: "memory-status",
      usagePct: 10,
      topics: [],
      report: "",
      pendingOptimizationCount: 1,
      pendingOptimizations: [
        {
          id: "opt111111111",
          text: "Quiet noisy script",
          reason: "Large output",
          created: "2026-11-28T05:00:00.000Z",
        },
      ],
    });

    const toggle = elements(view.container, "button").find((b) => b.textContent.includes("Efficiency Findings"));
    await clickEl(toggle);
    assert.match(view.container.textContent ?? "", /Quiet noisy script/);

    await view.emit({
      type: "memory-optimizations-changed",
      pendingOptimizations: [],
      pendingOptimizationCount: 0,
    });

    assert.match(view.container.textContent ?? "", /No pending efficiency findings\./);
  });
});

describe("ComsPanel (#1481)", () => {
  it("requests all projects scope when All projects pill is clicked", async () => {
    const view = await mountPanel(ComsPanel);
    assert.equal(view.sent[0]?.command, "coms-peers");
    assert.equal(view.sent[0]?.extra?.scope, "project");

    const allBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "All projects");
    await clickEl(allBtn);

    const peerCmds = view.sent.filter((s) => s.command === "coms-peers");
    assert.equal(peerCmds.at(-1)?.extra?.scope, "all");
  });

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

  it("cancels queued inbound message via coms-queue-kill", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-queue",
      active: true,
      items: [
        {
          id: "msg-00112233",
          msg_id: "msg-00112233",
          sender_name: "peer-1479",
          prompt: "Please review PR #1481",
          status: "pending",
        },
      ],
    });

    assert.ok(view.container.textContent.includes("Inbound Queue (1)"));
    const cancelBtn = elements(view.container, "button").find((b) => b.textContent.trim() === "Cancel");
    await clickEl(cancelBtn);

    const cancelCmd = view.sent.find((s) => s.command === "coms-queue-kill");
    assert.ok(cancelCmd);
    assert.equal(cancelCmd?.extra?.msg_id, "msg-00112233");
  });

  it("copies peer summary via Copy button", async () => {
    const copied = installClipboardSpy();
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        { name: "peer-1481", project: "pi-config", purpose: "TUI parity", model: "gemini-4-neon", busy: true, queueDepth: 1, contextUsedPct: 35, supervised: true },
      ],
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy peer peer-1481",
    );
    await clickEl(copyBtn);
    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes("Peer: peer-1481 (pi-config)"));
    assert.ok(copied[0].includes("Purpose: TUI parity"));
  });

  it("copies queued inbound message via Copy button", async () => {
    const copied = installClipboardSpy();
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-queue",
      active: true,
      items: [
        {
          id: "msg-abcdef99",
          msg_id: "msg-abcdef99",
          sender_name: "feature-manager",
          prompt: "Run full DoD verification",
          status: "processing",
        },
      ],
    });
    const copyBtn = elements(view.container, "button").find(
      (b) => b.getAttribute("aria-label") === "Copy queued message abcdef99",
    );
    await clickEl(copyBtn);
    assert.equal(copied.length, 1);
    assert.ok(copied[0].includes("From: feature-manager"));
    assert.ok(copied[0].includes("Run full DoD verification"));
  });

  it("keeps Inbound Queue collapsed after user collapses it on subsequent queue events", async () => {
    const view = await mountPanel(ComsPanel);
    const item = {
      id: "msg-keep-closed",
      msg_id: "msg-keep-closed",
      sender_name: "peer-a",
      prompt: "Heartbeat test prompt",
      status: "processing",
    };
    await view.emit({ type: "coms-queue", active: true, items: [item] });
    assert.ok(view.container.textContent.includes("peer-a"));

    const queueHeader = elements(view.container, "button").find((b) =>
      b.textContent.includes("Inbound Queue (1)"),
    );
    await clickEl(queueHeader);
    assert.ok(!view.container.textContent.includes("peer-a"));

    // Subsequent heartbeat must not force the collapsed queue back open
    await view.emit({ type: "coms-queue", active: true, items: [item] });
    assert.ok(!view.container.textContent.includes("peer-a"));
  });

  it("preserves tab-local project scope when coms-peers payload includes allPeers", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      scope: "all",
      ownProject: "proj-a",
      self: { name: "me", project: "proj-a" },
      peers: [
        { name: "local-peer", project: "proj-a", busy: false, queueDepth: 0, contextUsedPct: 10 },
        { name: "remote-peer", project: "proj-b", busy: false, queueDepth: 0, contextUsedPct: 20 },
      ],
      allPeers: [
        { name: "local-peer", project: "proj-a", busy: false, queueDepth: 0, contextUsedPct: 10 },
        { name: "remote-peer", project: "proj-b", busy: false, queueDepth: 0, contextUsedPct: 20 },
      ],
    });
    // Tab stays on "This project" even if another tab requested scope "all"
    assert.ok(view.container.textContent.includes("local-peer"));
    assert.ok(!view.container.textContent.includes("remote-peer"));
  });

  it("omits the redundant send-message composer from peer cards", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        { name: "peer-1481", project: "pi-config", purpose: "parity", model: "gemini-4-neon", busy: false, queueDepth: 0, contextUsedPct: 12, supervised: true },
      ],
    });
    assert.equal(elements(view.container, "textarea").length, 0);
    assert.equal(
      elements(view.container, "button").some((b) => b.textContent.trim() === "Send"),
      false,
    );
  });

  it("counts a peer with busy false plus workload.agents 1 as busy in ComsPanel", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        {
          name: "peer-async",
          project: "pi-config",
          purpose: "running subagent",
          model: "gemini-4-neon",
          busy: false,
          workload: { agents: 2, tasks: 0, crons: 0 },
          queueDepth: 0,
          contextUsedPct: 18,
          supervised: true,
        },
        {
          name: "peer-tasks",
          project: "pi-config",
          purpose: "planning",
          model: "gemini-4-neon",
          busy: false,
          workload: { agents: 0, tasks: 3, crons: 0 },
          queueDepth: 0,
          contextUsedPct: 10,
          supervised: true,
        },
      ],
    });
    assert.ok(view.container.textContent.includes("1 busy / 2"));
    assert.ok(view.container.textContent.includes("busy (2 agents)"));
  });

  it("keeps a peer with workload.agents 0 plus pending tasks idle in ComsPanel", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        {
          name: "peer-tasks",
          project: "pi-config",
          purpose: "planning",
          model: "gemini-4-neon",
          busy: false,
          workload: { agents: 0, tasks: 3, crons: 1 },
          queueDepth: 0,
          contextUsedPct: 10,
          supervised: true,
        },
      ],
    });
    assert.ok(view.container.textContent.includes("0 busy / 1"));
    const spans = elements(view.container, "span");
    const statusDot = spans.find((s) => s.getAttribute("title") === "idle");
    assert.ok(statusDot, "expected idle status indicator span");
    assert.equal(statusDot.textContent, "●");
    assert.equal(
      spans.some((s) => {
        const text = (s.textContent ?? "").trim();
        return text === "busy" || text.startsWith("busy (");
      }),
      false,
    );
    assert.equal(view.container.textContent.includes("⚙"), false);
  });

  it("renders busy peer row in ComsPanel without a gear icon", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        {
          name: "peer-busy",
          project: "pi-config",
          purpose: "implementing",
          model: "gemini-4-neon",
          busy: true,
          queueDepth: 0,
          contextUsedPct: 22,
          supervised: true,
        },
      ],
    });
    const spans = elements(view.container, "span");
    const statusDot = spans.find((s) => s.getAttribute("title") === "busy");
    assert.ok(statusDot, "expected busy status indicator span");
    assert.equal(statusDot.textContent, "●");
    assert.equal(
      spans.some((s) => (s.textContent ?? "").trim() === "busy"),
      true,
    );
    assert.equal(view.container.textContent.includes("⚙"), false);
  });

  it("omits busy badge on idle peer row in ComsPanel", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [
        {
          name: "peer-idle",
          project: "pi-config",
          purpose: "waiting",
          model: "gemini-4-neon",
          busy: false,
          workload: { agents: 0, tasks: 0, crons: 0 },
          queueDepth: 0,
          contextUsedPct: 12,
          supervised: true,
        },
      ],
    });
    const spans = elements(view.container, "span");
    const statusDot = spans.find((s) => s.getAttribute("title") === "idle");
    assert.ok(statusDot, "expected idle status indicator span");
    assert.equal(statusDot.textContent, "●");
    assert.equal(
      spans.some((s) => {
        const text = (s.textContent ?? "").trim();
        return text === "busy" || text.startsWith("busy (");
      }),
      false,
    );
    assert.equal(view.container.textContent.includes("⚙"), false);
  });

  it("renders ComsPanel local/remote peer breakdown alongside busy summary (#1984)", async () => {
    const view = await mountPanel(ComsPanel);
    const makePeer = (name: string, opts: { remote?: boolean; busy?: boolean } = {}) => ({
      name,
      project: "pi-config",
      model: "gemini-4-neon",
      busy: opts.busy ?? false,
      queueDepth: 0,
      contextUsedPct: 15,
      supervised: true,
      ...(opts.remote ? { remote: true } : {}),
    });

    const getByTestId = (id: string) =>
      elements(view.container, "span").find((s) => s.getAttribute("data-testid") === id);

    const cases: Array<{
      label: string;
      peers: ReturnType<typeof makePeer>[];
      expectedBusy: string;
      expectedLocation: string;
    }> = [
      {
        label: "mixed 1 local + 4 remote",
        peers: [
          makePeer("peer-local-1", { busy: true }),
          makePeer("peer-remote-1", { remote: true, busy: true }),
          makePeer("peer-remote-2", { remote: true }),
          makePeer("peer-remote-3", { remote: true }),
          makePeer("peer-remote-4", { remote: true }),
        ],
        expectedBusy: "· 2 busy / 5",
        expectedLocation: "· 1 local · 4 remote",
      },
      {
        label: "all local",
        peers: [makePeer("peer-local-1"), makePeer("peer-local-2", { busy: true })],
        expectedBusy: "· 1 busy / 2",
        expectedLocation: "· 2 local · 0 remote",
      },
      {
        label: "all remote",
        peers: [
          makePeer("peer-remote-1", { remote: true }),
          makePeer("peer-remote-2", { remote: true }),
          makePeer("peer-remote-3", { remote: true }),
        ],
        expectedBusy: "· 0 busy / 3",
        expectedLocation: "· 0 local · 3 remote",
      },
    ];

    for (const c of cases) {
      await view.emit({
        type: "coms-peers",
        self: { name: "feature-manager", project: "pi-config" },
        peers: c.peers,
      });
      assert.equal(getByTestId("coms-panel-busy-summary")?.textContent.trim(), c.expectedBusy, `${c.label}: busy summary`);
      assert.equal(
        getByTestId("coms-panel-location-summary")?.textContent.trim(),
        c.expectedLocation,
        `${c.label}: location summary`,
      );
    }
  });

  it("omits ComsPanel peer breakdown summaries at 0 peers (#1984)", async () => {
    const view = await mountPanel(ComsPanel);
    await view.emit({
      type: "coms-peers",
      self: { name: "feature-manager", project: "pi-config" },
      peers: [],
    });
    const getByTestId = (id: string) =>
      elements(view.container, "span").find((s) => s.getAttribute("data-testid") === id);
    assert.equal(getByTestId("coms-panel-location-summary"), undefined);
    assert.equal(getByTestId("coms-panel-busy-summary"), undefined);
  });

  it("dispatches session-reload for self from ComsPanel Reload self button", async () => {
    const rawSent: any[] = [];
    const view = await mountPanel(ComsPanel, {
      sendRaw: (payload: object) => rawSent.push(payload),
      sessionId: "sess-coms-self",
      sessionActive: true,
    });
    const findBtn = (id: string) =>
      elements(view.container, "button").find((b) => b.getAttribute("data-testid") === id);

    assert.ok(findBtn("coms-reload-self-btn"));
    assert.equal(findBtn("coms-reload-all-btn"), undefined);
    assert.equal(findBtn("coms-reload-all-self-btn"), undefined);

    await clickEl(findBtn("coms-reload-self-btn"));
    assert.equal(rawSent.length, 1);
    assert.equal(rawSent[0].type, "session-reload");
    assert.equal(rawSent[0].sessionId, "sess-coms-self");
    assert.equal(findBtn("coms-reload-self-btn")?.hasAttribute("disabled"), true);

    await view.emit({ type: "session-reload-result", ok: true, message: "Reloaded self" });
    assert.equal(findBtn("coms-reload-self-btn")?.hasAttribute("disabled"), false);
  });

  it("dispatches session-reload with includeSessionId from ComsPanel Reload all + self button", async () => {
    const rawSent: any[] = [];
    const view = await mountPanel(ComsPanel, {
      sendRaw: (payload: object) => rawSent.push(payload),
      sessionId: "sess-coms-self",
      sessionActive: true,
    });
    const findBtn = (id: string) =>
      elements(view.container, "button").find((b) => b.getAttribute("data-testid") === id);

    await view.emit({
      type: "coms-peers",
      self: { name: "lead", project: "pi-config" },
      peers: [{ name: "worker-1", project: "pi-config", model: "m1", busy: false, queueDepth: 0, contextUsedPct: 10 }],
    });
    assert.ok(findBtn("coms-reload-all-self-btn"));

    await clickEl(findBtn("coms-reload-all-self-btn"));
    assert.equal(rawSent.length, 1);
    assert.equal(rawSent[0].type, "session-reload");
    assert.equal(rawSent[0].all, true);
    assert.equal(rawSent[0].includeSessions, false);
    assert.equal(rawSent[0].project, "pi-config");
    assert.equal(rawSent[0].includeSessionId, "sess-coms-self");
  });

  it("hides self-reload buttons in SidePanel Coms tab for subagentChild sessions", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const subSession: SessionInfo = {
      sessionId: "sess-sub-coms",
      pid: 123,
      cwd: "/tmp/repo",
      branch: "main",
      model: "m1",
      startedAt: new Date().toISOString(),
      lastActivity: Date.now(),
      active: true,
      subagentChild: true,
    };
    await act(async () => {
      root.render(
        createElement(SidePanel, {
          session: subSession,
          sessions: [subSession],
          activeTab: "coms",
          onTabChange: () => {},
          send: () => {},
          onMessage: () => () => {},
          onClose: () => {},
        }),
      );
    });
    const selfBtn = elements(container, "button").find(
      (b) => b.getAttribute("data-testid") === "coms-reload-self-btn",
    );
    assert.equal(selfBtn, undefined);
  });
});

describe("SessionSidebar Coms peer display name (#1481)", () => {
  it("falls back to comsName when session title is empty", () => {
    const label = sessionRowDisplayLabel(
      { name: undefined, model: "Gemini 4 Neon", comsName: "peer-1479-pidash-data" },
      { preferComsName: true },
    );
    assert.equal(label, "peer-1479-pidash-data");
  });

  it("falls back to comsName when session title matches model name", () => {
    const label = sessionRowDisplayLabel(
      { name: "Gemini 4 Neon", model: "Gemini 4 Neon", comsName: "peer-1481-pidash-parity" },
      { preferComsName: true },
    );
    assert.equal(label, "peer-1481-pidash-parity");
  });

  it("preserves custom session title under Coms section", () => {
    const label = sessionRowDisplayLabel(
      { name: "Release verification", model: "Gemini 4 Neon", comsName: "peer-1481-pidash-parity" },
      { preferComsName: true },
    );
    assert.equal(label, "Release verification");
  });

  it("renders comsName for supervised peer rows in SessionSidebar", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const sessions: SessionInfo[] = [
      {
        sessionId: "s-peer",
        cwd: "/repo/.worktrees/issue-1479",
        branch: "fix/issue-1479",
        gitDirty: false,
        active: true,
        activity: "working",
        model: "Gemini 4 Neon",
        name: "Gemini 4 Neon",
        comsProject: "pi-config",
        comsName: "peer-1479-pidash-data",
        supervisedPeer: true,
        startedAt: new Date().toISOString(),
        lastActivity: Date.now(),
      } as SessionInfo,
    ];
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SessionSidebar, {
          sessions,
          activeSessionId: null,
          connected: true,
          onSelect: () => {},
          collapsed: false,
          onToggle: () => {},
        }),
      );
    });
    assert.ok(container.textContent.includes("peer-1479-pidash-data"));
  });

  it("counts an idle Coms session with runningAsyncAgents 1 in SessionSidebar busy count", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const sessions: SessionInfo[] = [
      {
        sessionId: "s-peer-async",
        cwd: "/repo/.worktrees/issue-1509",
        branch: "fix/issue-1509",
        gitDirty: false,
        active: true,
        activity: "idle",
        runningAsyncAgents: 1,
        model: "Gemini 4 Neon",
        comsProject: "pi-config",
        comsName: "peer-1509",
        startedAt: new Date().toISOString(),
        lastActivity: Date.now(),
      } as SessionInfo,
    ];
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SessionSidebar, {
          sessions,
          activeSessionId: null,
          connected: true,
          onSelect: () => {},
          collapsed: false,
          onToggle: () => {},
        }),
      );
    });
    assert.ok(container.textContent.includes("●1"));
    assert.ok(container.textContent.includes("⏳1"));
  });

  it("omits an idle Coms session with runningAsyncAgents 0 from SessionSidebar busy count", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const sessions: SessionInfo[] = [
      {
        sessionId: "s-peer-idle",
        cwd: "/repo/.worktrees/issue-1509",
        branch: "fix/issue-1509",
        gitDirty: false,
        active: true,
        activity: "idle",
        runningAsyncAgents: 0,
        model: "Gemini 4 Neon",
        comsProject: "pi-config",
        comsName: "peer-idle",
        startedAt: new Date().toISOString(),
        lastActivity: Date.now(),
      } as SessionInfo,
    ];
    const root = createRoot(container);
    mounted.push(root);
    await act(async () => {
      root.render(
        createElement(SessionSidebar, {
          sessions,
          activeSessionId: null,
          connected: true,
          onSelect: () => {},
          collapsed: false,
          onToggle: () => {},
        }),
      );
    });
    assert.equal(container.textContent.includes("●1"), false);
    assert.equal(container.textContent.includes("⏳"), false);
  });
});

describe("QaPanel & SidePanel layout regressions (#1597)", () => {
  it("wraps unbroken long tokens in QaPanel without horizontal overflow", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const sent: Array<{ command: string; extra?: Record<string, unknown> }> = [];
    let listener: ((ev: any) => void) | null = null;
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        createElement(QaPanel, {
          sendCmd: (command: string, extra?: Record<string, unknown>) => {
            sent.push({ command, extra });
          },
          onMessage: (handler: (ev: any) => void) => {
            listener = handler;
            return () => {
              listener = null;
            };
          },
          notify: () => {},
        }),
      );
    });

    const listReqId = sent.find((s) => s.command === "qa-list")?.extra?.requestId;
    const longToken = "registry.fedoraproject.org/fedora:latest /api/{peers,worktrees,tasks,agents,crons}";
    await act(async () => {
      listener?.({
        type: "qa-list",
        requestId: listReqId,
        activePairs: [
          {
            id: "a1",
            promptEntryId: "u1",
            answerEntryId: "a1",
            question: longToken,
            questionPreview: longToken,
            answer: `Details for ${longToken}`,
            answerTitle: longToken,
            sections: [],
            label: "very-long-tree-label-without-spaces",
            onActiveBranch: true,
          },
        ],
        allPairs: [
          {
            id: "a1",
            promptEntryId: "u1",
            answerEntryId: "a1",
            question: longToken,
            questionPreview: longToken,
            answer: `Details for ${longToken}`,
            answerTitle: longToken,
            sections: [],
            label: "very-long-tree-label-without-spaces",
            onActiveBranch: true,
          },
        ],
        hasOtherBranches: false,
        otherBranchPairCount: 0,
        canNavigateTree: true,
      });
    });

    const spans = elements(container, "span");
    const qSpan = spans.find((el) => el.textContent === longToken);
    assert.ok(qSpan, "expected question preview span");
    const qClass = qSpan.getAttribute("class") ?? "";
    assert.match(qClass, /min-w-0/);
    assert.match(qClass, /max-w-full/);
    assert.match(qClass, /\[overflow-wrap:anywhere\]/);

    const divs = elements(container, "div");
    assert.ok(
      divs.some((el) => (el.getAttribute("class") ?? "").includes("overflow-x-hidden")),
      "expected overflow-x-hidden container in QaPanel",
    );
  });

  it("renders all 8 SidePanel tabs inside a wrapping tab bar without horizontal clipping", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const session: SessionInfo = {
      sessionId: "s-tabs-1597",
      cwd: "/repo",
      branch: "main",
      gitDirty: false,
      active: true,
      activity: "idle",
      model: "test",
      startedAt: new Date().toISOString(),
      lastActivity: Date.now(),
    } as SessionInfo;
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        createElement(SidePanel, {
          session,
          activeTab: "qa",
          onTabChange: () => {},
          onClose: () => {},
          send: () => {},
          onMessage: () => () => {},
        }),
      );
    });

    const buttons = elements(container, "button");
    const tabLabels = ["Tasks", "Worktrees", "Coms", "Memory", "MCP", "Q&A", "Usage", "Settings"];
    for (const label of tabLabels) {
      assert.ok(
        buttons.some((btn) => btn.textContent.trim() === label),
        `expected SidePanel tab "${label}"`,
      );
    }

    const divs = elements(container, "div");
    const wrappingTabRow = divs.find((el) => {
      const cls = el.getAttribute("class") ?? "";
      return cls.includes("flex-wrap") && el.textContent.includes("Tasks") && el.textContent.includes("Settings");
    });
    assert.ok(wrappingTabRow, "expected flex-wrap tab container holding all 7 tabs");
    assert.equal(
      (wrappingTabRow.getAttribute("class") ?? "").includes("overflow-x-auto"),
      false,
      "tab bar should wrap instead of clipping horizontally",
    );
  });

  it("wraps InfoBar Row 1 controls without squeezing left stats under right actions", async () => {
    installLocalStorageStub();
    const { container } = installReactDomShim();
    const session: SessionInfo = {
      sessionId: "s-infobar-wrap-1597",
      cwd: "/repo",
      branch: "main",
      gitDirty: false,
      active: true,
      activity: "idle",
      model: "gemini-4-neon",
      reasoning: true,
      thinkingLevel: "medium",
      contextWindow: 1_000_000,
      startedAt: new Date().toISOString(),
      lastActivity: Date.now(),
    } as SessionInfo;
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        createElement(InfoBar, {
          session,
          model: session.model,
          tokens: { input: 214_000, output: 1_000 },
          send: () => {},
          onMessage: () => () => {},
          activePanel: "qa",
          onOpenPanel: () => {},
          onCompact: () => {},
        }),
      );
    });

    const divs = elements(container, "div");
    const row1 = divs.find((el) => el.getAttribute("data-testid") === "pidash-infobar-controls");
    assert.ok(row1, "expected InfoBar Row 1 controls container");
    const row1Tokens = new Set((row1.getAttribute("class") ?? "").trim().split(/\s+/));
    assert.equal(row1Tokens.has("flex-wrap"), true);
    assert.equal(row1Tokens.has("gap-y-1"), true);
    assert.equal(row1Tokens.has("min-h-7"), true);
    assert.equal(row1Tokens.has("h-7"), false);

    const qaBtn = elements(container, "button").find((btn) => btn.getAttribute("title") === "Human Q&A reader");
    assert.ok(qaBtn, "expected Human Q&A reader icon button in InfoBar");

    const actionsZone = divs.find((el) => (el.getAttribute("class") ?? "").includes("ml-auto"));
    assert.ok(actionsZone, "expected right-aligned actions zone in InfoBar Row 1");
    const actionsTokens = new Set((actionsZone.getAttribute("class") ?? "").trim().split(/\s+/));
    assert.equal(actionsTokens.has("flex-wrap"), true);
    assert.equal(actionsTokens.has("shrink-0"), false);
  });
});

describe("DiscordStatusSection (#1810)", () => {
  it("formatDiscordStatusCopyText returns fallback label for null status", () => {
    assert.equal(formatDiscordStatusCopyText(null), "Discord status unavailable");
  });

  it("formatDiscordStatusCopyText serializes full status snapshot as pretty JSON", () => {
    const sample = {
      enabled: true,
      mode: "guild",
      guildId: "999",
      activeCategoryId: "111",
      archiveCategoryId: "222",
      askChannelId: "444",
      askChannelName: "ask-user",
      prChannelId: "555",
      prChannelName: "pr-ready",
      prAlertsEnabled: true,
      cleanupMode: "archive",
      askDelayMinutes: 2,
      mappedSessions: [
        { sessionId: "1:/repo", channelId: "333", channelName: "main", projectName: "repo", categoryId: "111", status: "active" },
      ],
    };
    const formatted = formatDiscordStatusCopyText(sample);
    assert.deepEqual(JSON.parse(formatted), sample);
    assert.ok(formatted.includes("\n"));
  });

  it("renders collapsed by default with a visible Copy button", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        mode: "guild",
        guildId: "999",
        activeCategoryId: "111",
        archiveCategoryId: null,
        askChannelId: "444",
        askChannelName: "ask-user",
        prChannelId: "555",
        prChannelName: "pr-ready",
        prAlertsEnabled: true,
        cleanupMode: "archive",
        askDelayMinutes: 1,
        commands: ["model", "thinking", "tasks", "afk"],
        mappedSessions: [
          { sessionId: "1:/repo", channelId: "333", channelName: "main", projectName: "repo", categoryId: "111", status: "active" },
        ],
      }),
    })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection));
      });
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.equal(toggle?.getAttribute("aria-expanded"), "false");
      const copyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy Discord status JSON");
      assert.ok(copyBtn, "expected visible Copy button on DiscordStatusSection");
      const details = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.equal(details, undefined);

      // Expand section and confirm askDelayMinutes and slash commands are rendered clearly without truncation.
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const expanded = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.ok(expanded, "expected expanded Discord status details");
      assert.match(expanded.textContent ?? "", /Ask Delay:\s*1m/);
      assert.match(expanded.textContent ?? "", /\/tasks/);
      assert.match(expanded.textContent ?? "", /\/afk/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders 0m (immediate) Ask Delay when askDelayMinutes is 0", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        mode: "guild",
        guildId: "999",
        activeCategoryId: "111",
        archiveCategoryId: null,
        askChannelId: "444",
        askChannelName: "ask-user",
        cleanupMode: "delete",
        askDelayMinutes: 0,
        mappedSessions: [],
      }),
    })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection));
      });
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const expanded = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.ok(expanded);
      assert.match(expanded.textContent ?? "", /0m \(immediate\)/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("passes activeCwd query param when fetching /api/discord", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      fetchedUrls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          enabled: true,
          mode: "guild",
          guildId: "999",
          activeCategoryId: "111",
          archiveCategoryId: null,
          askChannelId: "444",
          askChannelName: "ask-user",
          cleanupMode: "delete",
          askDelayMinutes: 3,
          mappedSessions: [],
        }),
      };
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection, { activeCwd: "/repo/project-a" }));
      });
      assert.equal(fetchedUrls[0], `/api/discord?cwd=${encodeURIComponent("/repo/project-a")}`);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders per-session askDelayMinutes overrides when present", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        mode: "guild",
        guildId: "999",
        activeCategoryId: "111",
        archiveCategoryId: null,
        askChannelId: "444",
        askChannelName: "ask-user",
        cleanupMode: "delete",
        askDelayMinutes: 3,
        mappedSessions: [
          {
            sessionId: "1:/repo/fast",
            channelId: "333",
            channelName: "fast",
            projectName: "fast",
            categoryId: "111",
            status: "active",
            askDelayMinutes: 0,
          },
        ],
      }),
    })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection));
      });
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const expanded = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.ok(expanded);
      assert.match(expanded.textContent ?? "", /Ask Delay:\s*3m/);
      assert.match(expanded.textContent ?? "", /ask delay:\s*0m \(immediate\)/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders #pr-ready status untruncated when expanded", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        mode: "guild",
        guildId: "999",
        activeCategoryId: "111",
        archiveCategoryId: null,
        askChannelId: "444",
        askChannelName: "ask-user",
        prChannelId: "555666777888",
        prChannelName: "pr-ready",
        prAlertsEnabled: true,
        cleanupMode: "delete",
        mappedSessions: [],
      }),
    })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection));
      });
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.ok(toggle);
      await clickEl(toggle);
      const details = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.ok(details);
      assert.ok(details.textContent?.includes("#pr-ready"));
      assert.ok(details.textContent?.includes("555666777888"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("displays sanitized Voice STT backend when expanded", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      json: async () => ({
        enabled: true,
        mode: "guild",
        guildId: "999",
        activeCategoryId: "111",
        archiveCategoryId: null,
        askChannelId: "444",
        askChannelName: "ask-user",
        cleanupMode: "delete",
        voiceSttConfigured: true,
        voiceSttBackend: "gemini",
        voiceSttModel: "gemini-2.5-flash",
        mappedSessions: [],
      }),
    })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DiscordStatusSection));
      });
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.ok(toggle);
      await clickEl(toggle);
      const details = elements(container, "div").find((d) => d.getAttribute("data-discord-details") === "true");
      assert.ok(details);
      assert.ok(details.textContent.includes("Voice STT:"));
      assert.ok(details.textContent.includes("configured (gemini · gemini-2.5-flash)"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("DecisionModelSection (#1857, #1858)", () => {
  it("formatDecisionModelCopyText formats status JSON or unavailable fallback", () => {
    assert.equal(formatDecisionModelCopyText(null), "Decision Model status unavailable");
    const sample = {
      cwd: "/repo",
      enabled: true,
      configured: true,
      provider: "google",
      modelId: "gemini-decision-2",
      timeoutMs: 2500,
      stats: {
        calls: 10,
        flagged: 2,
        fallbacks: 1,
        avgLatencyMs: 185,
        totalLatencyMs: 1850,
        totalInputTokens: 5000,
        totalTokens: 5000,
        costUsd: 0.0005,
        lastError: null,
        lastUpdatedAt: "2026-12-17T12:00:00.000Z",
        advisorPreGate: {
          skippedClean: 0,
          escalated: 0,
          fallbacks: 0,
          estimatedTokensSaved: 0,
          lastAttribution: null,
          lastDecisionAt: null,
        },
        agentRouter: {
          classifications: 0,
          agreements: 0,
          suggestions: 0,
          fallbacks: 0,
          lastSuggestedAgent: null,
          lastConfidence: null,
          lastAttribution: null,
          lastRoutedAt: null,
        },
        bashCalls: 6,
        bashBlocks: 1,
        bashFallbacks: 1,
        injectionScans: 4,
        injectionDetections: 1,
        injectionFallbacks: 0,
      },
    };
    const formatted = formatDecisionModelCopyText(sample);
    assert.deepEqual(JSON.parse(formatted), sample);
    assert.ok(formatted.includes("\n"));
  });

  it("renders collapsed by default with expandable advisor pre-gate and router telemetry", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    let requestedUrl = "";
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      requestedUrl = String(url);
      return {
        ok: true,
        json: async () => ({
          cwd: "/repo/demo",
          enabled: true,
          configured: true,
          provider: "google",
          modelId: "gemini-decision-2",
          timeoutMs: 2500,
          stats: {
            calls: 12,
            flagged: 3,
            fallbacks: 1,
            avgLatencyMs: 192.5,
            totalLatencyMs: 2310,
            totalInputTokens: 6400,
            totalTokens: 6400,
            costUsd: 0.00064,
            lastError: "HTTP 503: upstream timeout",
            lastUpdatedAt: "2026-12-17T12:15:00.000Z",
            advisorPreGate: {
              skippedClean: 7,
              escalated: 2,
              fallbacks: 1,
              estimatedTokensSaved: 3150,
              lastAttribution: "[decision-model: google/gemini-decision-2 · skip-clean]",
              lastDecisionAt: "2026-12-17T12:14:00.000Z",
            },
            agentRouter: {
              classifications: 4,
              agreements: 3,
              suggestions: 1,
              fallbacks: 0,
              lastSuggestedAgent: "ts-expert",
              lastConfidence: 0.91,
              lastAttribution: "[decision-model: google/gemini-decision-2 · suggest:ts-expert]",
              lastRoutedAt: "2026-12-17T12:15:00.000Z",
            },
            bashCalls: 7,
            bashBlocks: 2,
            bashFallbacks: 1,
            injectionScans: 5,
            injectionDetections: 1,
            injectionFallbacks: 0,
            memoryTelemetry: {
              contradictionVerifications: 7,
              contradictionsDetected: 2,
              standingRejections: 3,
              blockedInjectionWrites: 1,
              skippedTrivialDreams: 4,
              filteredNoiseProcedures: 9,
              promotionClassifications: 5,
            },
          },
        }),
      };
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DecisionModelSection, { activeCwd: "/repo/demo" }));
      });
      assert.equal(requestedUrl, "/api/decision-model?cwd=%2Frepo%2Fdemo");
      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.equal(toggle?.getAttribute("aria-expanded"), "false");
      const copyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy Decision Model status JSON");
      assert.ok(copyBtn, "expected visible Copy button on DecisionModelSection");
      assert.equal(
        elements(container, "div").find((d) => d.getAttribute("data-decision-model-details") === "true"),
        undefined,
      );

      // Expand and verify full counters, provider/model, latency, cost, security Stage-B/injection counters, and lastError
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const details = elements(container, "div").find((d) => d.getAttribute("data-decision-model-details") === "true");
      assert.ok(details, "expected expanded Decision Model details");
      const text = details.textContent ?? "";
      assert.match(text, /State:\s*Enabled/);
      assert.match(text, /Timeout:\s*2500ms/);
      assert.match(text, /google\/gemini-decision-2/);
      assert.match(text, /Calls:\s*12/);
      assert.match(text, /Flagged:\s*3/);
      assert.match(text, /Fallbacks:\s*1/);
      assert.match(text, /Avg Latency:\s*192\.5ms/);
      assert.match(text, /Input Tokens:\s*6400/);
      assert.match(text, /\$0\.000640/);
      assert.match(text, /Bash Stage B:\s*7/);
      assert.match(text, /Bash Blocked:\s*2/);
      assert.match(text, /Bash Fallbacks:\s*1/);
      assert.match(text, /Injection Scans:\s*5/);
      assert.match(text, /Injections Detected:\s*1/);
      assert.match(text, /Injection Fallbacks:\s*0/);
      assert.match(text, /HTTP 503: upstream timeout/);
      assert.match(text, /Contradictions Checked:\s*7\s*\(2 found\)/);
      assert.match(text, /Blocked Injections:\s*1/);
      assert.match(text, /Skipped Dreams:\s*4/);
      assert.match(text, /Filtered Procedures:\s*9/);
      assert.match(text, /Standing Rejected:\s*3/);
      assert.match(text, /Promotions Classified:\s*5/);
      assert.match(text, /Advisor Pre-Gate/);
      assert.match(text, /Skipped Clean:\s*7/);
      assert.match(text, /Escalated:\s*2/);
      assert.match(text, /Est\. Tokens Saved:\s*3150/);
      assert.match(text, /\[decision-model: google\/gemini-decision-2 · skip-clean\]/);
      assert.match(text, /Agent Router/);
      assert.match(text, /Classified:\s*4/);
      assert.match(text, /Agreements:\s*3/);
      assert.match(text, /Suggestions:\s*1/);
      assert.match(text, /ts-expert \(91%\)/);
      assert.match(text, /\[decision-model: google\/gemini-decision-2 · suggest:ts-expert\]/);
      const advCopyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy Advisor Pre-Gate telemetry JSON");
      const routerCopyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy Agent Router telemetry JSON");
      assert.ok(advCopyBtn, "expected Copy button on Advisor Pre-Gate section");
      assert.ok(routerCopyBtn, "expected Copy button on Agent Router section");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("ignores stale out-of-order fetch responses after activeCwd changes", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    let resolveFirst!: (value: any) => void;
    let fetchCount = 0;

    globalThis.fetch = ((url: RequestInfo | URL) => {
      fetchCount += 1;
      const urlStr = String(url);
      if (fetchCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          cwd: "/repo/new",
          enabled: true,
          configured: true,
          provider: "provider-b",
          modelId: "model-b",
          timeoutMs: 2500,
          stats: {
            calls: 2,
            flagged: 0,
            fallbacks: 0,
            avgLatencyMs: 90,
            totalLatencyMs: 180,
            totalInputTokens: 400,
            totalTokens: 400,
            costUsd: 0,
            lastError: null,
            lastUpdatedAt: "2026-12-17T12:20:00.000Z",
          },
          _url: urlStr,
        }),
      });
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DecisionModelSection, { activeCwd: "/repo/old" }));
      });
      await act(async () => {
        root.render(createElement(DecisionModelSection, { activeCwd: "/repo/new" }));
      });
      // Resolve the older request AFTER the newer request already completed
      await act(async () => {
        resolveFirst({
          ok: true,
          json: async () => ({
            cwd: "/repo/old",
            enabled: true,
            configured: true,
            provider: "provider-a",
            modelId: "model-a",
            timeoutMs: 2500,
            stats: {
              calls: 99,
              flagged: 10,
              fallbacks: 5,
              avgLatencyMs: 500,
              totalLatencyMs: 49500,
              totalInputTokens: 99999,
              totalTokens: 99999,
              costUsd: 1,
              lastError: "stale error",
              lastUpdatedAt: "2026-12-17T11:00:00.000Z",
            },
          }),
        });
      });

      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      await act(async () => {
        toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      const details = elements(container, "div").find((d) => d.getAttribute("data-decision-model-details") === "true");
      assert.ok(details);
      const text = details.textContent ?? "";
      assert.ok(text.includes("provider-b/model-b"));
      assert.equal(text.includes("provider-a/model-a"), false);
      assert.equal(text.includes("stale error"), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("refetches live counters automatically when statsRevision changes from WS update_info (Qodo fix)", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount += 1;
      return {
        ok: true,
        json: async () => ({
          cwd: "/repo/demo",
          enabled: true,
          configured: true,
          provider: "google",
          modelId: "gemini-decision-2",
          timeoutMs: 2500,
          stats: {
            calls: callCount,
            flagged: 0,
            fallbacks: 0,
            avgLatencyMs: 180,
            totalLatencyMs: callCount * 180,
            totalInputTokens: callCount * 500,
            totalTokens: callCount * 500,
            costUsd: callCount * 0.00005,
            lastError: null,
            lastUpdatedAt: "2026-12-17T12:20:00.000Z",
          },
        }),
      };
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(DecisionModelSection, { activeCwd: "/repo/demo", statsRevision: "s1:1" }));
      });
      assert.equal(callCount, 1);

      await act(async () => {
        root.render(createElement(DecisionModelSection, { activeCwd: "/repo/demo", statsRevision: "s1:2" }));
      });
      assert.equal(callCount, 2);
      assert.match(container.textContent ?? "", /on \(2\)/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("SkillsSection (#2058)", () => {
  const sampleSkillsPayload = () => ({
    cwd: "/repo/demo",
    total: 3,
    adoptedCount: 1,
    unmarkedAdoptableCount: 1,
    requireBeforeWorkCount: 1,
    loaded: [
      {
        name: "team-workflow",
        scope: "project",
        origin: "top-level",
        adoptable: true,
        adopted: true,
        requireBeforeWork: true,
      },
      {
        name: "lint-guide",
        scope: "user",
        origin: "top-level",
        adoptable: true,
        adopted: false,
        requireBeforeWork: false,
      },
      {
        name: "release-checklist-with-a-very-long-untruncated-identifier",
        scope: "package",
        origin: "package",
        adoptable: false,
        adopted: false,
        requireBeforeWork: false,
      },
    ],
    adopted: ["team-workflow"],
    unmarkedAdoptable: ["lint-guide"],
    requireBeforeWork: ["team-workflow"],
  });

  it("formatSkillsCopyText returns fallback when skills data is null", () => {
    assert.equal(formatSkillsCopyText(null), "Skills data unavailable");
  });

  it("formatSkillsCopyText serializes skills payload as pretty JSON", () => {
    const sample = sampleSkillsPayload();
    const formatted = formatSkillsCopyText(sample);
    assert.deepEqual(JSON.parse(formatted), sample);
    assert.ok(formatted.includes("\n"));
  });

  it("passes activeCwd query parameter to /api/skills", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    const requestedUrls: string[] = [];

    globalThis.fetch = (async (url: string | URL) => {
      requestedUrls.push(String(url));
      return { ok: true, json: async () => sampleSkillsPayload() };
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(SkillsSection, { activeCwd: "/repo/demo" }));
      });
      assert.equal(requestedUrls[0], "/api/skills?cwd=%2Frepo%2Fdemo");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders collapsed by default with visible Copy button", async () => {
    const { container } = installReactDomShim();
    const copied = installClipboardSpy();
    const origFetch = globalThis.fetch;
    const payload = sampleSkillsPayload();

    globalThis.fetch = (async () => ({ ok: true, json: async () => payload })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(SkillsSection, { activeCwd: "/repo/demo" }));
      });

      const section = elements(container, "div").find((d) => d.getAttribute("data-section") === "skills-status");
      assert.ok(section, "expected data-section='skills-status' root");

      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.equal(toggle?.getAttribute("aria-expanded"), "false");
      assert.ok(toggle?.textContent.includes("Skills"));
      assert.ok(toggle?.textContent.includes("3 · 1 req"));

      assert.equal(
        elements(container, "div").find((d) => d.getAttribute("data-skills-details") === "true"),
        undefined,
      );

      const copyBtn = elements(container, "button").find((b) => b.getAttribute("title") === "Copy skills JSON");
      assert.ok(copyBtn, "expected visible Copy button on SkillsSection");
      await clickEl(copyBtn);
      assert.equal(copied.length, 1);
      assert.deepEqual(JSON.parse(copied[0]), payload);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("expands to render full untruncated skills list with require-before-work badges", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    const payload = sampleSkillsPayload();

    globalThis.fetch = (async () => ({ ok: true, json: async () => payload })) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(SkillsSection, { activeCwd: "/repo/demo" }));
      });

      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      await clickEl(toggle);

      const details = elements(container, "div").find((d) => d.getAttribute("data-skills-details") === "true");
      assert.ok(details, "expected expanded skills details");
      const text = details.textContent ?? "";
      assert.match(text, /Total:\s*3/);
      assert.match(text, /Adopted:\s*1/);
      assert.match(text, /Require before work:\s*1/);
      assert.ok(text.includes("team-workflow"));
      assert.ok(text.includes("lint-guide"));
      assert.ok(text.includes("release-checklist-with-a-very-long-untruncated-identifier"));

      const rbwBadges = elements(details, "span").filter((s) => s.getAttribute("data-badge") === "require-before-work");
      assert.equal(rbwBadges.length, 1);
      assert.equal(rbwBadges[0].textContent.trim(), "require-before-work");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("ignores stale out-of-order /api/skills responses after activeCwd changes", async () => {
    const { container } = installReactDomShim();
    const origFetch = globalThis.fetch;
    let resolveFirst!: (val: any) => void;
    let call = 0;

    globalThis.fetch = (async () => {
      call += 1;
      if (call === 1) {
        return await new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return {
        ok: true,
        json: async () => ({
          cwd: "/repo/new",
          total: 0,
          adoptedCount: 0,
          unmarkedAdoptableCount: 0,
          requireBeforeWorkCount: 0,
          loaded: [],
          adopted: [],
          unmarkedAdoptable: [],
          requireBeforeWork: [],
        }),
      };
    }) as any;

    try {
      const root = createRoot(container);
      mounted.push(root);
      await act(async () => {
        root.render(createElement(SkillsSection, { activeCwd: "/repo/old" }));
      });
      await act(async () => {
        root.render(createElement(SkillsSection, { activeCwd: "/repo/new" }));
      });
      await act(async () => {
        resolveFirst({
          ok: true,
          json: async () => ({
            cwd: "/repo/old",
            total: 9,
            adoptedCount: 0,
            unmarkedAdoptableCount: 9,
            requireBeforeWorkCount: 4,
            loaded: [
              {
                name: "stale-workflow",
                scope: "project",
                origin: "top-level",
                adoptable: true,
                adopted: false,
                requireBeforeWork: true,
              },
            ],
            adopted: [],
            unmarkedAdoptable: ["stale-workflow"],
            requireBeforeWork: ["stale-workflow"],
          }),
        });
      });

      const toggle = elements(container, "button").find((b) => b.getAttribute("aria-expanded") !== null);
      assert.ok(toggle);
      assert.ok(!toggle.textContent.includes("req"), "stale response must not overwrite badge");
      await clickEl(toggle);
      assert.ok(container.textContent.includes("No skills loaded"));
      assert.ok(!container.textContent.includes("stale-workflow"));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
