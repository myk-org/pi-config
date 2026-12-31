/**
 * Unit tests for #1417: `/coms` stopped-peer revive (`r`), supervisor `--session` resume,
 * unified live Activity Log (`1`/`2`), and cross-project history routing.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  buildPeerSpawn,
  listStoppedSupervisedPeers,
  type RegistryRow,
  type SupervisionRecord,
} from "../../../extensions/coms/coms-peers.js";
import { openComsPeersOverlay, REVIVE_PENDING_TTL_MS } from "../../../extensions/coms/coms-peers-ui.js";
import {
  fetchWsHubSupervisionRecords,
  setWsHubSupervisionSession,
} from "../../../extensions/coms/coms-registry.js";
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
});
