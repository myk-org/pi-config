import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  buildPeerSpawn,
  formatPeerTable,
  pickSupervisionRecord,
  planPeerKills,
  projectProblem,
  resolveKillScope,
  supervisedPeerKeys,
  type RegistryRow,
} from "../../../extensions/coms/coms-peers.js";

const row = (over: Partial<RegistryRow> = {}): RegistryRow => ({
  project: "proj-a", name: "peer1", pid: 100, cwd: "/w", purpose: "p", endpoint: "/sock",
  busy: false, queueDepth: null, contextUsedPct: null, startedAt: null, heartbeatAt: null, ...over,
});

describe("coms-shared & coms-peers pure helpers", () => {
  it("resolves kill scopes", () => {
    assert.deepEqual(resolveKillScope({ all: true }, "own"), { all: true, project: "own" });
    assert.deepEqual(resolveKillScope({ all: true, project: "*" }, "own"), { all: true, project: "*" });
    assert.match(resolveKillScope({ all: true }, "").refused ?? "", /cannot tell which project/);
    assert.deepEqual(resolveKillScope({ name: "builder" }, "own"), { name: "builder", project: undefined });
  });

  it("strips terminal escapes from the peer table", () => {
    const raw = "peer\u0007one\x1b[2J";
    const table = formatPeerTable([row({ name: raw, busy: true, queueDepth: 2, contextUsedPct: 41, workload: null })]);
    assert.equal(table.includes("\u0007") || table.includes("\x1b"), false);
  });

  it("plans safe peer kills (supervisor match, retired fallback, ambiguity refusal, project scoping) and supervision picking", () => {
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
    for (const badProj of ["../etc", "a/b", "..", "a\\b", ".", "...", "a:b"]) {
      assert.notEqual(projectProblem(badProj), null, badProj);
    }
    assert.equal(buildPeerSpawn(sup, { cname: "peer", project: "work__My Projects" }).ok, true);
  });
});
