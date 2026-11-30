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
    on(name: string, fn: (...args: any[]) => any) {
      events.push({ name, fn });
    },
    registerTool(def: any) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    registerFlag() {},
    registerMessageRenderer() {},
    sendMessage() {},
    getFlag() {
      return undefined;
    },
    events: {
      on(name: string, fn: (data: unknown) => void) {
        const list = busListeners.get(name) ?? [];
        list.push(fn);
        busListeners.set(name, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(name: string, data: unknown) {
        for (const fn of busListeners.get(name) ?? []) {
          fn(data);
        }
      },
    },
  };
  return { pi, events, tools, commands };
}

function withSupervisedPeerEnv<T>(value: string | undefined, fn: () => T): T {
  const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
  const prevSubagent = process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_SUBAGENT_CHILD;
  if (value === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
  else process.env.PI_COMS_SUPERVISED_PEER = value;
  const restore = () => {
    if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
    else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
    if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
    else process.env.PI_SUBAGENT_CHILD = prevSubagent;
  };
  try {
    const out = fn();
    if (out && typeof (out as unknown as PromiseLike<unknown>).then === "function") {
      return (out as unknown as Promise<unknown>).finally(restore) as unknown as T;
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

afterEach(() => {
  setGlobalSettingsPath(null);
  clearSettingsCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Supervised COMS peer (PI_COMS_SUPERVISED_PEER=1) background/control guards (#1606)", () => {
  it("detects subagent children or supervised COMS peers via isHeadlessChildSession", () => {
    assert.equal(isHeadlessChildSession({}), false);
    assert.equal(isHeadlessChildSession({ PI_SUBAGENT_CHILD: "0", PI_COMS_SUPERVISED_PEER: "0" }), false);
    assert.equal(isHeadlessChildSession({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isHeadlessChildSession({ PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, { PI_COMS_SUPERVISED_PEER: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, { PI_SUBAGENT_CHILD: "1" }), false);
    assert.equal(hasInteractiveTui({ hasUI: true, mode: "tui" }, {}), true);
  });

  it("registers statuspage read-only status without session hooks when PI_COMS_SUPERVISED_PEER=1", async () => {
    await withSupervisedPeerEnv("1", async () => {
      const { pi, events, tools } = makeFakePi();
      let spawned = false;
      registerDaemonManageTool(pi);
      registerStatuspage(pi, {
        lockfilePath: path.join(makeTempDir("pi-sp-lock-"), "statuspage.json"),
        probeHealthFn: async () => ({ status: "ok", ok: true, pid: 999, hub: true, repos: 2, port: 19290 }),
        spawnServerFn: () => {
          spawned = true;
          return 12345;
        },
      });
      assert.equal(events.length, 0);
      assert.equal(spawned, false);

      const tool = tools.get("daemon_manage");
      const statusRes = await tool.execute("c-sp-status", { name: "statuspage", action: "status" }, undefined, undefined, {});
      assert.equal(statusRes.isError, undefined);
      assert.equal(statusRes.details.ok, true);
      assert.equal(spawned, false);

      const startRes = await tool.execute("c-sp-start", { name: "statuspage", action: "start" }, undefined, undefined, {});
      assert.equal(startRes.isError, true);
      assert.equal(spawned, false);
    });
  });

  it("registers statuspage session hooks normally when PI_COMS_SUPERVISED_PEER is unset", () => {
    withSupervisedPeerEnv(undefined, () => {
      const { pi, events, commands } = makeFakePi();
      registerStatuspage(pi);
      assert.equal(commands.has("statuspage"), true);
      assert.ok(events.some((e) => e.name === "session_start"));
    });
  });

  it("skips registerDreaming completely when PI_COMS_SUPERVISED_PEER=1", () => {
    withSupervisedPeerEnv("1", () => {
      const { pi, events, tools } = makeFakePi();
      registerDreaming(pi, () => ({ id: "noop" }));
      assert.equal(events.length, 0);
      assert.equal(tools.size, 0);
    });
  });

  it("registers dreaming normally when PI_COMS_SUPERVISED_PEER is unset", () => {
    withSupervisedPeerEnv(undefined, () => {
      const { pi, events, tools } = makeFakePi();
      registerDreaming(pi, () => ({ id: "noop" }));
      assert.ok(events.length > 0);
      assert.equal(tools.has("memory_dream"), true);
    });
  });

  it("skips review-learning distillation watcher under PI_COMS_SUPERVISED_PEER=1 while keeping recall hooks", () => {
    const peerResult = withSupervisedPeerEnv("1", () => {
      const { pi, events } = makeFakePi();
      createReviewLearning().register(pi);
      return events;
    });
    const orchResult = withSupervisedPeerEnv(undefined, () => {
      const { pi, events } = makeFakePi();
      createReviewLearning().register(pi);
      return events;
    });
    assert.ok(peerResult.some((e) => e.name === "before_agent_start"), "supervised peer keeps recall prompt injection");
    const peerToolResults = peerResult.filter((e) => e.name === "tool_result").length;
    const orchToolResults = orchResult.filter((e) => e.name === "tool_result").length;
    assert.equal(peerToolResults, orchToolResults - 1, "Part A distillation watcher omitted for supervised peer");
  });

  it("isolates per-worktree state.db under .pi/run inside containerized Podman peers", () => {
    const repoDir = makeTempDir("pi-sdb-peer-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      withSupervisedPeerEnv("1", () => {
        process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w1-12345678";
        assert.equal(getProjectStateDbPath(repoDir), path.join(repoDir, ".pi", "data", "state.db"));
        assert.equal(getWorktreeStateDbPath(repoDir), path.join(repoDir, ".pi", "run", "state.db"));
      });
      withSupervisedPeerEnv(undefined, () => {
        delete process.env.PI_COMS_CONTAINER_NAME;
        assert.equal(getWorktreeStateDbPath(repoDir), path.join(repoDir, ".pi", "data", "state.db"));
      });
    } finally {
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("blocks bash tampering against peer-isolated .pi/run/state.db", async () => {
    const repoDir = makeTempDir("pi-bp-run-db-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    for (const cmd of [
      `sqlite3 .pi/run/state.db "UPDATE kv_state SET payload='{}'"`,
      `rm -f .pi/run/state.db`,
      `echo '{}' > .pi/run/state.db`,
    ]) {
      const res = await evaluateBashPolicy({
        command: cmd,
        cwd: repoDir,
        hasTimeout: false,
        inContainer: true,
        isSubagentChild: false,
      });
      assert.equal(res?.action, "block", `expected bash-policy block for: ${cmd}`);
    }
  });

  it("does not import legacy .pi/data review files into a fresh peer .pi/run/state.db", () => {
    const repoDir = makeTempDir("pi-legacy-peer-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, ".pi", "data"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, ".pi", "data", "pi-config-review-state.jsonl"),
      `${JSON.stringify({ status: "clean", cycle: 4, tests_passed: true })}\n`,
    );
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      withSupervisedPeerEnv("1", () => {
        process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w2-87654321";
        const state = readReviewState(repoDir);
        assert.equal(state.status, "none");
        assert.equal(state.cycle, 0);
      });
    } finally {
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("surfaces peer review state from .pi/run/state.db via PiDash collectReview", () => {
    const repoDir = makeTempDir("pi-pidash-peer-rev-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      withSupervisedPeerEnv("1", () => {
        process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w3-11223344";
        markNeedsReview(repoDir);
      });
      const apiReview = collectReview(repoDir);
      assert.equal(apiReview.status, "needed");
    } finally {
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("skips registerPrRetro completely when PI_COMS_SUPERVISED_PEER=1", () => {
    withSupervisedPeerEnv("1", () => {
      const { pi, events } = makeFakePi();
      registerPrRetro(pi, () => ({ id: "noop" }), { argv: ["node", "pi"] });
      assert.equal(events.length, 0);
    });
  });

  it("registers PR retro hooks normally when PI_COMS_SUPERVISED_PEER is unset", () => {
    withSupervisedPeerEnv(undefined, () => {
      const { pi, events } = makeFakePi();
      registerPrRetro(pi, () => ({ id: "noop" }), { argv: ["node", "pi"] });
      assert.ok(events.some((e) => e.name === "tool_result"));
    });
  });

  it("skips registerCron completely when PI_COMS_SUPERVISED_PEER=1", () => {
    withSupervisedPeerEnv("1", () => {
      const { pi, events, tools } = makeFakePi();
      const handle = registerCron(pi, () => ({ id: "noop" }));
      assert.equal(events.length, 0);
      assert.equal(tools.size, 0);
      assert.deepEqual(handle.getCronTasks(), []);
      const scopeRes = handle.setScope("x", "project");
      assert.equal(scopeRes.ok, false);
      assert.match(scopeRes.error ?? "", /supervised COMS peer/i);
    });
  });

  it("registers cron normally when PI_COMS_SUPERVISED_PEER is unset", () => {
    withSupervisedPeerEnv(undefined, () => {
      const { pi, tools } = makeFakePi();
      registerCron(pi, () => ({ id: "noop" }));
      assert.equal(tools.has("cron_manage"), true);
    });
  });

  it("skips coms_peer_spawn/coms_peer_kill registration when PI_COMS_SUPERVISED_PEER=1 while keeping coms_peers", () => {
    const comsDir = makeTempDir("pi-coms-sup-guard-");
    withSupervisedPeerEnv("1", () => {
      const { pi, tools } = makeFakePi();
      registerComs(pi, { comsDir });
      assert.equal(tools.has("coms_peers"), true);
      assert.equal(tools.has("coms_peer_spawn"), false);
      assert.equal(tools.has("coms_peer_kill"), false);
    });
  });

  it("registers coms_peer_spawn/coms_peer_kill normally when PI_COMS_SUPERVISED_PEER is unset", () => {
    const comsDir = makeTempDir("pi-coms-orch-guard-");
    withSupervisedPeerEnv(undefined, () => {
      const { pi, tools } = makeFakePi();
      registerComs(pi, { comsDir });
      assert.equal(tools.has("coms_peers"), true);
      assert.equal(tools.has("coms_peer_spawn"), true);
      assert.equal(tools.has("coms_peer_kill"), true);
    });
  });

  it("refuses coms_peer_spawn/coms_peer_kill execution if PI_COMS_SUPERVISED_PEER becomes 1 at runtime", async () => {
    const comsDir = makeTempDir("pi-coms-rt-guard-");
    const { pi, tools } = makeFakePi();
    withSupervisedPeerEnv(undefined, () => {
      registerComs(pi, { comsDir });
    });

    await withSupervisedPeerEnv("1", async () => {
      const spawnRes = await tools.get("coms_peer_spawn").execute("c1", { cname: "nested" });
      assert.equal(spawnRes.isError, true);
      assert.equal(spawnRes.details.blocked, true);
      assert.match(spawnRes.content[0].text, /supervised COMS peers/i);

      const killRes = await tools.get("coms_peer_kill").execute("c2", { name: "sibling" });
      assert.equal(killRes.isError, true);
      assert.equal(killRes.details.blocked, true);
      assert.match(killRes.content[0].text, /supervised COMS peers/i);
    });
  });

  it("blocks mutating daemon_manage actions under PI_COMS_SUPERVISED_PEER=1 while permitting status", async () => {
    const { pi, tools } = makeFakePi();
    const calledActions: string[] = [];
    registerDaemonCommand(pi, "pidash", true, "pidash_enable", undefined, async (action) => {
      calledActions.push(action);
      return { ok: true, text: `pidash ${action} ok` };
    });
    withSupervisedPeerEnv("1", () => {
      registerDaemonManageTool(pi);
    });
    const tool = tools.get("daemon_manage");
    assert.ok(tool);

    await withSupervisedPeerEnv("1", async () => {
      for (const action of ["start", "stop", "restart"] as const) {
        const res = await tool.execute(`c-${action}`, { name: "pidash", action }, undefined, undefined, {});
        assert.equal(res.isError, true);
        assert.equal(res.details.blocked, true);
        assert.match(res.content[0].text, /supervised COMS peers/i);
      }
      assert.deepEqual(calledActions, []);

      const statusRes = await tool.execute("c-status", { name: "pidash", action: "status" }, undefined, undefined, {});
      assert.equal(statusRes.isError, undefined);
      assert.equal(statusRes.details.ok, true);
      assert.deepEqual(calledActions, ["status"]);
    });

    await withSupervisedPeerEnv(undefined, async () => {
      const restartRes = await tool.execute("c-restart-ok", { name: "pidash", action: "restart" }, undefined, undefined, {});
      assert.equal(restartRes.isError, undefined);
      assert.equal(restartRes.details.ok, true);
      assert.deepEqual(calledActions, ["status", "restart"]);
    });
  });

  it("honors PI_COMS_DIR in resolveComsDir when global settings contain empty coms_dir", () => {
    const repoDir = makeTempDir("pi-coms-empty-repo-");
    const globalDir = makeTempDir("pi-coms-empty-global-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const globalSettings = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalSettings, JSON.stringify({ coms_dir: "" }));
    setGlobalSettingsPath(globalSettings);
    clearSettingsCache();

    const prevComsDir = process.env.PI_COMS_DIR;
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      delete process.env.PI_COMS_CONTAINER_NAME;
      process.env.PI_COMS_DIR = "/tmp/host-injected-coms";
      assert.equal(resolveComsDir(repoDir), "/tmp/host-injected-coms");
    } finally {
      if (prevComsDir === undefined) delete process.env.PI_COMS_DIR;
      else process.env.PI_COMS_DIR = prevComsDir;
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("prefers container-injected PI_COMS_DIR over mirrored coms_dir inside Podman peers", () => {
    const repoDir = makeTempDir("pi-coms-ct-repo-");
    const globalDir = makeTempDir("pi-coms-ct-global-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const globalSettings = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalSettings, JSON.stringify({ coms_dir: "~/custom-host-coms" }));
    setGlobalSettingsPath(globalSettings);
    clearSettingsCache();

    const prevComsDir = process.env.PI_COMS_DIR;
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      process.env.PI_COMS_CONTAINER_NAME = "pi-peer-proj-w1-12345678";
      const containerComsDir = path.join(globalDir, "container-coms");
      process.env.PI_COMS_DIR = containerComsDir;
      assert.equal(resolveComsDir(repoDir), containerComsDir);
    } finally {
      if (prevComsDir === undefined) delete process.env.PI_COMS_DIR;
      else process.env.PI_COMS_DIR = prevComsDir;
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("honors PI_COMS_DIR in inspectLiveComsPeers when global settings contain empty coms_dir", () => {
    const repoDir = makeTempDir("pi-wt-coms-repo-");
    const globalDir = makeTempDir("pi-wt-coms-global-");
    const comsDir = makeTempDir("pi-wt-coms-dir-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const globalSettings = path.join(globalDir, "pi-config-settings.json");
    fs.writeFileSync(globalSettings, JSON.stringify({ coms_dir: "" }));
    setGlobalSettingsPath(globalSettings);
    clearSettingsCache();

    const agentsDir = path.join(comsDir, "projects", "demo", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    const sockPath = path.join(comsDir, "demo.sock");
    fs.writeFileSync(sockPath, "");
    fs.writeFileSync(
      path.join(agentsDir, "peer-a.json"),
      JSON.stringify({
        name: "peer-a",
        cwd: repoDir,
        pid: process.pid,
        endpoint: sockPath,
        heartbeat_at: new Date().toISOString(),
      }),
    );

    const prevComsDir = process.env.PI_COMS_DIR;
    const prevContainer = process.env.PI_COMS_CONTAINER_NAME;
    try {
      delete process.env.PI_COMS_CONTAINER_NAME;
      process.env.PI_COMS_DIR = comsDir;
      const res = inspectLiveComsPeers(repoDir);
      assert.equal(res.verified, true);
      assert.equal(res.peers.length, 1);
      assert.equal(res.peers[0]?.name, "peer-a");
    } finally {
      if (prevComsDir === undefined) delete process.env.PI_COMS_DIR;
      else process.env.PI_COMS_DIR = prevComsDir;
      if (prevContainer === undefined) delete process.env.PI_COMS_CONTAINER_NAME;
      else process.env.PI_COMS_CONTAINER_NAME = prevContainer;
    }
  });

  it("self-heals missing embeddings table on startup when schema_version is already current", () => {
    const repoDir = makeTempDir("pi-sdb-heal-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const dbPath = getProjectStateDbPath(repoDir);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });

    // Simulate a pre-existing host state.db at CURRENT_SCHEMA_VERSION missing the embeddings table
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE embedding_meta (id INTEGER PRIMARY KEY CHECK (id = 1), model TEXT NOT NULL, dim INTEGER NOT NULL, pooling TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    raw
      .prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
      .run(CURRENT_SCHEMA_VERSION, new Date().toISOString());
    raw.close();

    try {
      const db = openStateDb(dbPath);
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      assert.equal(tables.has("embeddings"), true);
      assert.equal(tables.has("kv_state"), true);
      assert.equal(pruneEmbeddings(repoDir, [{ text: "remember this", category: "lesson" }]), 0);
    } finally {
      closeStateDb(dbPath);
    }
  });
});
