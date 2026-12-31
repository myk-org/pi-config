/** #1769 — session usage totals match the TUI footer; plan limits stay hidden from remote viewers (#2134). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTwoLineFooterFactory } from "../../../extensions/orchestrator/status-bar.js";
import {
  formatSessionCostTooltip,
  formatSessionCostUsd,
  normalizeSessionUsageTotals,
  scanSessionUsage,
} from "../../../extensions/shared/session-usage.ts";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import {
  sanitizeSessionForRemoteViewer,
} from "../../../scripts/pidash-session-state.ts";

function makeSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId: "sess-cost-1",
    pid: 1234,
    cwd: "/tmp/project",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: new Date().toISOString(),
    lastActivity: Date.now(),
    active: true,
    ...overrides,
  };
}

describe("shared scanSessionUsage & TUI footer parity (#1769)", () => {
  it("sums assistant, toolResult, compaction, branch_summary, and usage entries identically to TUI footer", () => {
    const entries = [
      {
        type: "message",
        message: {
          role: "assistant",
          usage: { input: 1000, output: 250, cacheRead: 4000, cacheWrite: 500, cost: { total: 1.25 } },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          usage: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } },
        },
      },
      {
        type: "compaction",
        usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.05 } },
      },
      {
        type: "branch_summary",
        usage: { input: 150, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
      },
      {
        type: "usage",
        kind: "subagent",
        usage: { input: 500, output: 120, cacheRead: 1000, cacheWrite: 100, cost: { total: 0.334 } },
      },
      null,
      { type: "usage", usage: { input: Number.NaN, cost: { total: Number.POSITIVE_INFINITY } } },
    ];

    const scanned = scanSessionUsage(entries);
    const { costBySource, ...totals } = scanned.usageTotals;
    assert.deepEqual(costBySource, { main: 1.25, tool: 0.1, compaction: 0.05 + 0.02, subagent: 0.334 });
    assert.match(
      formatSessionCostTooltip(totals.cost, normalizeSessionUsageTotals(scanned.usageTotals)),
      /\nMain model: \$1\.250\nAgents: \$0\.334\nTools: \$0\.100\nCompaction: \$0\.070$/,
    );
    assert.deepEqual(totals, {
      input: 2150,
      output: 560,
      cacheRead: 5000,
      cacheWrite: 600,
      cost: 1.25 + 0.1 + 0.05 + 0.02 + 0.334,
    });
    assert.equal(formatSessionCostUsd(scanned.usageTotals.cost), "$1.754");
    assert.equal(Math.round((scanned.latestCacheHitRate ?? 0) * 10) / 10, 72.7);

    // Verify exact TUI footer parity
    const footerFactory = createTwoLineFooterFactory(
      { getThinkingLevel: () => "medium" },
      {
        hasUI: true,
        mode: "tui",
        cwd: "/tmp/project",
        model: { id: "m", name: "Model", provider: "test", contextWindow: 200_000 },
        getContextUsage: () => ({ tokens: 5500, contextWindow: 200_000, percent: 2.75 }),
        sessionManager: {
          getCwd: () => "/tmp/project",
          getEntries: () => entries,
          getEntryCount: () => entries.length,
          getSessionId: () => "sid-1",
          getLeafId: () => "leaf-1",
        },
      },
    );
    const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t } as any;
    const footer = footerFactory(
      { requestRender() {}, terminal: { rows: 40, columns: 160 } } as any,
      theme,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => new Map(),
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      } as any,
    );
    try {
      const rendered = footer.render(160).join("\n");
      assert.ok(rendered.includes(formatSessionCostUsd(scanned.usageTotals.cost)), `Expected TUI footer to include $1.754, got:\n${rendered}`);
    } finally {
      footer.dispose();
    }
  });
});

describe("PiDash UI live session cost rendering (#1769)", () => {
  it("removes the Claude plan limits of a protected session for remote viewers (#2134)", () => {
    const session = makeSession({ supervisedPeer: true, planLimits: { plan: "claude", warning: false } });
    assert.equal("planLimits" in sanitizeSessionForRemoteViewer(session, "192.0.2.10", "127.0.0.1"), false);
    assert.equal("planLimits" in sanitizeSessionForRemoteViewer(session, "127.0.0.1", "127.0.0.1"), true);
  });
});
