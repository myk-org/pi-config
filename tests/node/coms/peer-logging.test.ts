/**
 * #1084 — peer logging privacy & deduplication: logs metadata/counts only, never raw peer text or names.
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";

import { sanitizePeerText } from "../../../extensions/coms/peer-text.ts";
import { buildDrilldownRows, buildPeerInfoRow, clearItemIdLabelSeen, itemIdLabel, logDetailOpen } from "../../../extensions/coms/coms-drilldown.ts";
import { formatPeerTable, type RegistryRow } from "../../../extensions/coms/coms-peers.ts";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";

const ENV_KEYS = ["PI_LOG_COMS_PEER_TEXT", "PI_LOG_COMS_PEERS", "PI_LOG_COMS_DRILLDOWN"] as const;
const row = (over: Partial<RegistryRow> = {}): RegistryRow => ({
  project: "proj-a", name: "peer1", pid: 100, cwd: "/w", purpose: "p", endpoint: "/sock",
  busy: false, queueDepth: null, contextUsedPct: null, startedAt: null, heartbeatAt: null, ...over,
});

describe("peer & drilldown logging privacy (#1084)", () => {
  let savedHome: string | undefined, savedUserProfile: string | undefined, savedParent: string | undefined;
  const savedLevels: Record<string, string | undefined> = {};

  const exactLines = (name: string, event: string): string[] => {
    const p = getPiLogPath(name);
    assert.ok(p);
    return existsSync(p) ? readFileSync(p, "utf-8").split("\n").filter((l) => l.includes(event)) : [];
  };

  before(() => {
    savedHome = process.env.HOME; savedUserProfile = process.env.USERPROFILE; savedParent = process.env.__PI_PARENT_SESSION_ID;
    for (const k of ENV_KEYS) savedLevels[k] = process.env[k];
    const tmpHome = makeTempDir("pi-peer-logging-");
    process.env.HOME = tmpHome; process.env.USERPROFILE = tmpHome;
    delete process.env.__PI_PARENT_SESSION_ID;
    for (const k of ENV_KEYS) process.env[k] = "debug";
    setGlobalSessionId("peer-logging-test");
    clearLogLevelCache();
    clearItemIdLabelSeen();
  });

  after(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    if (savedParent === undefined) delete process.env.__PI_PARENT_SESSION_ID; else process.env.__PI_PARENT_SESSION_ID = savedParent;
    for (const k of ENV_KEYS) { if (savedLevels[k] === undefined) delete process.env[k]; else process.env[k] = savedLevels[k]; }
    clearLogLevelCache();
    clearItemIdLabelSeen();
  });

  it("logs sanitized lengths & table counts without leaking raw peer text or names, and deduplicates drilldown id logs", () => {
    assert.equal(sanitizePeerText("clean text", 120), "clean text");
    assert.equal(exactLines("coms-peer-text", "peer_text_sanitized").length, 0);

    const raw = "\x1b[2Jpwned";
    assert.equal(sanitizePeerText(raw, 120), "pwned");
    const sanLine = exactLines("coms-peer-text", "peer_text_sanitized")[0];
    assert.ok(sanLine && !sanLine.includes("pwned"));
    assert.deepEqual(JSON.parse(sanLine.slice(sanLine.indexOf("{"))), { before: raw.length, after: 5 });

    formatPeerTable([row({ name: "alpha", workload: { agents: 1, tasks: 0, crons: 0 } }), row({ name: "beta", workload: null })]);
    const tblLine = exactLines("coms-peers", "peer_table_rendered")[0];
    assert.ok(tblLine && !tblLine.includes("alpha") && !tblLine.includes("beta"));
    assert.deepEqual(JSON.parse(tblLine.slice(tblLine.indexOf("{"))), { rows: 2, unknown: 1 });

    // Drilldown: logs once per mapping, skips trivial id===displayId, never logs peer subject
    assert.equal(itemIdLabel({ id: "abc", displayId: "abc" }), "abc");
    assert.equal(exactLines("coms-drilldown", "item_id_label").length, 0);
    const info = buildPeerInfoRow({ name: "w", project: "p", busy: false }).items[0];
    for (let i = 0; i < 4; i++) assert.equal(itemIdLabel(info), "");
    assert.equal(exactLines("coms-drilldown", "item_id_label").length, 1);

    const rows = buildDrilldownRows({ ok: true, detail: { agents: [], tasks: [{ id: "7", status: "pending", subject: "secret subject", blockedBy: [] }], crons: [] }, truncated: {} });
    logDetailOpen("direct", rows[0].items[0]);
    const openLine = exactLines("coms-drilldown", "drilldown_detail_open")[0];
    assert.ok(openLine && !openLine.includes("secret subject"));
  });
});
