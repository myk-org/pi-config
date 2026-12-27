import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiInputListener, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  buildContextFooterTooltip,
  clearAllSlotTooltips,
  createTwoLineFooterFactory,
  formatExtensionStatusLinesWithSpans,
  setSlotTooltip,
  SLOTS,
} from "../../../extensions/orchestrator/status-bar.js";
import {
  buildAsyncFooterTooltip,
  renderAsyncAgentResultMessage,
} from "../../../extensions/orchestrator/async-agents.js";
import { registerSubagentTool } from "../../../extensions/orchestrator/subagent-tool.js";
import { buildCronFooterTooltip, type CronTask } from "../../../extensions/orchestrator/cron.js";
import { buildWorktreeFooterTooltip } from "../../../extensions/orchestrator/status-line.js";
import { OverlayListDashboard } from "../../../extensions/orchestrator/overlay-dashboard.js";
import { buildTaskRowTooltip } from "../../../extensions/pitasks/tasks-ui.js";
import { renderTaskToolResult } from "../../../extensions/pitasks/task-tools.js";
import { buildComsPeerRowTooltip } from "../../../extensions/coms/coms-peers-ui.js";
import { buildAsyncJobRowTooltip } from "../../../extensions/orchestrator/async-status-ui.js";
import { buildSettingRowTooltip, SettingsOverlay } from "../../../extensions/orchestrator/settings-tui.js";
import {
  renderComsInboundMessage,
  renderComsPeerJoinedMessage,
  renderComsResponseMessage,
} from "../../../extensions/coms/coms-p2p.js";
import {
  attachTooltipTui,
  disposeTooltips,
  getTooltipController,
} from "../../../extensions/shared/tui-tooltip.js";
import type { Task } from "../../../extensions/pitasks/types.js";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.js";
import type { WorktreeEntry } from "../../../extensions/orchestrator/git-helpers.js";

const mockRenderOpts = (expanded: boolean) => ({
  expanded,
  outputPad: 1,
  keyText: () => "ctrl+o",
  keyHint: (_id: string, desc: string) => `ctrl+o ${desc}`,
});

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

interface RecordedOverlay {
  component: Component;
  options: OverlayOptions | undefined;
  hidden: boolean;
}

function createFakeTui(cols = 120, rows = 30) {
  const overlays: RecordedOverlay[] = [];
  const listeners = new Set<TuiInputListener>();
  const tui = {
    terminal: { columns: cols, rows },
    inputListeners: listeners,
    requestRender() {},
    addInputListener(fn: TuiInputListener) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    removeInputListener(fn: TuiInputListener) {
      listeners.delete(fn);
    },
    showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
      const rec: RecordedOverlay = { component, options, hidden: false };
      overlays.push(rec);
      return {
        hide() {
          rec.hidden = true;
        },
        setHidden(h: boolean) {
          rec.hidden = h;
        },
        isHidden() {
          return rec.hidden;
        },
        focus() {},
        unfocus() {},
        isFocused() {
          return false;
        },
        getBounds() {
          if (rec.hidden) return undefined;
          return {
            row: typeof options?.row === "number" ? options.row : 0,
            col: typeof options?.col === "number" ? options.col : 0,
            width: typeof options?.width === "number" ? options.width : 20,
            height: component.render(cols).length,
          };
        },
      };
    },
  } as unknown as TUI;

  const activeOverlays = () => overlays.filter((o) => !o.hidden);
  const latestOverlayText = () => {
    const active = activeOverlays();
    if (active.length === 0) return "";
    return active[active.length - 1].component.render(cols).join("\n");
  };

  return { tui, overlays, activeOverlays, latestOverlayText, listeners };
}

function mouse(overrides: Partial<TuiMouseEvent>): TuiMouseEvent {
  return {
    type: "move",
    button: "none",
    x: 0,
    y: 0,
    screenX: overrides.x ?? 0,
    screenY: overrides.y ?? 0,
    width: 120,
    height: 4,
    shift: false,
    alt: false,
    ctrl: false,
    ...overrides,
  };
}

describe("Part 1 — Footer status bar hover tooltips (async, crons, worktrees, ctx)", () => {
  afterEach(() => {
    clearAllSlotTooltips();
    disposeTooltips();
  });

  it("tracks exact rendered spans for async, crons, worktrees, and ctx and excludes coms/tasks/links", () => {
    const statuses = new Map<string, string>([
      [SLOTS.async, "⏳ 2 agents"],
      [SLOTS.crons, "⏰ 1 cron"],
      [SLOTS.worktrees, "⊞ 2 wt"],
      ["8-diff", "diff:37029"],
      ["9-pidash", "dash:38000"],
      [SLOTS.statuspage, "status:39000"],
      ["coms", "📡 3 peers"],
    ]);

    const { lines, spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "...");
    assert.equal(lines.length, 2);

    const asyncSpan = spans.find((s) => s.key === SLOTS.async);
    const cronSpan = spans.find((s) => s.key === SLOTS.crons);
    const wtSpan = spans.find((s) => s.key === SLOTS.worktrees);
    const comsSpan = spans.find((s) => s.key === "coms");
    const pidashSpan = spans.find((s) => s.key === "9-pidash");
    assert.ok(asyncSpan && cronSpan && wtSpan && comsSpan && pidashSpan);
    assert.equal(asyncSpan.lineIndex, 0);
    assert.equal(cronSpan.lineIndex, 0);
    assert.equal(wtSpan.lineIndex, 0);
    assert.equal(comsSpan.lineIndex, 1);
    assert.equal(pidashSpan.lineIndex, 1);

    // Wire providers for async, crons, worktrees
    setSlotTooltip("async", () =>
      buildAsyncFooterTooltip(
        [{ id: "j1", agent: "worker", name: "build-check", status: "running", startedAt: 1000, currentTool: "bash" }],
        [{ id: "s1", agent: "ts-expert", status: "running", startedAt: 2000, currentTool: "edit", mode: "sync" }],
        (ms) => `${Math.round(ms / 1000)}s`,
        undefined,
        15_000,
      ),
    );
    setSlotTooltip("cron", () =>
      buildCronFooterTooltip(
        [
          {
            id: "c1",
            scope: "project",
            cwd: "/repo",
            description: "PR watcher",
            task: "check PRs",
            intervalMs: 300_000,
            paused: false,
            leader: true,
            createdAt: 0,
            nextRun: 75_000,
            lastOutcome: "delivered",
          } as CronTask,
          {
            id: "c2",
            scope: "session",
            cwd: "/repo",
            description: "Nightly audit",
            task: "audit",
            atHour: 3,
            atMinute: 0,
            paused: true,
            createdAt: 0,
            lastOutcome: "noop",
          } as CronTask,
        ],
        15_000,
      ),
    );
    setSlotTooltip("worktree", () =>
      buildWorktreeFooterTooltip([
        { path: "/repo", head: "aaa1111", branch: "main", detached: false, bare: false, isMain: true, isCurrent: false, locked: false, prunable: false },
        {
          path: "/repo/.worktrees/feat-1",
          head: "bbb2222",
          branch: "feat/1614",
          detached: false,
          bare: false,
          isMain: false,
          isCurrent: true,
          locked: false,
          prunable: false,
          dirty: { modified: 2, added: 1, deleted: 0, untracked: 4 },
        } as WorktreeEntry,
      ]),
    );

    // Explicitly excluded slots are rejected by setSlotTooltip
    setSlotTooltip("coms" as any, () => ({ title: "NO", lines: ["NO"] }));
    setSlotTooltip("tasks" as any, () => ({ title: "NO", lines: ["NO"] }));

    const fake = createFakeTui(120, 30);
    const footerData = {
      getGitBranch: () => "feat/1614",
      getExtensionStatuses: () => statuses,
      getAvailableProviderCount: () => 1,
      onBranchChange: () => () => {},
    };
    const fakeCtx = {
      hasUI: true,
      mode: "tui",
      cwd: "/repo",
      model: { id: "gemini-4-neon", provider: "google", contextWindow: 1_000_000, reasoning: false },
      getContextUsage: () => ({ tokens: 540_000, contextWindow: 1_000_000, percent: 54.0 }),
      sessionManager: {
        getSessionId: () => "sess-1",
        getLeafId: () => "leaf-1",
        getEntryCount: () => 1,
        getCwd: () => "/repo",
        getSessionName: () => undefined,
        getEntries: () => [
          {
            type: "message",
            message: {
              role: "assistant",
              usage: { input: 10_000, output: 2_500, cacheRead: 80_000, cacheWrite: 10_000, cost: { total: 0.145 } },
            },
          },
        ],
      },
    };
    const fakePi = {
      getSettings: () => ({ compaction: { enabled: true, reserveTokens: 16_384 } }),
      getThinkingLevel: () => "high",
    };

    const factory = createTwoLineFooterFactory(fakePi as any, fakeCtx);
    const footer = factory(fake.tui, mockTheme, footerData as any);
    const rendered = footer.render(120);
    assert.equal(rendered.length, 4);

    // 1. Hover `async` slot on Line 1 of statuses (y = 2)
    const asyncHit = footer.handleMouse?.(mouse({ x: asyncSpan.startCol + 1, y: 2, screenX: asyncSpan.startCol + 1, screenY: 28 }));
    assert.equal(asyncHit?.handled, true);
    const asyncText = fake.latestOverlayText();
    assert.ok(asyncText.includes("build-check"));
    assert.ok(asyncText.includes("ts-expert"));
    assert.ok(asyncText.includes("[sync]"));
    assert.ok(asyncText.includes("bash"));

    // 2. Hover `crons` slot on y = 2
    footer.handleMouse?.(mouse({ x: cronSpan.startCol + 1, y: 2, screenX: cronSpan.startCol + 1, screenY: 28 }));
    const cronText = fake.latestOverlayText();
    assert.ok(cronText.includes("PR watcher"));
    assert.ok(cronText.includes("delivered"));
    assert.ok(cronText.includes("paused"));
    assert.ok(cronText.includes("in 1m"));

    // 3. Hover `worktrees` slot on y = 2
    footer.handleMouse?.(mouse({ x: wtSpan.startCol + 1, y: 2, screenX: wtSpan.startCol + 1, screenY: 28 }));
    const wtText = fake.latestOverlayText();
    assert.ok(wtText.includes("feat/1614"));
    assert.ok(wtText.includes("+3M"));
    assert.ok(wtText.includes("?4U"));
    assert.ok(!wtText.includes("main")); // main checkout excluded

    // 4. Hover `ctx` span on Line B (y = 1)
    const ctxIdx = rendered[1].indexOf("54.0%/1.0M");
    assert.ok(ctxIdx >= 0, `expected 54.0%/1.0M in Line B: ${rendered[1]}`);
    footer.handleMouse?.(mouse({ x: ctxIdx + 2, y: 1, screenX: ctxIdx + 2, screenY: 27 }));
    const ctxText = fake.latestOverlayText();
    assert.ok(ctxText.includes("54.0%"));
    assert.ok(ctxText.includes("↑10k"));
    assert.ok(ctxText.includes("↓2.5k"));
    assert.ok(ctxText.includes("R80k"));
    assert.ok(ctxText.includes("W10k"));
    assert.ok(ctxText.includes("80.0%"));
    assert.ok(ctxText.includes("$0.145"));
    assert.ok(ctxText.includes("20.0%"));

    // 5. Hover excluded slots (`coms` and `9-pidash` on y = 3): dismisses hover tooltip & shows nothing
    const comsHit = footer.handleMouse?.(mouse({ x: comsSpan.startCol + 1, y: 3, screenX: comsSpan.startCol + 1, screenY: 29 }));
    assert.equal(comsHit, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    const pidashHit = footer.handleMouse?.(mouse({ x: pidashSpan.startCol + 1, y: 3, screenX: pidashSpan.startCol + 1, screenY: 29 }));
    assert.equal(pidashHit, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    // 6. Click-pin works on ctx and dispose cleans up everything
    footer.handleMouse?.(mouse({ type: "click", button: "left", x: ctxIdx + 2, y: 1, screenX: ctxIdx + 2, screenY: 27 }));
    assert.equal(getTooltipController().getActiveState()?.pinned, true);

    footer.dispose();
    assert.equal(fake.activeOverlays().length, 0);
    assert.equal(fake.listeners.size, 0);
  });

  it("formats buildContextFooterTooltip cleanly when auto-compact is disabled and subscription auth is active", () => {
    const content = buildContextFooterTooltip({
      usageTotals: { input: 500, output: 1200, cacheRead: 0, cacheWrite: 0, cost: 0 },
      latestCacheHitRate: undefined,
      contextTokens: 1700,
      contextWindow: 200_000,
      contextPercent: 0.85,
      usingSubscription: true,
      autoCompactEnabled: false,
    });
    const joined = content.lines.join("\n");
    assert.ok(joined.includes("(subscription)"));
    assert.ok(joined.includes("Compact: disabled"));
  });

  it("splits the cost by source, the highest first, when more than the main model was used", () => {
    const lines = (costBySource: Record<string, number>) => buildContextFooterTooltip({
      usageTotals: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 6.43, costBySource },
      latestCacheHitRate: undefined, contextTokens: 1, contextWindow: 200_000, contextPercent: 1, usingSubscription: false, autoCompactEnabled: false,
    }).lines;
    const split = lines({ subagent: 0, main: 5.84, decision: 0.04, compaction: 0.55 });
    assert.deepEqual(split.slice(3, 7), ["  Main model  $5.840", "  Compaction  $0.550", "  Decisions   $0.040", "  Agents      $0.000"]);
    assert.equal(lines({ main: 6.43 }).length, split.length - 4);
  });

  it("counts waiting-for-leader project crons separately from active crons in title", () => {
    const tip = buildCronFooterTooltip([
      {
        id: "c-wait",
        scope: "project",
        cwd: "/repo",
        description: "Follower cron",
        task: "check",
        intervalMs: 60_000,
        paused: false,
        leader: false,
        createdAt: 0,
      } as CronTask,
    ]);
    assert.equal(tip.title, "Crons (1 waiting)");
    assert.ok(!tip.title.includes("active"));
  });
});

describe("Part 2 — Hover tooltips across ALL 4 fullscreen overlays", () => {
  afterEach(() => {
    disposeTooltips();
  });

  it("1. /tasks overlay: hovering a task row previews full subject, description, blockers, owner, and completionNote", () => {
    const fake = createFakeTui(100, 24);
    const nowMs = Date.now();
    const nowIso = "2026-11-30T10:00:00.000Z";
    const blocker: Task = {
      id: "1",
      subject: "Prepare API schema",
      description: "Define OpenAPI spec",
      status: "in_progress",
      assignee: "llm",
      owner: "api-worker",
      blocks: ["2"],
      blockedBy: [],
      metadata: {},
      createdBy: { type: "local", origin: "user", session: "s1", project: "p1" },
      createdAt: nowMs,
      updatedAt: nowMs,
      statusHistory: { pending_at: nowIso, in_progress_at: nowIso, completed_at: null, deleted_at: null },
    };
    const task: Task = {
      id: "2",
      subject: "Implement full tooltip preview across all four overlays without truncation",
      description: "Detailed acceptance criteria:\n- hover shows full description\n- shows blockers & note",
      status: "completed",
      assignee: "user",
      owner: "maintainer",
      blocks: [],
      blockedBy: ["1"],
      completedBy: "user",
      completionNote: "Verified live in interactive terminal",
      metadata: {},
      createdBy: { type: "local", origin: "user", session: "s1", project: "p1" },
      createdAt: nowMs,
      updatedAt: nowMs,
      statusHistory: { pending_at: nowIso, in_progress_at: nowIso, completed_at: nowIso, deleted_at: null },
    };
    const byId = new Map<string, Task>([
      ["1", blocker],
      ["2", task],
    ]);

    const dash = new OverlayListDashboard<string, Task>(
      fake.tui,
      mockTheme,
      { matches: () => false } as any,
      {
        title: "Tasks",
        summary: () => "tasks",
        listItems: () => [blocker, task],
        rowParts: (t) => ({ glyph: "●", title: t.subject, idLabel: "", rightParts: [] }),
        rowTooltip: (t, theme) => buildTaskRowTooltip(t, (id) => byId.get(id), theme),
      },
      { index: 0, id: "1" },
      () => {},
    );

    dash.render(100);
    // Row 0 is at y = 1, row 1 (`task`) at y = 2
    const hit = dash.handleMouse(mouse({ x: 10, y: 2, screenX: 10, screenY: 2, width: 100, height: 24 }));
    assert.equal(hit?.handled, true);
    const text = fake.latestOverlayText();
    assert.ok(text.includes("Implement full tooltip preview"));
    assert.ok(text.includes("Detailed acceptance criteria"));
    assert.ok(text.includes("#1"));
    assert.match(text, /For +you/);
    assert.ok(text.includes("Verified live in interactive terminal"));

    // Completed dependencies are NOT shown as active blockers
    const resolvedTask: Task = {
      ...task,
      id: "3",
      blockedBy: ["2"], // task #2 is completed
    };
    const resolvedById = new Map<string, Task>([...byId, ["3", resolvedTask]]);
    const resolvedTip = buildTaskRowTooltip(resolvedTask, (id) => resolvedById.get(id), mockTheme);
    assert.ok(!resolvedTip.lines.join("\n").includes("Waits for"));

    // Hovering header (y = 0) dismisses hover tooltip
    dash.handleMouse(mouse({ x: 10, y: 0, screenX: 10, screenY: 0, width: 100, height: 24 }));
    assert.equal(fake.activeOverlays().length, 0);

    dash.dispose();
  });

  it("2. /coms overlay: hovering a peer row previews full purpose, cwd, container name, queue depth, context %, and PID", () => {
    const fake = createFakeTui(100, 24);
    const peer: RegistryRow & { id: string } = {
      id: "proj:peer-1614",
      name: "peer-1614",
      project: "pi-config",
      cwd: "/workspace/feat-1614",
      purpose: "Implement unified TUI hover tooltips across footer, overlays, and collapsed chat cards",
      endpoint: "/tmp/peer.sock",
      pid: 4242,
      hostPid: 9876,
      sandbox: "podman",
      container: "pi-peer-pi-config-1614",
      queueDepth: 3,
      contextUsedPct: 47.6,
      busy: true,
      startedAt: "2026-11-30T10:00:00.000Z",
      heartbeatAt: "2026-11-30T10:05:00.000Z",
      workload: { tasks: 4, crons: 0, agents: 1 },
    };

    const dash = new OverlayListDashboard(
      fake.tui,
      mockTheme,
      { matches: () => false } as any,
      {
        title: "Coms peers",
        summary: () => "peers",
        listItems: () => [peer],
        rowParts: (r) => ({ glyph: "◆", title: r.name, idLabel: r.project, rightParts: [] }),
        rowTooltip: (r, theme) => buildComsPeerRowTooltip(r, () => 4, theme),
      },
      { index: 0, id: peer.id },
      () => {},
    );

    dash.render(100);
    dash.handleMouse(mouse({ x: 12, y: 1, screenX: 12, screenY: 1, width: 100, height: 24 }));
    const text = fake.latestOverlayText();
    assert.ok(text.includes("peer-1614"));
    assert.ok(text.includes("Implement unified TUI hover tooltips"));
    assert.ok(text.includes("/workspace/feat-1614"));
    assert.ok(text.includes("pi-peer-pi-config-1614"));
    assert.ok(text.includes("3 messages"));
    assert.ok(text.includes("48% used"));
    assert.ok(text.includes("9876"));

    dash.dispose();
  });

  it("3. /async overlay: hovering a job row previews full name, task prompt snippet, elapsed, current tool, and status", () => {
    const fake = createFakeTui(100, 24);
    const job = {
      id: "job-12345678",
      agent: "ts-expert",
      name: "typecheck-and-tooltip-audit",
      task: "Run full TypeScript audit across extensions and verify tooltip bounds",
      status: "running",
      startedAt: Date.now() - 42_000,
      model: "google/gemini-4-neon",
      currentTool: "bash",
      mode: "async" as const,
    };

    const dash = new OverlayListDashboard(
      fake.tui,
      mockTheme,
      { matches: () => false } as any,
      {
        title: "Async agents",
        summary: () => "jobs",
        listItems: () => [job],
        rowParts: (j) => ({ glyph: "■", title: j.name, idLabel: j.id, rightParts: [] }),
        rowTooltip: (j, theme) => buildAsyncJobRowTooltip(j, (ms) => `${Math.round(ms / 1000)}s`, theme),
      },
      { index: 0, id: job.id },
      () => {},
    );

    dash.render(100);
    dash.handleMouse(mouse({ x: 15, y: 1, screenX: 15, screenY: 1, width: 100, height: 24 }));
    const text = fake.latestOverlayText();
    assert.ok(text.includes("typecheck-and-tooltip-audit"));
    assert.ok(text.includes("Run full TypeScript audit"));
    assert.ok(text.includes("bash"));
    assert.ok(text.includes("running"));
    assert.ok(text.includes("42s") || text.includes("43s"));

    dash.dispose();
  });

  it("4. /pi-config-settings overlay: hovering a setting row previews description, env var, and full env/project/global/default breakdown", () => {
    initTheme("dark", false);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-settings-tooltip-"));
    try {
      const fake = createFakeTui(120, 30);
      const overlay = new SettingsOverlay(
        fake.tui,
        mockTheme,
        tmpDir,
        undefined,
        "project",
        () => {},
        () => {},
      );
      overlay.render(120);

      // Right pane starts after left border (1) + sidebarWidth (24) + divider (1) = col 26.
      // First setting row sits at y = 2 (body start) + 2 (search bar + divider) = y = 4.
      const hit = overlay.handleMouse(mouse({ x: 35, y: 4, screenX: 35, screenY: 4, width: 120, height: 30 }));
      assert.equal(hit?.handled, true);
      const text = fake.latestOverlayText();
      assert.ok(text.includes("Env var:"));
      assert.ok(text.includes("project:"));
      assert.ok(text.includes("global:"));
      assert.ok(text.includes("default:"));

      // Direct unit test of buildSettingRowTooltip verifying scope values + secret masking
      const tip = buildSettingRowTooltip("dco", tmpDir, mockTheme, {
        snapshot: {
          project: { dco: true },
          global: { dco: false },
        },
      });
      assert.ok(tip);
      const tipText = tip.lines.join("\n");
      assert.ok(tipText.includes("PI_DCO"));
      assert.ok(tipText.includes("project: true"));
      assert.ok(tipText.includes("global:  false"));
      assert.ok(tipText.includes("← active"));

      const globalOnlyTip = buildSettingRowTooltip("coms_peer_sandbox", tmpDir, mockTheme, {
        snapshot: {
          project: { coms_peer_sandbox: "podman" },
          global: { coms_peer_sandbox: "off" },
        },
      });
      assert.ok(globalOnlyTip);
      assert.ok(globalOnlyTip.title.includes("(global only)"));
      assert.ok(globalOnlyTip.lines.join("\n").includes("(n/a — global-only)"));
      assert.ok(globalOnlyTip.lines.join("\n").includes("global:  off"));

      // Global editScope marks global active when non-default, never a project override
      const globalScopeTip = buildSettingRowTooltip("dco", tmpDir, mockTheme, {
        editScope: "global",
        snapshot: {
          project: { dco: false },
          global: { dco: true },
        },
      });
      assert.ok(globalScopeTip);
      const gsLines = globalScopeTip.lines;
      assert.ok(gsLines.some((l) => l.includes("global:") && l.includes("← active")));
      assert.ok(!gsLines.some((l) => l.includes("project:") && l.includes("← active")));

      // Global editScope marks default active when global value equals schema default
      const globalDefaultTip = buildSettingRowTooltip("dco", tmpDir, mockTheme, {
        editScope: "global",
        snapshot: {
          project: { dco: true },
          global: { dco: false },
        },
      });
      assert.ok(globalDefaultTip);
      const gdLines = globalDefaultTip.lines;
      assert.ok(gdLines.some((l) => l.includes("default:") && l.includes("← active")));
      assert.ok(!gdLines.some((l) => l.includes("project:") && l.includes("← active")));

      overlay.dispose();
      assert.equal(fake.activeOverlays().length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Part 3 — Collapsed ctrl+o chat card hover previews", () => {
  afterEach(() => {
    disposeTooltips();
  });

  it("shows bounded hover preview for collapsed async-agent-result and suppresses when expanded", () => {
    const fake = createFakeTui(100, 30);
    attachTooltipTui(fake.tui, mockTheme);

    const msg = {
      role: "custom" as const,
      customType: "async-agent-result",
      content: "Line 1: build succeeded\nLine 2: 42 tests passed\nLine 3: zero warnings",
      display: true,
      timestamp: Date.now(),
      details: {
        agent: "worker",
        displayName: "verify-suite",
        status: "complete" as const,
        durationMs: 12_000,
        summaryLine: "42 tests passed",
      },
    };

    const collapsed = renderAsyncAgentResultMessage(msg, mockRenderOpts(false), mockTheme);
    collapsed.handleMouse?.(mouse({ x: 5, y: 0, screenX: 5, screenY: 15, width: 90, height: 1 }));
    assert.equal(fake.activeOverlays().length, 1);
    const preview = fake.latestOverlayText();
    assert.ok(preview.includes("verify-suite"));
    assert.ok(preview.includes("Line 2: 42 tests passed"));

    // Expanded card suppresses hover preview
    disposeTooltips();
    attachTooltipTui(fake.tui, mockTheme);
    const expanded = renderAsyncAgentResultMessage(msg, mockRenderOpts(true), mockTheme);
    expanded.handleMouse?.(mouse({ x: 5, y: 0, screenX: 5, screenY: 15, width: 90, height: 5 }));
    assert.equal(fake.activeOverlays().length, 0);
  });

  it("shows bounded hover preview for collapsed COMS custom messages and suppresses when expanded", () => {
    const fake = createFakeTui(100, 30);
    attachTooltipTui(fake.tui, mockTheme);

    const respMsg = {
      role: "custom" as const,
      customType: "coms-response",
      content: "Full COMS response body\nSecond detail line from peer-alpha",
      display: true,
      timestamp: Date.now(),
      details: {
        header: "coms response from peer-alpha",
        sender: "peer-alpha",
        target: "peer-alpha",
        msg_id: "m1",
        error: null,
        queued_msg_ids: [],
        queuedMsgIds: [],
        summaryLine: "Full COMS response body",
      },
    };

    const collapsedResp = renderComsResponseMessage(respMsg, mockRenderOpts(false), mockTheme);
    collapsedResp.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 12, width: 80, height: 1 }));
    assert.ok(fake.latestOverlayText().includes("Second detail line from peer-alpha"));

    const inboundMsg = {
      role: "custom" as const,
      customType: "coms-inbound",
      content: "[from peer-beta @ /repo] Please check PR #1614\nExtra context line",
      display: true,
      timestamp: Date.now(),
      details: {
        header: "from peer-beta",
        sender: "peer-beta",
        target: "peer-1614",
        msg_id: "m2",
        summaryLine: "Please check PR #1614",
      },
    };
    const collapsedIn = renderComsInboundMessage(inboundMsg, mockRenderOpts(false), mockTheme);
    collapsedIn.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 13, width: 80, height: 1 }));
    assert.ok(fake.latestOverlayText().includes("Extra context line"));

    const joinMsg = {
      role: "custom" as const,
      customType: "coms-peer-joined",
      content: "📡 Peer joined: peer-gamma (gemini-4-neon)",
      display: true,
      timestamp: Date.now(),
      details: { peer: "peer-gamma" },
    };
    const collapsedJoin = renderComsPeerJoinedMessage(joinMsg, mockRenderOpts(false), mockTheme);
    collapsedJoin.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 14, width: 80, height: 1 }));
    assert.ok(fake.latestOverlayText().includes("gemini-4-neon"));

    // Expanded COMS response suppresses hover tooltip
    disposeTooltips();
    attachTooltipTui(fake.tui, mockTheme);
    const expandedResp = renderComsResponseMessage(respMsg, mockRenderOpts(true), mockTheme);
    expandedResp.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 12, width: 80, height: 4 }));
    assert.equal(fake.activeOverlays().length, 0);
  });

  it("shows bounded hover preview for collapsed Task* tool results and suppresses when expanded", () => {
    const fake = createFakeTui(100, 30);
    attachTooltipTui(fake.tui, mockTheme);

    const result = {
      content: [
        {
          type: "text",
          text: "#1 [completed] [llm] Core primitive\n#2 [in_progress] [llm] Overlays\n#3 [pending] [llm] Chat cards",
        },
      ],
    };

    const collapsed = renderTaskToolResult("TaskList", result, { expanded: false }, mockTheme);
    const lines = collapsed.render(80);
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("(+2 more lines)"));

    collapsed.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 10, width: 80, height: 1 }));
    assert.ok(fake.latestOverlayText().includes("#3 [pending] [llm] Chat cards"));

    // Left-click dismisses hover tooltip and returns undefined so Pi's MouseRegion expands the card
    const clickRes = collapsed.handleMouse?.(mouse({ type: "click", button: "left", x: 4, y: 0, screenX: 4, screenY: 10, width: 80, height: 1 }));
    assert.equal(clickRes, undefined);
    assert.equal(fake.activeOverlays().length, 0);

    // Expanded result suppresses hover preview
    const expanded = renderTaskToolResult("TaskList", result, { expanded: true }, mockTheme);
    expanded.handleMouse?.(mouse({ x: 4, y: 0, screenX: 4, screenY: 10, width: 80, height: 3 }));
    assert.equal(fake.activeOverlays().length, 0);
  });

  it("shows bounded hover preview for collapsed subagent tool result and suppresses when expanded", () => {
    initTheme("dark", false);
    const fake = createFakeTui(100, 30);
    attachTooltipTui(fake.tui, mockTheme);

    let subagentTool: any;
    const fakePi = {
      registerTool(def: any) {
        if (def.name === "subagent") subagentTool = def;
      },
      on() {},
      events: { on() {}, emit() {} },
    };
    registerSubagentTool(fakePi as any, () => ({ id: "x" }), () => ({ killed: [], errors: [] }));
    assert.ok(subagentTool?.renderResult);

    const toolResult = {
      content: [{ type: "text", text: "Subagent full answer line 1\nLine 2 detailed findings" }],
      details: {
        mode: "single",
        agentScope: "both",
        projectAgentsDir: null,
        results: [
          {
            agent: "ts-expert",
            agentSource: "user",
            task: "Audit tooltip controller",
            exitCode: 0,
            messages: [
              {
                role: "assistant",
                content: [{ type: "text", text: "Subagent full answer line 1\nLine 2 detailed findings" }],
              },
            ],
            stderr: "",
            usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.001, contextTokens: 150, turns: 1 },
            durationMs: 1500,
          },
        ],
      },
    };

    const collapsed = subagentTool.renderResult(toolResult, { expanded: false }, mockTheme, { state: {} });
    collapsed.handleMouse?.(mouse({ x: 5, y: 0, screenX: 5, screenY: 12, width: 80, height: 2 }));
    assert.equal(fake.activeOverlays().length, 1);
    const text = fake.latestOverlayText();
    assert.ok(text.includes("ts-expert"));
    assert.ok(text.includes("Line 2 detailed findings"));

    // Expanded suppresses hover preview
    disposeTooltips();
    attachTooltipTui(fake.tui, mockTheme);
    const expanded = subagentTool.renderResult(toolResult, { expanded: true }, mockTheme, { state: {} });
    expanded.handleMouse?.(mouse({ x: 5, y: 0, screenX: 5, screenY: 12, width: 80, height: 4 }));
    assert.equal(fake.activeOverlays().length, 0);
  });

  it("shows agents that still run as running, and a time only when all ended", () => {
    let tool: any;
    registerSubagentTool({ on() {}, registerTool: (t: any) => { tool = t; }, events: { on() {}, emit() {} } } as any, () => ({ id: "x" }), () => ({ killed: [], errors: [] }));
    const run = (exitCode: number, step?: number) => ({ agent: "scout", agentSource: "user", task: "look", exitCode, step, messages: [], stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } });
    const draw = (mode: string, codes: number[], isPartial: boolean, expanded = false) =>
      tool.renderResult({ content: [], details: { mode, results: codes.map((code, i) => run(code, i + 1)) } }, { expanded, isPartial }, mockTheme, { state: {} })
        .render(100).join("\n");
    for (const [mode, codes] of [["single", [-1]], ["parallel", [0, -1]], ["chain", [0, -1]]] as const) {
      for (const expanded of [false, true]) {
        const text = draw(mode, [...codes], true, expanded);
        assert.match(text.split("\n")[0], /^\s*⏳/, `${mode} ${text}`);
        assert.match(text, /\(running\.\.\.\)/);
      }
    }
    assert.match(draw("parallel", [0, 0], false), /^\s*\[\d\d:\d\d\] ✓ parallel 2\/2 tasks/);
  });
});
