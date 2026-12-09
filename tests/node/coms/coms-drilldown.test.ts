/**
 * #1084 — peer drilldown rows, render-boundary sanitization, row identity, and Esc navigation.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { backTarget, buildDrilldownRows, buildPeerInfoRow, itemIdLabel, sectionCountLabel, sectionEnterMode } from "../../../extensions/coms/coms-drilldown.js";
import type { DescribeResult } from "../../../extensions/coms/coms-describe.js";
import { formatTaskRowLine } from "../../../extensions/pitasks/tasks-view.js";

function answered(partial: { agents?: any[]; tasks?: any[]; crons?: any[]; truncated?: { agents?: number; tasks?: number; crons?: number } }): DescribeResult {
  return {
    ok: true,
    detail: {
      agents: (partial.agents ?? []).map((a) => ({ id: "", name: "", state: "", elapsed: "", purpose: "", ...a })),
      tasks: (partial.tasks ?? []).map((t) => ({ blockedBy: [], ...t })),
      crons: (partial.crons ?? []).map((c) => ({ id: "", schedule: "", next: "", description: "", ...c })),
    } as any,
    truncated: partial.truncated ?? {},
  };
}

describe("coms drilldown projection, sanitization, identity & navigation (#1084)", () => {
  it("orders non-empty sections, reuses task formatter, shows truncation, and reports failure reasons", () => {
    const rows = buildDrilldownRows(answered({
      agents: [{ id: "a1", name: "echo", state: "running", elapsed: "3s", purpose: "fix" }],
      tasks: [{ id: "3", status: "in_progress", subject: "ship it", blockedBy: ["9"], owner: "py", description: "why" }],
      crons: [{ id: "c1", schedule: "every 24h", next: "in 24h", description: "audit" }],
      truncated: { tasks: 49 },
    }));
    assert.deepEqual(rows.map((r) => [r.section, r.label]), [["agents", "async agents (1)"], ["tasks", "tasks (1)"], ["crons", "crons (1)"]]);
    assert.equal(rows[0].items[0].row, "echo (a1)  running  3s  fix");
    assert.equal(rows[1].items[0].row, formatTaskRowLine({ id: "3", status: "in_progress", subject: "ship it", blockedBy: ["9"] }));
    assert.match(rows[1].items[1].row, /49 more/);
    assert.equal(rows[2].items[0].row, "c1  every 24h  in 24h  audit");

    const empty = buildDrilldownRows(answered({}));
    assert.equal(empty.length, 1);
    assert.match(empty[0].label, /none active/);

    for (const [reason, re] of [["not-reported", /not reported/], ["timeout", /no reply/], ["malformed", /malformed/], ["oversize", /too large/]] as const) {
      assert.match(buildDrilldownRows({ ok: false, reason })[0].label, re);
    }
    const peerErr = buildDrilldownRows({ ok: false, reason: "peer-error", code: "\u001b[2Jboom" })[0].label;
    assert.equal(/\u001b/.test(peerErr), false);
    assert.match(peerErr, /boom/);
  });

  it("sanitizes peer fields, preserves distinct long/duplicate ids, and maps peer info & labels", () => {
    const long = "task-id-that-is-far-longer-than-forty-characters-";
    const rows = buildDrilldownRows(answered({
      agents: [{ id: "a1", name: "e", state: "\u001b[2Jrunning", elapsed: "1s", purpose: "hi\u0007" }],
      tasks: [{ id: `${long}a`, status: "pending", subject: "first" }, { id: `${long}b`, status: "pending", subject: "second" }],
      crons: [{ id: "dup", schedule: "every 1h", next: "in 1h", description: "one" }, { id: "dup", schedule: "every 2h", next: "in 2h", description: "two" }],
    }));
    assert.equal(/\u001b|\u0007/.test(JSON.stringify(rows)), false);
    assert.notEqual(rows[1].items[0].id, rows[1].items[1].id);
    assert.notEqual(rows[2].items[0].id, rows[2].items[1].id);
    assert.equal(itemIdLabel(rows[2].items[0]), "dup");

    const info = buildPeerInfoRow({ name: "\u001b[2Jworker", project: "repo", cwd: "/tmp/\u0007x", busy: true, queueDepth: 2, contextUsedPct: 18.6, origin: "slash", workload: { agents: 2, tasks: 3, crons: 1 }, heartbeatAgeSeconds: 4 });
    assert.equal(/[\u001b\u0007]/.test(JSON.stringify(info)), false);
    const pairs = new Map(info.items[0].detail);
    assert.equal(pairs.get("Workload"), "⏳2 ☰3 ⏰1");
    assert.equal(itemIdLabel(info.items[0]), "");
    assert.equal(new Map(buildPeerInfoRow({ name: "n", project: "p", busy: false, workload: { agents: 0, tasks: 0, crons: 0 } }).items[0].detail).get("Workload"), "none active");
    assert.equal(new Map(buildPeerInfoRow({ name: "n", project: "p", busy: false }).items[0].detail).get("Workload"), "unknown");

    assert.equal(sectionCountLabel([info]), "");
    assert.equal(sectionCountLabel([info, ...rows]), "3 sections");
    assert.equal(sectionEnterMode(info.items), "detail");
    assert.equal(sectionEnterMode(rows[1].items), "list");
    assert.deepEqual(backTarget({ level: "items", peer: "w", section: "tasks" }), { level: "sections", peer: "w" });
    assert.deepEqual(backTarget({ level: "sections", peer: "w" }), { level: "peers" });
    assert.equal(backTarget({ level: "peers" }), null);
  });
});
