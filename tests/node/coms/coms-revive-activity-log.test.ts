/**
 * Unit tests for #1417: `/coms` stopped-peer revive (`r`), supervisor `--session` resume,
 * unified live Activity Log (`1`/`2`), and cross-project history routing.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  buildPeerSpawn,
  collectComsActivityEvents,
  formatComsPeersPlainText,
  listStoppedSupervisedPeers,
  type RegistryRow,
  type SupervisionRecord,
} from "../../../extensions/coms/coms-peers.js";
import { openComsPeersOverlay, REVIVE_PENDING_TTL_MS } from "../../../extensions/coms/coms-peers-ui.js";
import { createComsPeerRuntime } from "../../../extensions/coms/coms-p2p.js";
import {
  ComsRegistry,
  fetchWsHubSupervisionRecords,
  setWsHubSupervisionSession,
} from "../../../extensions/coms/coms-registry.js";
import { createTailHistoryReader, readRecentHistoryRecords, type HistoryRecord } from "../../../extensions/coms/coms-history.js";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

const { getHub } = useTestComsHub();

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

after(() => {
  for (const child of spawnedChildren) { try { child.kill("SIGKILL"); } catch { /* ignore */ } }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const livePeer: RegistryRow = {
  project: "repo", name: "alpha", pid: 4242, cwd: "/repo", purpose: "active worker",
  endpoint: "/tmp/alpha.sock", busy: false, queueDepth: 0, contextUsedPct: 25,
  startedAt: "2026-11-26T10:00:00.000Z", heartbeatAt: "2026-11-26T10:01:00.000Z",
  origin: "cli", createdBy: "agent", piSessionId: "sess-alpha",
};

const stoppedPeer: RegistryRow = {
  project: "repo", name: "beta", pid: null, cwd: "/repo/wt-beta", purpose: "stopped worker",
  endpoint: "", busy: false, queueDepth: null, contextUsedPct: null,
  startedAt: "2026-11-26T09:00:00.000Z", heartbeatAt: null, origin: null, createdBy: "agent",
  piSessionId: "sess-beta-123", stopped: true, stoppedAt: "2026-11-26T09:30:00.000Z", exitCode: 0,
};

function makeUi(scripts: string[][], width = 100) {
  const notifications: Array<{ message: string; level: string | undefined }> = [];
  const frames: string[][] = [];
  let opened = 0;
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    const idx = opened++;
    frames[idx] = [];
    return fakeCustom(factory, scripts[idx] ?? ["close"], {
      onOpen: (comp) => frames[idx].push((comp.render?.(width) ?? []).join("\n")),
      onKey: (_k, _d, comp) => frames[idx].push((comp.render?.(width) ?? []).join("\n")),
    });
  }) satisfies ExtensionUIContext["custom"];
  return {
    notifications, frames, openedCount: () => opened,
    ctx: fakeCommandCtx({ notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }), custom }),
  };
}

function makeNamesakeFixture() {
  const repoAPeer: RegistryRow = { ...livePeer, project: "repo-a", name: "worker", endpoint: "/tmp/a.sock" };
  const repoBPeer: RegistryRow = { ...livePeer, project: "repo-b", name: "worker", endpoint: "/tmp/b.sock" };
  const history: HistoryRecord[] = [
    { ts: "2026-11-26T10:01:00.000Z", msg_id: "m-a", direction: "out", peer: "worker", project: "repo-a", peer_project: "repo-a", preview: "Secret A" },
    { ts: "2026-11-26T10:02:00.000Z", msg_id: "m-b", direction: "out", peer: "worker", project: "repo-b", peer_project: "repo-b", preview: "Secret B" },
    { ts: "2026-11-26T10:02:30.000Z", msg_id: "m-in-remote", direction: "in", peer: "worker", project: "repo-a", preview: "From remote namesake" },
    { ts: "2026-11-26T10:02:45.000Z", msg_id: "m-xproj", direction: "out", peer: "worker", project: "repo-a", peer_project: "repo-b", preview: "Cross-project send" },
    { ts: "2026-11-26T10:03:00.000Z", msg_id: "m-legacy", direction: "out", peer: "worker", preview: "Legacy untagged" },
  ];
  return { repoAPeer, repoBPeer, history };
}

describe("listStoppedSupervisedPeers, buildPeerSpawn & supervisor --session (#1417)", () => {
  it("lists newest stopped supervised peers excluding live ones and validates buildPeerSpawn --session", () => {
    const records: SupervisionRecord[] = [
      { cname: "alpha", project: "repo", cwd: "/repo", exitedAt: "2026-11-26T09:00:00.000Z" },
      { cname: "beta", project: "repo", cwd: "/repo/old", exitedAt: "2026-11-26T09:10:00.000Z" },
      { cname: "beta", project: "repo", cwd: "/repo/new", piSessionId: "sess-beta-latest", exitedAt: "2026-11-26T09:40:00.000Z", exitCode: 0 },
      { cname: "gamma", project: "other", cwd: "/other", failedAt: "2026-11-26T09:50:00.000Z", exitCode: 1 },
    ];
    const repoStopped = listStoppedSupervisedPeers(records, [livePeer], { project: "repo" });
    assert.equal(repoStopped.length, 1);
    assert.equal(repoStopped[0].piSessionId, "sess-beta-latest");
    assert.deepEqual(listStoppedSupervisedPeers(records, [livePeer]).map((r) => r.name), ["gamma", "beta"]);

    const ok = buildPeerSpawn("/path/sup.mjs", { cname: "beta", project: "repo", cwd: "/repo", session: "sess-beta-123" });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.command[ok.command.indexOf("--session") + 1], "sess-beta-123");
    assert.equal(buildPeerSpawn("/path/sup.mjs", { cname: "beta", session: "bad\nsession" }).ok, false);
  });

  it("forwards --session to pi while preserving piSessionId across shutdown via pi-ws-server", async () => {
    const root = makeTempDir("coms-sup-session-");
    tempDirs.push(root);
    const home = join(root, "home"), bin = join(root, "bin"), coms = join(root, "coms");
    const argsFile = join(root, "pi-args.txt"), ready = join(root, "ready");
    for (const d of [home, bin, coms]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "pi"), `#!/bin/sh\ntrap 'exit 0' TERM\nprintf '%s\\n' "$@" > "${argsFile}"\ntouch "${ready}"\nwhile :; do sleep 0.05; done\n`);
    chmodSync(join(bin, "pi"), 0o755);

    const child = spawn(process.execPath, [join(process.cwd(), "scripts", "coms-peer-supervisor.mjs"), "revived-peer", "--project", "proj", "--cwd", root, "--session", "sess-resume-42"], {
      env: isolatedChildEnv(home, { PI_COMS_DIR: coms, PI_WS_URL: getHub().wsPeerUrl, PATH: `${bin}:${process.env.PATH}` }), stdio: "ignore",
    });
    spawnedChildren.push(child);

    let liveRec: any = null;
    for (let i = 0; i < 320; i++) {
      const records = (await fetchWsHubSupervisionRecords({ wsHubUrl: getHub().wsPeerUrl, project: "proj" })) ?? [];
      liveRec = records.find((r) => r?.cname === "revived-peer");
      if (liveRec && existsSync(ready)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(Boolean(liveRec) && existsSync(ready), true);
    const piArgs = readFileSync(argsFile, "utf8").split("\n").filter(Boolean);
    assert.equal(piArgs[piArgs.indexOf("--session") + 1], "sess-resume-42");

    await setWsHubSupervisionSession(
      { name: "revived-peer", project: "proj", piSessionId: "live-pi-session-99" },
      { wsHubUrl: getHub().wsPeerUrl },
    );

    assert.equal(await new Promise<number | null>((r) => { child.on("exit", r); child.kill("SIGTERM"); }), 0);
    const finalRecords = (await fetchWsHubSupervisionRecords({ wsHubUrl: getHub().wsPeerUrl, project: "proj" })) ?? [];
    const finalState = finalRecords.find((r) => r?.cname === "revived-peer");
    assert.equal(finalState?.session, "sess-resume-42");
    assert.equal(finalState?.piSessionId, "live-pi-session-99");
  });
});

describe("/coms revive (`r`) overlay behavior (#1417)", () => {
  it("revives stopped peers on Kitty `r`, guards live/stopped actions, dedups pending revives, and retries after TTL", async () => {
    const h = makeUi([["r", "j", "\x1b[114u", "close"]]);
    const revived: RegistryRow[] = [];
    await openComsPeersOverlay(h.ctx, {
      listPeers: () => [livePeer], listStoppedPeers: () => [stoppedPeer],
      revivePeer: (row) => { revived.push(row); return { ok: true, pid: 7777, message: `Reviving "${row.name}"` }; },
      killPeer: () => "killed", killAll: () => "killed all",
    });
    assert.equal(revived.length, 1);
    assert.equal(revived[0].name, "beta");
    assert.match(h.notifications[0].message, /already running/);

    // Guard x/describePeer on stopped peers + dedup repeated r + retry after TTL
    let killCalls = 0, describeCalls = 0, reviveCalls = 0;
    let clock = Date.parse(stoppedPeer.stoppedAt!) + 60_000;
    const h2 = makeUi([["x", "r", "r", "\r"], ["r", "\x1b"], ["r", "close"]]);
    const origCustom = h2.ctx.ui.custom;
    let opens = 0;
    h2.ctx.ui.custom = (<T,>(f: FakeCustomFactory<T>) => { if (++opens === 3) clock += REVIVE_PENDING_TTL_MS + 1000; return origCustom(f as any); }) satisfies ExtensionUIContext["custom"];

    await openComsPeersOverlay(h2.ctx, {
      listPeers: () => [], listStoppedPeers: () => [stoppedPeer], now: () => clock,
      revivePeer: () => ({ ok: true, pid: 8888 + (++reviveCalls), message: "Reviving" }),
      describePeer: async () => { describeCalls++; return { ok: false, reason: "not-reported" }; },
      killPeer: () => { killCalls++; return "killed"; }, killAll: () => "killed all",
    });
    assert.equal(killCalls, 0);
    assert.equal(describeCalls, 0);
    assert.equal(reviveCalls, 2);
  });

  it("skips stopped peers with warning when messaging mixed selection in-overlay and falls back to plain text without UI", async () => {
    const notifications: Array<{ message: string; level?: string }> = [];
    const sent: Array<{ target: string; prompt: string }> = [];
    let opened = 0;
    const ctx = fakeCommandCtx({
      notify: (message: string, level?: "info" | "warning" | "error") => notifications.push({ message, level }),
      input: async () => { throw new Error("ctx.ui.input must not be called"); },
      custom: ((f: FakeCustomFactory<any>) => {
        opened++;
        return fakeCustom(f, [" ", "j", " ", "m", ..."hello team", "\r", "close"]);
      }) as ExtensionUIContext["custom"],
    });
    await openComsPeersOverlay(ctx, {
      listPeers: () => [livePeer], listStoppedPeers: () => [stoppedPeer],
      tellPeer: async (req) => { sent.push({ target: req.target, prompt: req.prompt }); return { ok: true }; },
      killPeer: () => "killed", killAll: () => "killed all",
    });
    assert.equal(opened, 1, "messaging mixed selection must stay in a single ctx.ui.custom overlay");
    assert.deepEqual(sent, [{ target: "alpha", prompt: "hello team" }]);
    assert.equal(notifications[0].level, "warning");
    assert.match(notifications[0].message, /skipped 1 stopped peer \(beta/);

    const plainNotes: string[] = [];
    await openComsPeersOverlay(fakeCommandCtx({ notify: (m: string) => plainNotes.push(m) }, { hasUI: false }), {
      listPeers: () => [livePeer], listStoppedPeers: () => [stoppedPeer], killPeer: () => "k", killAll: () => "k",
    });
    assert.match(plainNotes[0], /alpha.*Recently stopped.*beta/s);
    assert.equal(/\x1b\[/.test(plainNotes[0]), false);
    assert.equal(formatComsPeersPlainText([]), "No peers in the coms registry.");
  });
});

describe("/coms Activity Log scoping, tail reader & cross-project routing (#1417)", () => {
  it("scopes activity events, guards remote namesake/legacy records, and drills down cross-project on Enter", async () => {
    const { repoAPeer, repoBPeer, history } = makeNamesakeFixture();
    const scoped = collectComsActivityEvents({ historyRecords: history, livePeers: [repoAPeer], allKnownPeers: [repoAPeer, repoBPeer], projectFilter: "repo-a" });
    assert.equal(scoped.some((e) => /Secret A/.test(e.summary)), true);
    assert.equal(scoped.some((e) => /Secret B|Legacy untagged/.test(e.summary)), false);
    assert.equal(scoped.find((e) => /From remote namesake/.test(e.summary))?.sourceId, "peer:unverified:worker");
    assert.equal(scoped.find((e) => /Cross-project send/.test(e.summary))?.sourceId, "repo-b:worker\0/tmp/b.sock");

    const allEvents = collectComsActivityEvents({ historyRecords: history, livePeers: [repoAPeer, repoBPeer], projectFilter: null });
    assert.equal(allEvents.find((e) => /Legacy untagged/.test(e.summary))?.sourceId, "peer:ambiguous:worker");

    const described: string[] = [];
    const h = makeUi([["2"], ["f", "f", "f", "\r"], ["\x1b"], ["close"]], 44);
    await openComsPeersOverlay(h.ctx, {
      listPeers: (scope) => (scope === "all" ? [repoAPeer, repoBPeer] : [repoAPeer]),
      listActivityEvents: () => collectComsActivityEvents({ historyRecords: history.filter((x) => x.msg_id === "m-xproj"), livePeers: [repoAPeer], allKnownPeers: [repoAPeer, repoBPeer], projectFilter: "repo-a" }),
      describePeer: async (row) => { described.push(`${row.project}:${row.name}`); return { ok: false, reason: "not-reported" }; },
      killPeer: () => "k", killAll: () => "k",
    });
    assert.deepEqual(described, ["repo-b:worker"]);
    for (const fl of h.frames) for (const f of fl) for (const line of f.split("\n")) assert.ok(visibleWidth(line) <= 44);
  });

  it("filters project before tail limit, handles rotation/EACCES recovery, and records cross-project peer_project", async () => {
    const dir = makeTempDir("coms-hist-tail-");
    tempDirs.push(dir);
    const histPath = join(dir, "history.jsonl");
    const lines = [JSON.stringify({ ts: "2026-11-26T09:59:00.000Z", msg_id: "m-repo-a", direction: "out", peer: "alpha", project: "repo-a", peer_project: "repo-a", preview: "A" })];
    for (let i = 0; i < 210; i++) {
      lines.push(JSON.stringify({ ts: `2026-11-26T10:00:00.000Z`, msg_id: `m-b-${i}`, direction: "out", peer: "beta", project: "repo-b", peer_project: "repo-b", preview: `m-${i}-${"x".repeat(40)}` }));
    }
    writeFileSync(histPath, `${lines.join("\n")}\n`, "utf-8");

    const reader = createTailHistoryReader(histPath);
    assert.equal(reader.readRecent(200, "repo-a")[0]?.msg_id, "m-repo-a");
    assert.equal(reader.readRecent(10, "repo-b"), reader.readRecent(10, "repo-b"));

    writeFileSync(histPath, `${JSON.stringify({ ts: "2026-11-26T11:00:00.000Z", msg_id: "m-rot", direction: "in", peer: "alpha", project: "repo-a", preview: "fresh" })}\n`);
    assert.equal(reader.readRecent(10, "repo-a")[0]?.msg_id, "m-rot");

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const freshReader = createTailHistoryReader(histPath);
      chmodSync(histPath, 0o000);
      try { assert.deepEqual(freshReader.readRecent(10, "repo-a"), []); } finally { chmodSync(histPath, 0o600); }
      assert.equal(freshReader.readRecent(10, "repo-a")[0]?.msg_id, "m-rot");
    }

    // Cross-project sendAsUser + coms_send record verified recipient peer_project
    const comsDir = makeTempDir("coms-xproj-");
    tempDirs.push(comsDir);
    const toolsA = new Map<string, any>();
    const mkPi = (map?: Map<string, any>) => ({
      on() {}, registerTool: (t: any) => map?.set(t.name, t), registerCommand() {}, registerFlag() {}, registerMessageRenderer() {},
      getFlag: () => undefined, getAllTools: () => [...(map?.values() ?? [])], getActiveTools: () => [...(map?.keys() ?? [])],
      setActiveTools() {}, events: { on: () => () => {}, emit() {} }, sendMessage() {}, sendUserMessage() {}, appendEntry() {},
    }) as unknown as ExtensionAPI;

    const rtA = createComsPeerRuntime(mkPi(toolsA), { deferred: true, comsDir, sessionId: "sa-x", allowSubagentChild: true, registerSignalHandlers: false });
    const rtB = createComsPeerRuntime(mkPi(), { deferred: true, comsDir, sessionId: "sb-x", allowSubagentChild: true, registerSignalHandlers: false });
    try {
      await rtA.start({ cwd: comsDir, hasUI: false, sessionManager: { getSessionId: () => "pi-a" } } as any, { flags: { cname: "alice", project: "proj-a" } });
      await rtB.start({ cwd: comsDir, hasUI: false, sessionManager: { getSessionId: () => "pi-b" } } as any, { flags: { cname: "bob-u", project: "proj-b" } });
      assert.equal((await rtA.sendAsUser({ target: "bob-u", prompt: "user ping" })).ok, true);
      await toolsA.get("coms_send").execute("c1", { target: "sb-x", prompt: "tool ping" });
      const outRecs = readRecentHistoryRecords(new ComsRegistry(comsDir).historyPath(), { direction: "out", peer: "bob-u" });
      assert.equal(outRecs.length, 2);
      assert.ok(outRecs.every((r) => r.project === "proj-a" && r.peer_project === "proj-b"));
    } finally {
      await rtA.stop();
      await rtB.stop();
    }
  });
});
