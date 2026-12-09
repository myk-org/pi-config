import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { resolveComsDir } from "../../../extensions/coms/coms-registry.ts";
import { registerComs } from "../../../extensions/coms/coms-wrapper.ts";
import { evaluateBashPolicy } from "../../../extensions/orchestrator/bash-policy.ts";
import { registerCron } from "../../../extensions/orchestrator/cron.ts";
import { registerDreaming } from "../../../extensions/orchestrator/dreaming.ts";
import { pruneEmbeddings } from "../../../extensions/orchestrator/memory-embeddings.ts";
import { markNeedsReview, readReviewState } from "../../../extensions/orchestrator/pi-config-review-state.ts";
import { registerPrRetro } from "../../../extensions/orchestrator/pr-retro.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { createReviewLearning } from "../../../extensions/orchestrator/review-learning.ts";
import {
  closeStateDb,
  CURRENT_SCHEMA_VERSION,
  getProjectStateDbPath,
  getWorktreeStateDbPath,
  openStateDb,
} from "../../../extensions/orchestrator/state-db.ts";
import { inspectLiveComsPeers } from "../../../extensions/orchestrator/worktree-helpers.ts";
import { registerDaemonCommand, registerDaemonManageTool } from "../../../extensions/shared/daemon-manager.ts";
import { hasInteractiveTui, isHeadlessChildSession } from "../../../extensions/shared/live-ctx.ts";
import { registerStatuspage } from "../../../extensions/statuspage/statuspage.ts";
import { collectReview } from "../../../scripts/pidash-api.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakePi() {
  const events: Array<{ name: string; fn: (...args: any[]) => any }> = [];
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const busListeners = new Map<string, Array<(data: unknown) => void>>();
  const pi: any = {
    on: (name: string, fn: (...args: any[]) => any) => events.push({ name, fn }),
    registerTool: (def: any) => tools.set(def.name, def),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerFlag() {}, registerMessageRenderer() {}, sendMessage() {}, getFlag: () => undefined,
    events: {
      on(name: string, fn: (data: unknown) => void) {
        const list = busListeners.get(name) ?? [];
        list.push(fn);
        busListeners.set(name, list);
        return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); };
      },
      emit(name: string, data: unknown) { for (const fn of busListeners.get(name) ?? []) fn(data); },
    },
  };
  return { pi, events, tools, commands };
}

function withSupervisedPeerEnv<T>(value: string | undefined, fn: () => T): T {
  const prevSup = process.env.PI_COMS_SUPERVISED_PEER, prevSub = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  if (value === undefined) delete process.env.PI_COMS_SUPERVISED_PEER; else process.env.PI_COMS_SUPERVISED_PEER = value;
  const restore = () => {
    if (prevSup === undefined) delete process.env.PI_COMS_SUPERVISED_PEER; else process.env.PI_COMS_SUPERVISED_PEER = prevSup;
    if (prevSub === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = prevSub;
  };
  try {
    const out = fn();
    if (out && typeof (out as any).then === "function") return (out as any).finally(restore);
    restore();
    return out;
  } catch (err) { restore(); throw err; }
}

afterEach(() => {
  setGlobalSettingsPath(null);
  clearSettingsCache();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Supervised COMS peer (PI_COMS_SUPERVISED_PEER=1) background/control guards (#1606)", () => {
  it("detects headless child sessions and skips background hooks (dreaming, pr-retro, cron, review-distillation, statuspage) under PI_COMS_SUPERVISED_PEER=1", async () => {
    assert.equal(isHeadlessChildSession({}), false);
    assert.equal(isHeadlessChildSession({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isHeadlessChildSession({ PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, {}), true);

    await withSupervisedPeerEnv("1", async () => {
      // Statuspage: read-only status allowed, start blocked, no hooks
      const sp = makeFakePi();
      let spawned = false;
      registerDaemonManageTool(sp.pi);
      registerStatuspage(sp.pi, {
        lockfilePath: path.join(makeTempDir("pi-sp-"), "statuspage.json"),
        probeHealthFn: async () => ({ status: "ok", ok: true, pid: 999, hub: true, repos: 2, port: 19290 }),
        spawnServerFn: () => { spawned = true; return 12345; },
      });
      assert.equal(sp.events.length, 0);
      assert.equal((await sp.tools.get("daemon_manage").execute("c1", { name: "statuspage", action: "status" }, undefined, undefined, {})).details.ok, true);
      assert.equal((await sp.tools.get("daemon_manage").execute("c2", { name: "statuspage", action: "start" }, undefined, undefined, {})).isError, true);
      assert.equal(spawned, false);

      // Dreaming, PR retro, Cron skipped
      const dr = makeFakePi(); registerDreaming(dr.pi, () => ({ id: "noop" }));
      assert.equal(dr.events.length, 0); assert.equal(dr.tools.size, 0);

      const pr = makeFakePi(); registerPrRetro(pr.pi, () => ({ id: "noop" }), { argv: ["node", "pi"] });
      assert.equal(pr.events.length, 0);

      const cr = makeFakePi(); const cronH = registerCron(cr.pi, () => ({ id: "noop" }));
      assert.equal(cr.events.length, 0); assert.equal(cr.tools.size, 0);
      assert.equal(cronH.setScope("x", "project").ok, false);
    });

    // Review learning keeps recall hook while skipping Part A distillation watcher
    const peerEvs = withSupervisedPeerEnv("1", () => { const f = makeFakePi(); createReviewLearning().register(f.pi); return f.events; });
    const orchEvs = withSupervisedPeerEnv(undefined, () => { const f = makeFakePi(); createReviewLearning().register(f.pi); return f.events; });
    assert.ok(peerEvs.some((e) => e.name === "before_agent_start"));
    assert.equal(peerEvs.filter((e) => e.name === "tool_result").length, orchEvs.filter((e) => e.name === "tool_result").length - 1);

    // Unset env registers normally
    withSupervisedPeerEnv(undefined, () => {
      const f = makeFakePi();
      registerStatuspage(f.pi); registerDreaming(f.pi, () => ({ id: "noop" }));
      registerPrRetro(f.pi, () => ({ id: "noop" }), { argv: ["node", "pi"] }); registerCron(f.pi, () => ({ id: "noop" }));
      assert.equal(f.commands.has("statuspage") && f.tools.has("memory_dream") && f.tools.has("cron_manage"), true);
    });
  });

  it("blocks coms_peer_spawn/kill and mutating daemon_manage actions under PI_COMS_SUPERVISED_PEER=1", async () => {
    const comsDir = makeTempDir("pi-coms-guard-");
    withSupervisedPeerEnv("1", () => {
      const f = makeFakePi(); registerComs(f.pi, { comsDir });
      assert.equal(f.tools.has("coms_peers"), true);
      assert.equal(f.tools.has("coms_peer_spawn"), false);
      assert.equal(f.tools.has("coms_peer_kill"), false);
    });

    const f = makeFakePi();
    const calledActions: string[] = [];
    withSupervisedPeerEnv(undefined, () => {
      registerComs(f.pi, { comsDir });
      registerDaemonCommand(f.pi, "pidash", true, "pidash_enable", undefined, async (action) => { calledActions.push(action); return { ok: true, text: action }; });
    });
    withSupervisedPeerEnv("1", () => registerDaemonManageTool(f.pi));

    await withSupervisedPeerEnv("1", async () => {
      assert.equal((await f.tools.get("coms_peer_spawn").execute("c1", { cname: "nested" })).details.blocked, true);
      assert.equal((await f.tools.get("coms_peer_kill").execute("c2", { name: "sib" })).details.blocked, true);
      for (const action of ["start", "stop", "restart"] as const) {
        assert.equal((await f.tools.get("daemon_manage").execute(`d-${action}`, { name: "pidash", action }, undefined, undefined, {})).details.blocked, true);
      }
      assert.deepEqual(calledActions, []);
      assert.equal((await f.tools.get("daemon_manage").execute("d-st", { name: "pidash", action: "status" }, undefined, undefined, {})).details.ok, true);
    });
    await withSupervisedPeerEnv(undefined, async () => {
      assert.equal((await f.tools.get("daemon_manage").execute("d-rst", { name: "pidash", action: "restart" }, undefined, undefined, {})).details.ok, true);
      assert.deepEqual(calledActions, ["status", "restart"]);
    });
  });

  it("isolates Podman peer state.db under .pi/run, blocks bash tampering, surfaces review state, and self-heals missing tables", async () => {
    const repoDir = makeTempDir("pi-sdb-peer-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi", "data"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, ".pi", "data", "pi-config-review-state.jsonl"), `${JSON.stringify({ status: "clean", cycle: 4, tests_passed: true })}\n`);

    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      withSupervisedPeerEnv("1", () => {
        process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w1-12345678";
        assert.equal(getProjectStateDbPath(repoDir), path.join(repoDir, ".pi", "data", "state.db"));
        assert.equal(getWorktreeStateDbPath(repoDir), path.join(repoDir, ".pi", "run", "state.db"));
        // Fresh peer .pi/run/state.db must not import legacy .pi/data review state
        assert.equal(readReviewState(repoDir).status, "none");
        markNeedsReview(repoDir);
      });
      assert.equal(collectReview(repoDir).status, "needed");
    } finally {
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME; else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }

    for (const cmd of [`sqlite3 .pi/run/state.db "UPDATE kv_state SET payload='{}'"`, `rm -f .pi/run/state.db`, `echo '{}' > .pi/run/state.db`]) {
      assert.equal((await evaluateBashPolicy({ command: cmd, cwd: repoDir, hasTimeout: false, inContainer: true, isSubagentChild: false }))?.action, "block");
    }

    // Self-heals missing embeddings/kv_state tables when schema_version is current
    const healRepo = makeTempDir("pi-sdb-heal-");
    fs.mkdirSync(path.join(healRepo, ".git"), { recursive: true });
    const dbPath = getProjectStateDbPath(healRepo);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); CREATE TABLE embedding_meta (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT NOT NULL, dim INTEGER NOT NULL, pooling TEXT NOT NULL, updated_at TEXT NOT NULL);`);
    raw.prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)").run(CURRENT_SCHEMA_VERSION, new Date().toISOString());
    raw.close();
    try {
      const db = openStateDb(dbPath);
      const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
      assert.equal(tables.has("embeddings") && tables.has("kv_state"), true);
      assert.equal(pruneEmbeddings(healRepo, [{ text: "remember", category: "lesson" }]), 0);
    } finally {
      closeStateDb(dbPath);
    }
  });

  it("honors PI_COMS_DIR in resolveComsDir and inspectLiveComsPeers (incl. inside Podman containers)", () => {
    const repoDir = makeTempDir("pi-coms-dir-repo-"), globalDir = makeTempDir("pi-coms-dir-global-"), comsDir = makeTempDir("pi-coms-dir-val-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const globalSettings = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalSettings, JSON.stringify({ coms_dir: "" }));
    setGlobalSettingsPath(globalSettings);
    clearSettingsCache();

    const agentsDir = path.join(comsDir, "projects", "demo", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    const sockPath = path.join(comsDir, "demo.sock");
    fs.writeFileSync(sockPath, "");
    fs.writeFileSync(path.join(agentsDir, "peer-a.json"), JSON.stringify({ name: "peer-a", cwd: repoDir, pid: process.pid, endpoint: sockPath, heartbeat_at: new Date().toISOString() }));

    const prevComsDir = process.env.PI_COMS_DIR, prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      delete process.env.PI_COMS_CONTAINER_NAME;
      process.env.PI_COMS_DIR = comsDir;
      assert.equal(resolveComsDir(repoDir), comsDir);
      assert.equal(inspectLiveComsPeers(repoDir).peers[0]?.name, "peer-a");

      // Container-injected PI_COMS_DIR beats mirrored global coms_dir
      fs.writeFileSync(globalSettings, JSON.stringify({ coms_dir: "~/custom-host-coms" }));
      clearSettingsCache();
      process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w1-12345678";
      assert.equal(resolveComsDir(repoDir), comsDir);
    } finally {
      if (prevComsDir === undefined) delete process.env.PI_COMS_DIR; else process.env.PI_COMS_DIR = prevComsDir;
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME; else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });
});
