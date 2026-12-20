/**
 * Unit tests for scripts/coms-peer-supervisor.mjs shutdown escalation, record ownership,
 * PI_COMS_SUPERVISED_PEER, --agent-dir forwarding (#1490), and spawn instance ID adoption (#1680).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import {
  fetchWsHubSupervisionRecords,
  upsertWsHubSupervisionRecord,
} from "../../../extensions/coms/coms-registry.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

const { getHub } = useTestComsHub();
const supervisor = join(process.cwd(), "scripts", "coms-peer-supervisor.mjs");
const roots: string[] = [];
const children: ChildProcess[] = [];

after(() => {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

async function fetchRecord(cname: string, project = "proj"): Promise<any | null> {
  const records = (await fetchWsHubSupervisionRecords({ wsHubUrl: getHub().wsPeerUrl, project })) ?? [];
  return records.find((r) => r?.cname === cname && (r?.project ?? "default") === project) ?? null;
}

function harness({ ignoreSigterm = false, exitAfterMs = 150, cname = "peer1" }: { ignoreSigterm?: boolean; exitAfterMs?: number; cname?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "coms-supervisor-"));
  roots.push(root);
  const home = join(root, "home"), bin = join(root, "bin"), coms = join(root, "coms");
  const ready = join(root, "ready"), envOut = join(root, "env.json");
  for (const d of [home, bin, coms]) mkdirSync(d, { recursive: true });
  const trap = ignoreSigterm ? "trap '' TERM" : `trap 'sleep ${exitAfterMs / 1000}; exit 0' TERM`;
  writeFileSync(
    join(bin, "pi"),
    `#!/bin/sh\n${trap}\nprintf '{"sup":"%s","agentDir":"%s","inst":"%s","spawnInst":"%s"}' "$PI_COMS_SUPERVISED_PEER" "\${PI_CODING_AGENT_DIR-<unset>}" "\${PI_COMS_INSTANCE_ID-<unset>}" "\${PI_COMS_SPAWN_INSTANCE_ID-<unset>}" > "${envOut}"\ntouch "${ready}"\nwhile :; do sleep 0.05; done\n`,
  );
  chmodSync(join(bin, "pi"), 0o755);
  return { root, home, bin, coms, ready, envOut, cname, peerLog: join(home, ".pi", "logs", "coms-peers", `${cname}@proj.log`) };
}

async function startedPeer(h: ReturnType<typeof harness>, opts: { timeoutMs?: number | string; extraArgs?: string[]; envOverrides?: Record<string, string | undefined> } = {}) {
  const child = spawn(process.execPath, [supervisor, h.cname, "--project", "proj", "--cwd", h.root, ...(opts.extraArgs ?? [])], {
    env: isolatedChildEnv(h.home, {
      PI_COMS_DIR: h.coms,
      PI_WS_URL: getHub().wsPeerUrl,
      PATH: `${h.bin}:${process.env.PATH}`,
      PI_COMS_STOP_TIMEOUT_MS: String(opts.timeoutMs ?? 5000),
      ...(opts.envOverrides ?? {}),
    }),
    stdio: "ignore",
  });
  children.push(child);
  const dl = Date.now() + 8000;
  let rec: any = null;
  while (Date.now() < dl) {
    rec = await fetchRecord(h.cname, "proj");
    if (rec && rec.pid === child.pid && existsSync(h.ready)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(Boolean(rec && rec.pid === child.pid) && existsSync(h.ready), true);
  return child;
}

const stopAndWait = (child: ChildProcess) => {
  const p = new Promise<number | null>((r) => child.on("exit", r));
  child.kill("SIGTERM");
  return p;
};

async function waitForExitWithTimeout(
  child: ChildProcess,
  timeoutMs = 8_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }> {
  return await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      resolve({ code: child.exitCode, signal: child.signalCode, timedOut: true });
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut: false });
    });
  });
}

describe("coms-peer-supervisor shutdown & env forwarding", () => {
  it("waits for child exit on SIGTERM, deduplicates repeated signals, tolerates invalid timeout, and escalates to SIGKILL", async () => {
    // 1. Clean SIGTERM + repeated signal + invalid timeout fallback
    const h1 = harness({ exitAfterMs: 200, cname: "peer-sig1" });
    const c1 = await startedPeer(h1, { timeoutMs: "not-a-number" });
    c1.kill("SIGTERM");
    c1.kill("SIGTERM");
    assert.equal(await new Promise<number | null>((r) => c1.on("exit", r)), 0);
    const rec1 = await fetchRecord(h1.cname, "proj");
    assert.ok(rec1?.stoppedAt && rec1?.exitedAt && new Date(rec1.exitedAt) >= new Date(rec1.stoppedAt));
    assert.equal(rec1.forced, undefined);
    assert.equal(readFileSync(h1.peerLog, "utf8").split("\n").filter((l) => l.includes("stopping")).length, 1);

    // 2. Stubborn child ignoring SIGTERM -> SIGKILL + forced: true
    const h2 = harness({ ignoreSigterm: true, cname: "peer-sig2" });
    const c2 = await startedPeer(h2, { timeoutMs: 250 });
    assert.equal(await stopAndWait(c2), 0);
    const rec2 = await fetchRecord(h2.cname, "proj");
    assert.equal(rec2?.exitSignal, "SIGKILL");
    assert.equal(rec2?.forced, true);

    // 3. Does not overwrite record owned by a newer supervisor
    const h3 = harness({ exitAfterMs: 100, cname: "peer-sig3" });
    const c3 = await startedPeer(h3);
    await upsertWsHubSupervisionRecord(
      { cname: h3.cname, project: "proj", pid: 999999, childPid: 999998 },
      { wsHubUrl: getHub().wsPeerUrl },
    );
    assert.equal(await stopAndWait(c3), 0);
    assert.equal((await fetchRecord(h3.cname, "proj"))?.pid, 999999);
  });

  it("handles SIGTERM synchronously on first native peer supervision upsert without hanging (#1756)", async () => {
    const h = harness({ exitAfterMs: 50, cname: "peer-race" });
    const probePath = join(h.root, "sigterm-on-first-state-write.mjs");
    const probeOut = join(h.root, "probe.json");
    writeFileSync(
      probePath,
      `import fs from "node:fs";
import http from "node:http";
const probeOut = process.env.PI_TEST_PROBE_OUT || "";
let fired = false;
const origRequest = http.request.bind(http);
http.request = function patchedRequest(opts, ...rest) {
  const reqPath = typeof opts === "string" ? opts : (opts?.path || "");
  const method = typeof opts === "object" && opts?.method ? String(opts.method).toUpperCase() : "GET";
  const req = origRequest(opts, ...rest);
  if (!fired && method === "POST" && reqPath === "/api/coms/supervision") {
    fired = true;
    fs.writeFileSync(probeOut, JSON.stringify({
      sigtermListeners: process.listenerCount("SIGTERM"),
      sigintListeners: process.listenerCount("SIGINT"),
      sighupListeners: process.listenerCount("SIGHUP"),
    }));
    process.kill(process.pid, "SIGTERM");
  }
  return req;
};
`,
    );

    const child = spawn(process.execPath, ["--import", probePath, supervisor, h.cname, "--project", "proj", "--cwd", h.root], {
      env: isolatedChildEnv(h.home, {
        PI_COMS_DIR: h.coms,
        PI_WS_URL: getHub().wsPeerUrl,
        PATH: `${h.bin}:${process.env.PATH}`,
        PI_COMS_STOP_TIMEOUT_MS: "2000",
        PI_TEST_PROBE_OUT: probeOut,
      }),
      stdio: "ignore",
    });
    children.push(child);

    try {
      const exit = await waitForExitWithTimeout(child, 8_000);
      assert.equal(exit.timedOut, false, "native supervisor did not exit within timeout after first-write SIGTERM");
      assert.deepEqual({ code: exit.code, signal: exit.signal }, { code: 0, signal: null });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
      try {
        const rec = await fetchRecord(h.cname, "proj");
        if (typeof rec?.childPid === "number" && rec.childPid > 0) {
          try { process.kill(rec.childPid, "SIGKILL"); } catch { /* already gone */ }
        }
      } catch { /* no record or already gone */ }
    }

    const probe = JSON.parse(readFileSync(probeOut, "utf8"));
    assert.ok(probe.sigtermListeners >= 1, "SIGTERM handler must be registered before first supervision upsert");
    assert.ok(probe.sigintListeners >= 1, "SIGINT handler must be registered before first supervision upsert");
    assert.ok(probe.sighupListeners >= 1, "SIGHUP handler must be registered before first supervision upsert");

    const rec = await fetchRecord(h.cname, "proj");
    assert.equal(rec?.stopSignal, "SIGTERM");
    assert.ok(rec?.stoppedAt && rec?.exitedAt);
  });

  it("sets PI_COMS_SUPERVISED_PEER=1, adopts PI_COMS_SPAWN_INSTANCE_ID, and resolves --agent-dir precedence (#1403, #1490, #1680)", async () => {
    const cases: Array<{ cname: string; extraArgs?: string[]; envOverrides?: Record<string, string | undefined>; expectAgentDir: string; expectLog?: boolean }> = [
      { cname: "peer-ad1", extraArgs: ["--agent-dir", "/custom/peer-agent"], envOverrides: { PI_CODING_AGENT_DIR: undefined, PI_COMS_SPAWN_INSTANCE_ID: "spawn-inst-1680" }, expectAgentDir: "/custom/peer-agent", expectLog: true },
      { cname: "peer-ad2", extraArgs: ["--agent-dir=/custom/equals-agent"], envOverrides: { PI_CODING_AGENT_DIR: "/env/overridden" }, expectAgentDir: "/custom/equals-agent" },
      { cname: "peer-ad3", envOverrides: { PI_CODING_AGENT_DIR: "/inherited/agent" }, expectAgentDir: "/inherited/agent" },
      { cname: "peer-ad4", extraArgs: ["--purpose", "--agent-dir=/fake/agent"], envOverrides: { PI_CODING_AGENT_DIR: undefined }, expectAgentDir: "<unset>", expectLog: false },
    ];
    for (const c of cases) {
      const h = harness({ exitAfterMs: 50, cname: c.cname });
      const child = await startedPeer(h, { extraArgs: c.extraArgs, envOverrides: c.envOverrides });
      const env = JSON.parse(readFileSync(h.envOut, "utf8"));
      assert.equal(env.sup, "1");
      assert.equal(env.agentDir, c.expectAgentDir);
      if (c.envOverrides?.PI_COMS_SPAWN_INSTANCE_ID) {
        assert.equal(env.inst, "spawn-inst-1680");
        assert.equal(env.spawnInst, "<unset>");
      }
      if (c.expectLog === true) assert.match(readFileSync(h.peerLog, "utf8"), /using agent dir \/custom\/peer-agent/);
      if (c.expectLog === false) assert.doesNotMatch(readFileSync(h.peerLog, "utf8"), /using agent dir/);
      assert.equal(await stopAndWait(child), 0);
    }
  });
});
