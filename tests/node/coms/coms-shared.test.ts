import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { deadPeerCardIds } from "../../../extensions/coms/coms-shared.js";
import {
  activationVerified,
  buildPeerSpawn,
  describePeerOrigin,
  filterRegistry,
  formatPeerDetailLines,
  formatPeerTable,
  isFreshHeartbeat,
  pickSupervisionRecord,
  planActiveClaim,
  planPeerKills,
  projectProblem,
  resolveKillScope,
  resolvePeerScope,
  selectKillTargets,
  supervisedPeerKeys,
  type RegistryRow,
} from "../../../extensions/coms/coms-peers.js";

const row = (over: Partial<RegistryRow> = {}): RegistryRow => ({
  project: "proj-a", name: "peer1", pid: 100, cwd: "/w", purpose: "p", endpoint: "/sock",
  busy: false, queueDepth: null, contextUsedPct: null, startedAt: null, heartbeatAt: null, ...over,
});

describe("coms-shared & coms-peers pure helpers", () => {
  it("drops dead socket cards, validates heartbeats/activation/claims, and resolves peer & kill scopes", () => {
    const cards = new Map<string, { endpoint?: string | null; name?: string }>([
      ["alive", { endpoint: "/tmp/alive.sock", name: "a" }],
      ["dead", { endpoint: "/tmp/dead.sock", name: "d" }],
      ["none", { name: "u" }],
    ]);
    assert.deepEqual(deadPeerCardIds(cards, (p) => p === "/tmp/alive.sock"), ["dead"]);
    assert.deepEqual(deadPeerCardIds(cards, () => false, "win32"), []);

    const now = Date.parse("2026-11-09T14:00:00.000Z");
    assert.equal(isFreshHeartbeat("2026-11-09T13:59:30.000Z", now), true);
    assert.equal(isFreshHeartbeat("2026-11-09T13:50:00.000Z", now), false);
    assert.equal(isFreshHeartbeat(null, now), false);
    assert.equal(isFreshHeartbeat("not-a-date", now), false);

    assert.equal(activationVerified(null, "linux", () => true), false);
    assert.equal(activationVerified({ endpoint: "/s" }, "linux", () => false), false);
    assert.equal(activationVerified({ endpoint: "/s" }, "linux", () => true), true);
    assert.equal(activationVerified({ endpoint: "\\.\pipe\coms" }, "win32", () => false), true);
    assert.equal(planActiveClaim({ endpoint: "/s" }, "linux", () => true).action, "reuse");
    assert.equal(planActiveClaim({ endpoint: "/gone" }, "linux", () => false).action, "restart");

    assert.deepEqual(resolvePeerScope(undefined, "own"), { project: "own", everyProject: false });
    assert.deepEqual(resolvePeerScope("*", "own"), { project: null, everyProject: true });
    assert.deepEqual(resolvePeerScope("all", "own"), { project: null, everyProject: true });
    assert.deepEqual(resolveKillScope({ all: true }, "own"), { all: true, project: "own" });
    assert.deepEqual(resolveKillScope({ all: true, project: "*" }, "own"), { all: true, project: "*" });
    assert.match(resolveKillScope({ all: true }, "").refused ?? "", /cannot tell which project/);
    assert.deepEqual(resolveKillScope({ name: "builder" }, "own"), { name: "builder", project: undefined });
  });

  it("filters/sanitizes render output while keeping raw wire identity for lookup & targeting", () => {
    const raw = "peer\u0007one\x1b[2J";
    const rows = [row({ name: raw }), row({ project: "proj-b", name: "peer2" })];
    assert.equal(filterRegistry(rows).length, 2);
    assert.deepEqual(filterRegistry(rows, { project: "proj-b" }).map((r) => r.name), ["peer2"]);
    assert.deepEqual(filterRegistry(rows, { name: raw }).map((r) => r.name), [raw]);

    const table = formatPeerTable([row({ name: raw, busy: true, queueDepth: 2, contextUsedPct: 41 })]);
    assert.equal(table.includes("\u0007") || table.includes("\x1b"), false);
    assert.match(table, /● peerone · proj-a \(busy queue:2 ctx:41% pid:100 💻\)/);
    assert.deepEqual(selectKillTargets(rows, { name: raw }, () => true).targets.map((r) => r.name), [raw]);
    assert.deepEqual(selectKillTargets(rows, { name: "peerone" }, () => true).missing, ["peerone"]);

    const pane = formatPeerDetailLines(row({ cwd: `/w\u0007/${"x".repeat(400)}`, endpoint: `/s\x1b[2J/${"y".repeat(400)}` })).join("\n");
    assert.equal(pane.includes("\u0007") || pane.includes("\x1b"), false);
    assert.ok(pane.length < 400);
  });

  it("plans safe peer kills (supervisor match, retired fallback, ambiguity refusal, project scoping) and origin/supervision picking", () => {
    assert.deepEqual([...supervisedPeerKeys([{ cname: "c", project: "a", pid: 1 }, { cname: "c", project: "b", pid: 2 }, { cname: "x", pid: 0 }])].sort(), ["a::c", "b::c"]);

    const base = {
      rows: [row({ project: "p1" })],
      supervisedKeys: new Set(["p1::peer1"]),
      records: [{ cname: "peer1", project: "p1", pid: 900, childPid: 100 }],
      request: { name: "peer1" },
      isAlive: () => true,
    };
    assert.deepEqual(planPeerKills(base), [{ name: "peer1", project: "p1", signalPid: 900, reason: "supervisor" }]);
    assert.deepEqual(planPeerKills({ ...base, records: [{ cname: "peer1", project: "p1", pid: 900, childPid: 999 }] }).map((e) => [e.signalPid, e.reason]), [[100, "peer"]]);
    assert.deepEqual(planPeerKills({ ...base, supervisedKeys: new Set() }).map((e) => [e.signalPid, e.reason]), [[null, "not-supervised"]]);
    assert.deepEqual(planPeerKills({ ...base, records: [{ cname: "peer1", project: "p1", pid: 900, childPid: 100, stoppedAt: "t" }] }).map((e) => [e.signalPid, e.reason]), [[100, "peer"]]);

    const dupRows = [row({ project: "p1" }), row({ project: "p2", pid: 200 })];
    assert.deepEqual(planPeerKills({ ...base, rows: dupRows, supervisedKeys: new Set(["p1::peer1", "p2::peer1"]) }).map((e) => e.reason), ["ambiguous", "ambiguous"]);
    assert.deepEqual(planPeerKills({ ...base, rows: dupRows, request: { all: true, project: "p2" }, supervisedKeys: new Set(["p1::peer1", "p2::peer1"]) }).map((e) => e.project), ["p2"]);
    assert.deepEqual(planPeerKills({ ...base, rows: dupRows, request: { all: true, project: "*" }, supervisedKeys: new Set(["p1::peer1", "p2::peer1"]) }).map((e) => e.project).sort(), ["p1", "p2"]);

    assert.deepEqual(describePeerOrigin(row({ createdBy: "agent", origin: "user" })), { by: "agent", via: "supervisor" });
    assert.deepEqual(describePeerOrigin(row({ origin: "tool" })), { by: "agent", via: "coms_start tool" });
    assert.deepEqual(describePeerOrigin(row({ origin: "cli" })), { by: "user", via: "pi --coms" });
    assert.deepEqual(describePeerOrigin(row()), { by: "unknown", via: "no record" });

    const recs = [
      { cname: "peer1", project: "proj-a", childPid: 999, startedAt: "2026-01-01T00:00:00Z", createdBy: "user" },
      { cname: "peer1", project: "proj-a", childPid: 100, startedAt: "2026-01-02T00:00:00Z", createdBy: "agent" },
    ];
    assert.equal(pickSupervisionRecord(recs, row())?.createdBy, "agent");
    assert.equal(pickSupervisionRecord([{ cname: "peer1", project: "proj-a", childPid: 100, stoppedAt: "x" }], row()), null);
  });

  it("validates buildPeerSpawn flags, peer names, and project directory safety", () => {
    const sup = "/opt/sup/coms-peer-supervisor.mjs";
    assert.deepEqual(buildPeerSpawn(sup, { cname: "builder", project: "p", cwd: "/w", purpose: "b" }), {
      ok: true, command: ["node", sup, "builder", "--project", "p", "--cwd", "/w", "--purpose", "b"],
    });
    assert.equal(buildPeerSpawn("", { cname: "ok" }).ok, false);
    assert.equal(buildPeerSpawn(sup, {}).ok, false);
    for (const badName of ["a b", "x;rm -rf /", "../escape", "-leading"]) {
      assert.equal(buildPeerSpawn(sup, { cname: badName }).ok, false, badName);
    }
    for (const badProj of ["../etc", "a/b", "..", "a\\b", ".", "...", "CON", "nul.txt", "lpt9", "a:b"]) {
      assert.notEqual(projectProblem(badProj), null, badProj);
    }
    assert.equal(buildPeerSpawn(sup, { cname: "peer", project: "work__My Projects" }).ok, true);
  });
});
