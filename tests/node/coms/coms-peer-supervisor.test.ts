/**
 * Unit tests for scripts/coms-peer-supervisor.mjs shutdown escalation, record ownership,
 * PI_COMS_SUPERVISED_PEER, --agent-dir forwarding (#1490), and spawn instance ID adoption (#1680).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { isolatedChildEnv } from "../helpers/isolated-env.js";

const supervisor = join(process.cwd(), "scripts", "coms-peer-supervisor.mjs");
const roots: string[] = [];
const children: ChildProcess[] = [];

after(() => {
  for (const c of children) { try { c.kill("SIGKILL"); } catch { /* gone */ } }
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function harness({ ignoreSigterm = false, exitAfterMs = 150 }: { ignoreSigterm?: boolean; exitAfterMs?: number } = {}) {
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
  return { root, home, bin, coms, ready, envOut, recordPath: join(coms, "peers", "peer1@proj.json"), peerLog: join(home, ".pi", "logs", "coms-peers", "peer1@proj.log") };
}

async function startedPeer(h: ReturnType<typeof harness>, opts: { timeoutMs?: number | string; extraArgs?: string[]; envOverrides?: Record<string, string | undefined> } = {}) {
  const child = spawn(process.execPath, [supervisor, "peer1", "--project", "proj", "--cwd", h.root, ...(opts.extraArgs ?? [])], {
    env: isolatedChildEnv(h.home, { PI_COMS_DIR: h.coms, PATH: `${h.bin}:${process.env.PATH}`, PI_COMS_STOP_TIMEOUT_MS: String(opts.timeoutMs ?? 5000), ...(opts.envOverrides ?? {}) }),
    stdio: "ignore",
  });
  children.push(child);
  const dl = Date.now() + 8000;
  while (Date.now() < dl && (!existsSync(h.recordPath) || !existsSync(h.ready))) await new Promise((r) => setTimeout(r, 25));
  assert.equal(existsSync(h.recordPath) && existsSync(h.ready), true);
  return child;
}

const stopAndWait = (child: ChildProcess) => {
  const p = new Promise<number | null>((r) => child.on("exit", r));
  child.kill("SIGTERM");
  return p;
};

describe("coms-peer-supervisor shutdown & env forwarding", () => {
  it("waits for child exit on SIGTERM, deduplicates repeated signals, tolerates invalid timeout, and escalates to SIGKILL", async () => {
    // 1. Clean SIGTERM + repeated signal + invalid timeout fallback
    const h1 = harness({ exitAfterMs: 200 });
    const c1 = await startedPeer(h1, { timeoutMs: "not-a-number" });
    c1.kill("SIGTERM");
    c1.kill("SIGTERM");
    assert.equal(await new Promise<number | null>((r) => c1.on("exit", r)), 0);
    const rec1 = JSON.parse(readFileSync(h1.recordPath, "utf8"));
    assert.ok(rec1.stoppedAt && rec1.exitedAt && new Date(rec1.exitedAt) >= new Date(rec1.stoppedAt));
    assert.equal(rec1.forced, undefined);
    assert.equal(readFileSync(h1.peerLog, "utf8").split("\n").filter((l) => l.includes("stopping")).length, 1);

    // 2. Stubborn child ignoring SIGTERM -> SIGKILL + forced: true
    const h2 = harness({ ignoreSigterm: true });
    const c2 = await startedPeer(h2, { timeoutMs: 250 });
    assert.equal(await stopAndWait(c2), 0);
    const rec2 = JSON.parse(readFileSync(h2.recordPath, "utf8"));
    assert.equal(rec2.exitSignal, "SIGKILL");
    assert.equal(rec2.forced, true);

    // 3. Does not overwrite record owned by a newer supervisor
    const h3 = harness({ exitAfterMs: 100 });
    const c3 = await startedPeer(h3);
    writeFileSync(h3.recordPath, JSON.stringify({ cname: "peer1", project: "proj", pid: 999999, childPid: 999998 }));
    assert.equal(await stopAndWait(c3), 0);
    assert.equal(JSON.parse(readFileSync(h3.recordPath, "utf8")).pid, 999999);
  });

  it("handles immediate SIGTERM as soon as native peer state file appears without exitCode null (#1756)", async () => {
    for (let i = 0; i < 3; i++) {
      const h = harness({ exitAfterMs: 50 });
      const peersDir = join(h.coms, "peers");
      const stateFileName = "peer1@proj.json";
      mkdirSync(peersDir, { recursive: true });

      const child = spawn(process.execPath, [supervisor, "peer1", "--project", "proj", "--cwd", h.root], {
        env: isolatedChildEnv(h.home, { PI_COMS_DIR: h.coms, PATH: `${h.bin}:${process.env.PATH}`, PI_COMS_STOP_TIMEOUT_MS: "2000" }),
        stdio: "ignore",
      });
      children.push(child);
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });

      let sigtermSent = false;
      const sendImmediateSigterm = () => {
        if (sigtermSent || !existsSync(h.recordPath)) return;
        sigtermSent = true;
        child.kill("SIGTERM");
      };
      const watcher = watch(peersDir, (_event, filename) => {
        if (!filename || filename === stateFileName) sendImmediateSigterm();
      });
      try {
        sendImmediateSigterm();
        const dl = Date.now() + 8000;
        while (Date.now() < dl && !sigtermSent) {
          sendImmediateSigterm();
          if (!sigtermSent) await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(sigtermSent, true);
        assert.deepEqual(await exitPromise, { code: 0, signal: null });
      } finally {
        watcher.close();
      }

      const rec = JSON.parse(readFileSync(h.recordPath, "utf8"));
      assert.equal(rec.stopSignal, "SIGTERM");
      assert.ok(rec.stoppedAt && rec.exitedAt);
    }
  });

  it("sets PI_COMS_SUPERVISED_PEER=1, adopts PI_COMS_SPAWN_INSTANCE_ID, and resolves --agent-dir precedence (#1403, #1490, #1680)", async () => {
    const cases: Array<{ extraArgs?: string[]; envOverrides?: Record<string, string | undefined>; expectAgentDir: string; expectLog?: boolean }> = [
      { extraArgs: ["--agent-dir", "/custom/peer-agent"], envOverrides: { PI_CODING_AGENT_DIR: undefined, PI_COMS_SPAWN_INSTANCE_ID: "spawn-inst-1680" }, expectAgentDir: "/custom/peer-agent", expectLog: true },
      { extraArgs: ["--agent-dir=/custom/equals-agent"], envOverrides: { PI_CODING_AGENT_DIR: "/env/overridden" }, expectAgentDir: "/custom/equals-agent" },
      { envOverrides: { PI_CODING_AGENT_DIR: "/inherited/agent" }, expectAgentDir: "/inherited/agent" },
      { extraArgs: ["--purpose", "--agent-dir=/fake/agent"], envOverrides: { PI_CODING_AGENT_DIR: undefined }, expectAgentDir: "<unset>", expectLog: false },
    ];
    for (const c of cases) {
      const h = harness({ exitAfterMs: 50 });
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
