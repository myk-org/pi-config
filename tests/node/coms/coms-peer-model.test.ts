/**
 * Unit tests for per-peer model/provider selection across native + Podman COMS peers,
 * env scrubbing, peer revival, async-agent liveCtx.model fallback, and PiDash /api/peers (#1770).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildPeerSpawn, formatPeerDetailLines, isValidPeerModelToken, listStoppedSupervisedPeers } from "../../../extensions/coms/coms-peers.js";
import { ComsRegistry } from "../../../extensions/coms/coms-registry.js";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.js";
import { attachSupervisionMeta, registerComs, resolvePeerModelOverride } from "../../../extensions/coms/coms-wrapper.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { collectPeers } from "../../../scripts/pidash-api.js";
import { buildPodmanRunArgs, isValidPeerModelToken as isValidPodmanModelToken } from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const SUPERVISOR_SCRIPT = join(process.cwd(), "scripts", "coms-peer-supervisor.mjs");
const ENTRYPOINT_SCRIPT = join(process.cwd(), "scripts", "podman-peer-entrypoint.sh");

const tempDirs: string[] = [];
const spawnedChildren: ChildProcess[] = [];

function mkTmp(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const child of spawnedChildren) {
    try { child.kill("SIGKILL"); } catch { /* gone */ }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  const pi = {
    registerFlag() {},
    getFlag() { return undefined; },
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    registerTool(def: any) { tools.set(def.name, def); },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    on(event: string, fn: (e: unknown, ctx: any) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    sendMessage() {},
    appendEntry() {},
    events: new EventEmitter(),
  } as any;
  return { pi, tools, handlers };
}

describe("COMS peer model/provider support (#1770)", { concurrency: false }, () => {
  it("validates and appends --provider and --model in buildPeerSpawn", () => {
    const sup = "/opt/pi-config/scripts/coms-peer-supervisor.mjs";
    assert.equal(isValidPeerModelToken("google"), true);
    assert.equal(isValidPeerModelToken("anthropic/claude-sonnet-4"), true);
    assert.equal(isValidPodmanModelToken("gemini-4-carbon"), true);

    const ok = buildPeerSpawn(sup, {
      cname: "worker-1",
      project: "proj",
      cwd: "/repo",
      provider: "google",
      model: "gemini-4-carbon",
    });
    assert.deepEqual(ok, {
      ok: true,
      command: [
        "node",
        sup,
        "worker-1",
        "--project", "proj",
        "--cwd", "/repo",
        "--provider", "google",
        "--model", "gemini-4-carbon",
      ],
    });

    const slashed = buildPeerSpawn(sup, {
      cname: "worker-2",
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
    });
    assert.equal(slashed.ok, true);
    if (slashed.ok) {
      assert.equal(slashed.command[slashed.command.indexOf("--provider") + 1], "openrouter");
      assert.equal(slashed.command[slashed.command.indexOf("--model") + 1], "anthropic/claude-sonnet-4");
    }

    for (const bad of ["-evil", "--flag", "has space", "line\nbreak", "nul\x00byte", "tab\there"]) {
      assert.equal(buildPeerSpawn(sup, { cname: "w", provider: bad }).ok, false, `provider:${JSON.stringify(bad)}`);
      assert.equal(buildPeerSpawn(sup, { cname: "w", model: bad }).ok, false, `model:${JSON.stringify(bad)}`);
    }
  });

  it("resolves and validates model overrides against ctx.modelRegistry before spawning", async () => {
    const registry = {
      getAvailable: () => [
        { provider: "google", id: "gemini-4-neon" },
        { provider: "google", id: "gemini-4-carbon" },
        { provider: "anthropic", id: "claude-sonnet-4" },
        { provider: "vertex", id: "claude-sonnet-4" },
        { provider: "openrouter", id: "meta-llama/llama-4" },
      ],
    };

    // Omitted / empty → no override
    assert.deepEqual(resolvePeerModelOverride(undefined, { modelRegistry: registry }), { ok: true });
    assert.deepEqual(resolvePeerModelOverride("   ", { modelRegistry: registry }), { ok: true });

    // Explicit provider/model-id
    assert.deepEqual(
      resolvePeerModelOverride("google/gemini-4-carbon", { modelRegistry: registry }),
      { ok: true, provider: "google", model: "gemini-4-carbon" },
    );
    // Explicit with slashed model ID
    assert.deepEqual(
      resolvePeerModelOverride("openrouter/meta-llama/llama-4", { modelRegistry: registry }),
      { ok: true, provider: "openrouter", model: "meta-llama/llama-4" },
    );
    // Bare slashed model ID unique match
    assert.deepEqual(
      resolvePeerModelOverride("meta-llama/llama-4", { modelRegistry: registry }),
      { ok: true, provider: "openrouter", model: "meta-llama/llama-4" },
    );
    // Bare model ID prefers caller's active provider
    assert.deepEqual(
      resolvePeerModelOverride("claude-sonnet-4", {
        model: { provider: "vertex", id: "claude-sonnet-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "vertex", model: "claude-sonnet-4" },
    );
    // Bare model ID falls back to unique match when active provider doesn't have it
    assert.deepEqual(
      resolvePeerModelOverride("gemini-4-carbon", {
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "google", model: "gemini-4-carbon" },
    );
    // Ambiguous bare model ID fails fast
    const ambig = resolvePeerModelOverride("claude-sonnet-4", {
      model: { provider: "google", id: "gemini-4-neon" },
      modelRegistry: registry,
    });
    assert.equal(ambig.ok, false);
    if (!ambig.ok) assert.match(ambig.message, /ambiguous/i);

    // Unknown model fails fast
    const unknown = resolvePeerModelOverride("google/nonexistent", { modelRegistry: registry });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.match(unknown.message, /unknown or unavailable/i);

    // Invalid syntax fails fast
    for (const bad of ["-model", "google/bad model", "google/", "/gemini", "bad\nmodel"]) {
      assert.equal(resolvePeerModelOverride(bad, { modelRegistry: registry }).ok, false, bad);
    }

    // Missing registry fails fast
    assert.equal(resolvePeerModelOverride("google/gemini-4-carbon", {}).ok, false);

    // End-to-end coms_peer_spawn passes --provider/--model without mutating settings.json
    const root = mkTmp("coms-peer-model-spawn-");
    const comsDir = join(root, "coms");
    const settingsPath = join(root, "pi-config-settings.json");
    writeFileSync(settingsPath, JSON.stringify({ coms_peer_sandbox: "off" }));
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();
    try {
      const spawned: string[][] = [];
      const spawnStub = ((_cmd: string, args: readonly string[]) => {
        spawned.push([...args]);
        return Object.assign(new EventEmitter(), { pid: 41000 + spawned.length, unref: () => {} });
      }) as any;
      const { pi, tools } = makeFakePi();
      withSubagentChildEnv(undefined, () => {
        registerComs(pi, { comsDir, registerSignalHandlers: false, spawnProcess: spawnStub });
      });

      const badRes = await tools.get("coms_peer_spawn")!.execute(
        "c-bad",
        { cname: "bad-p", project: "demo", cwd: root, model: "unknown/model" },
        undefined,
        undefined,
        { cwd: root, model: { provider: "google", id: "gemini-4-neon" }, modelRegistry: registry },
      );
      assert.equal(badRes.details?.ok, false);
      assert.equal(spawned.length, 0);

      const okRes = await tools.get("coms_peer_spawn")!.execute(
        "c-ok",
        { cname: "carbon-p", project: "demo", cwd: root, model: "gemini-4-carbon" },
        undefined,
        undefined,
        { cwd: root, model: { provider: "google", id: "gemini-4-neon" }, modelRegistry: registry },
      );
      assert.equal(okRes.details?.ok, true);
      assert.equal(spawned.length, 1);
      assert.equal(spawned[0]![spawned[0]!.indexOf("--provider") + 1], "google");
      assert.equal(spawned[0]![spawned[0]!.indexOf("--model") + 1], "gemini-4-carbon");
      assert.equal(existsSync(join(root, ".pi", "settings.json")), false);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    }
  });

  it("preserves peer provider/model on revivePeer from stopped rows and supervision records", async () => {
    const root = mkTmp("coms-peer-model-revive-");
    const comsDir = join(root, "coms");
    const peersDir = join(comsDir, "peers");
    mkdirSync(peersDir, { recursive: true });
    const settingsPath = join(root, "pi-config-settings.json");
    writeFileSync(settingsPath, JSON.stringify({ coms_peer_sandbox: "off" }));
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();

    const stoppedRecord = {
      cname: "revive-me",
      project: "demo",
      cwd: root,
      purpose: "work",
      provider: "google",
      model: "gemini-4-carbon",
      piSessionId: "sess-123",
      startedAt: "2026-01-01T00:00:00.000Z",
      exitedAt: "2026-01-01T00:10:00.000Z",
      exitCode: 0,
    };
    writeFileSync(join(peersDir, "revive-me@demo.json"), JSON.stringify(stoppedRecord));

    const stoppedRows = listStoppedSupervisedPeers([stoppedRecord], []);
    assert.equal(stoppedRows.length, 1);
    assert.equal(stoppedRows[0]!.provider, "google");
    assert.equal(stoppedRows[0]!.model, "gemini-4-carbon");

    try {
      const spawned: string[][] = [];
      const spawnStub = ((_cmd: string, args: readonly string[]) => {
        spawned.push([...args]);
        return Object.assign(new EventEmitter(), { pid: 42000 + spawned.length, unref: () => {} });
      }) as any;
      const { pi } = makeFakePi();
      let registered!: ReturnType<typeof registerComs>;
      withSubagentChildEnv(undefined, () => {
        registered = registerComs(pi, { comsDir, registerSignalHandlers: false, spawnProcess: spawnStub });
      });

      // 1. Revive via stoppedRow from listStoppedSupervisedPeers
      const r1 = await registered.revivePeer(stoppedRows[0]!);
      assert.equal(r1.ok, true);
      assert.equal(spawned[0]![spawned[0]!.indexOf("--provider") + 1], "google");
      assert.equal(spawned[0]![spawned[0]!.indexOf("--model") + 1], "gemini-4-carbon");

      // 2. Revive via minimal row omitting provider/model recovers both from supervision record
      const { pi: pi2 } = makeFakePi();
      let registered2!: ReturnType<typeof registerComs>;
      withSubagentChildEnv(undefined, () => {
        registered2 = registerComs(pi2, { comsDir, registerSignalHandlers: false, spawnProcess: spawnStub });
      });
      const r2 = await registered2.revivePeer({
        project: "demo",
        name: "revive-me",
        pid: null,
        cwd: root,
        purpose: "work",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(r2.ok, true);
      assert.equal(spawned[1]![spawned[1]!.indexOf("--provider") + 1], "google");
      assert.equal(spawned[1]![spawned[1]!.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    }
  });

  it("supervisor parses --provider/--model, persists state, forwards CLI flags, scrubs parent model env vars, and rejects bad values", async () => {
    const root = mkTmp("coms-sup-model-");
    const home = join(root, "home");
    const bin = join(root, "bin");
    const coms = join(root, "coms");
    const outFile = join(root, "pi-observed.json");
    const readyFile = join(root, "ready");
    for (const d of [home, bin, coms]) mkdirSync(d, { recursive: true });

    writeFileSync(
      join(bin, "pi"),
      `#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGTERM", () => process.exit(0));
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: {
    PI_MODEL: process.env.PI_MODEL ?? null,
    PI_PROVIDER: process.env.PI_PROVIDER ?? null,
    PI_PRIMARY_MODEL: process.env.PI_PRIMARY_MODEL ?? null,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER ?? null,
  },
}));
fs.writeFileSync(${JSON.stringify(readyFile)}, "ok");
setInterval(() => {}, 1000);
`,
    );
    chmodSync(join(bin, "pi"), 0o755);

    // Invalid --provider / --model fail fast with exit code 2
    const badProv = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, "p1", "--provider", "-bad"], {
      env: isolatedChildEnv(home, { PI_COMS_DIR: coms }),
      encoding: "utf8",
    });
    assert.equal(badProv.status, 2);
    const badMod = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, "p1", "--model", "bad model"], {
      env: isolatedChildEnv(home, { PI_COMS_DIR: coms }),
      encoding: "utf8",
    });
    assert.equal(badMod.status, 2);

    const recordPath = join(coms, "peers", "peer-m@proj.json");
    const child = spawn(
      process.execPath,
      [
        SUPERVISOR_SCRIPT,
        "peer-m",
        "--project", "proj",
        "--cwd", root,
        "--provider", "google",
        "--model", "gemini-4-carbon",
      ],
      {
        env: isolatedChildEnv(home, {
          PI_COMS_DIR: coms,
          PATH: `${bin}:${process.env.PATH}`,
          PI_MODEL: "leaked-parent-model",
          PI_PROVIDER: "leaked-parent-provider",
          PI_PRIMARY_MODEL: "leaked-primary-model",
        }),
        stdio: "ignore",
      },
    );
    spawnedChildren.push(child);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (!existsSync(recordPath) || !existsSync(readyFile))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(recordPath) && existsSync(readyFile), true);

    const observed = JSON.parse(readFileSync(outFile, "utf8"));
    assert.equal(observed.argv[observed.argv.indexOf("--provider") + 1], "google");
    assert.equal(observed.argv[observed.argv.indexOf("--model") + 1], "gemini-4-carbon");
    assert.equal(observed.env.PI_MODEL, null);
    assert.equal(observed.env.PI_PROVIDER, null);
    assert.equal(observed.env.PI_PRIMARY_MODEL, null);
    assert.equal(observed.env.PI_COMS_SUPERVISED_PEER, "1");

    const state = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(state.provider, "google");
    assert.equal(state.model, "gemini-4-carbon");

    const exitP = new Promise<number | null>((resolve) => child.on("exit", resolve));
    child.kill("SIGTERM");
    assert.equal(await exitP, 0);
    const finalState = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(finalState.provider, "google");
    assert.equal(finalState.model, "gemini-4-carbon");
  });

  it("buildPodmanRunArgs injects validated PI_PEER_PROVIDER/PI_PEER_MODEL and entrypoint forwards --provider/--model", () => {
    const baseOpts = {
      imageTag: "localhost/pi-peer:test12345678",
      piConfigDir: "/opt/pi-config",
      agentDir: "/tmp/agent",
      entrypointPath: ENTRYPOINT_SCRIPT,
      gitconfigSeedPath: "/tmp/gitconfig.seed",
      workspacePath: "/tmp/ws",
      comsDir: "/tmp/coms",
      cname: "pod-m",
      project: "proj",
      env: { PI_MODEL: "leaked-model", PI_PROVIDER: "leaked-provider", PI_PRIMARY_MODEL: "leaked-primary" },
    };

    const withModel = buildPodmanRunArgs({ ...baseOpts, provider: "google", model: "gemini-4-carbon" });
    assert.ok(withModel.includes("PI_PEER_PROVIDER=google"));
    assert.ok(withModel.includes("PI_PEER_MODEL=gemini-4-carbon"));
    assert.equal(withModel.some((a: string) => a.startsWith("PI_MODEL") || a.startsWith("PI_PROVIDER") || a.startsWith("PI_PRIMARY_MODEL")), false);

    const withoutModel = buildPodmanRunArgs(baseOpts);
    assert.equal(withoutModel.some((a: string) => a.startsWith("PI_PEER_PROVIDER=")), false);
    assert.equal(withoutModel.some((a: string) => a.startsWith("PI_PEER_MODEL=")), false);

    assert.throws(() => buildPodmanRunArgs({ ...baseOpts, provider: "-bad" }), /Invalid Podman peer provider/);
    assert.throws(() => buildPodmanRunArgs({ ...baseOpts, model: "bad model" }), /Invalid Podman peer model/);

    // Exercise real podman-peer-entrypoint.sh with a stub `pi` binary
    const root = mkTmp("podman-entry-model-");
    const peerHome = join(root, "home");
    const bin = join(root, "bin");
    const ws = join(root, "ws");
    const argsOut = join(root, "pi-args.json");
    for (const d of [peerHome, bin, ws]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(bin, "pi"),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsOut)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`,
    );
    chmodSync(join(bin, "pi"), 0o755);

    const okEntry = spawnSync("bash", [ENTRYPOINT_SCRIPT], {
      cwd: ws,
      env: isolatedChildEnv(peerHome, {
        PATH: `${bin}:${process.env.PATH}`,
        PI_PEER_HOME: peerHome,
        PI_PEER_CNAME: "pod-m",
        PI_PEER_PROJECT: "proj",
        PI_PEER_PROVIDER: "google",
        PI_PEER_MODEL: "gemini-4-carbon",
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(okEntry.status, 0, okEntry.stderr);
    const piArgs = JSON.parse(readFileSync(argsOut, "utf8"));
    assert.equal(piArgs[piArgs.indexOf("--provider") + 1], "google");
    assert.equal(piArgs[piArgs.indexOf("--model") + 1], "gemini-4-carbon");

    const badEntry = spawnSync("bash", [ENTRYPOINT_SCRIPT], {
      cwd: ws,
      env: isolatedChildEnv(peerHome, {
        PATH: `${bin}:${process.env.PATH}`,
        PI_PEER_HOME: peerHome,
        PI_PEER_CNAME: "pod-m",
        PI_PEER_PROJECT: "proj",
        PI_PEER_MODEL: "-injected",
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(badEntry.status, 2);
  });

  it("spawnAsyncAgent falls back omitted parentModelId/parentProvider to liveCtx.model while honoring explicit overrides", () => {
    const cwd = mkTmp("async-live-model-");
    const settingsPath = join(cwd, "pi-config-settings.json");
    writeFileSync(settingsPath, "{}");
    const prevInterval = global.setInterval;
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();
    try {
      global.setInterval = (() => ({ unref() {} })) as any;
      const { pi, handlers } = makeFakePi();
      let api!: ReturnType<typeof registerAsyncAgents>;
      withSubagentChildEnv(undefined, () => {
        api = registerAsyncAgents(pi, () => {}, {
          spawnProcess: (() => Object.assign(new EventEmitter(), { pid: 55001, unref: () => {} })) as any,
        });
      });
      handlers.get("session_start")![0]({}, {
        cwd,
        model: { provider: "google", id: "gemini-4-carbon", contextWindow: 1_000_000 },
        sessionManager: { getCwd: () => cwd, getSessionId: () => "peer-sess" },
      });

      const worker = { name: "worker", source: "user", systemPrompt: "" } as any;

      // 1. Omitted parentModelId/parentProvider (like cron, dream w/o internal_operations_model, pr-retro)
      const inherited = api.spawnAsyncAgent("worker", "check status", cwd, [worker], { name: "CronJob" });
      assert.equal(inherited.error, undefined);
      const inheritedCfg = JSON.parse(readFileSync(join(cwd, ".pi", "tmp", `async-cfg-${inherited.id}.json`), "utf8"));
      assert.equal(inheritedCfg.piArgs[inheritedCfg.piArgs.indexOf("--provider") + 1], "google");
      assert.equal(inheritedCfg.piArgs[inheritedCfg.piArgs.indexOf("--model") + 1], "gemini-4-carbon");

      // 2. Explicit override still wins
      const overridden = api.spawnAsyncAgent("worker", "override job", cwd, [worker], {
        explicit: { provider: "anthropic", model: "claude-sonnet-4" },
      });
      assert.equal(overridden.error, undefined);
      const overriddenCfg = JSON.parse(readFileSync(join(cwd, ".pi", "tmp", `async-cfg-${overridden.id}.json`), "utf8"));
      assert.equal(overriddenCfg.piArgs[overriddenCfg.piArgs.indexOf("--provider") + 1], "anthropic");
      assert.equal(overriddenCfg.piArgs[overriddenCfg.piArgs.indexOf("--model") + 1], "claude-sonnet-4");

      // 3. Partial caller parentModelId for a different model does NOT cross-pair unrelated liveCtx.model.provider
      const partial = api.spawnAsyncAgent("worker", "dream bare model", cwd, [worker], {
        parentModelId: "claude-haiku-4",
      });
      assert.equal(partial.error, undefined);
      const partialCfg = JSON.parse(readFileSync(join(cwd, ".pi", "tmp", `async-cfg-${partial.id}.json`), "utf8"));
      assert.equal(partialCfg.piArgs[partialCfg.piArgs.indexOf("--model") + 1], "claude-haiku-4");
      assert.equal(partialCfg.piArgs.includes("--provider"), false);
    } finally {
      global.setInterval = prevInterval;
      setGlobalSettingsPath(null);
      clearSettingsCache();
    }
  });

  it("exposes active & requested peer provider/model on /api/peers, buildPidashComsPeersPayload, and formatPeerDetailLines", () => {
    const root = mkTmp("pidash-peer-model-");
    const comsDir = join(root, "coms");
    const reg = new ComsRegistry(comsDir);
    const now = 1_750_000_000_000;
    const mkSock = (name: string) => {
      const p = join(comsDir, "sockets", `${name}.sock`);
      mkdirSync(join(comsDir, "sockets"), { recursive: true });
      writeFileSync(p, "");
      return p;
    };

    // Peer 1: live peer with matching supervision record (active + requested provider/model)
    reg.writeEntryAtomic({
      coms_session_id: "s-1",
      name: "carbon-peer",
      purpose: "benchmark",
      provider: "google",
      model: "gemini-4-carbon",
      color: "#fff",
      pid: process.pid,
      endpoint: mkSock("s-1"),
      cwd: root,
      started_at: new Date(now).toISOString(),
      heartbeat_at: new Date(now).toISOString(),
      explicit: false,
      version: 1,
      pi_session_id: "pi-sess-1",
    }, "demo");

    // Peer 2: live peer whose supervision record has a different childPid (stale record must NOT leak model)
    reg.writeEntryAtomic({
      coms_session_id: "s-2",
      name: "plain-peer",
      purpose: "default",
      model: "gemini-4-neon",
      color: "#fff",
      pid: process.pid,
      endpoint: mkSock("s-2"),
      cwd: root,
      started_at: new Date(now).toISOString(),
      heartbeat_at: new Date(now).toISOString(),
      explicit: false,
      version: 1,
    }, "demo");

    mkdirSync(reg.peersDir(), { recursive: true });
    writeFileSync(join(reg.peersDir(), "carbon-peer@demo.json"), JSON.stringify({
      cname: "carbon-peer",
      project: "demo",
      childPid: process.pid,
      provider: "google",
      model: "gemini-4-carbon",
      piSessionId: "pi-sess-1",
      startedAt: new Date(now).toISOString(),
    }));
    writeFileSync(join(reg.peersDir(), "plain-peer@demo.json"), JSON.stringify({
      cname: "plain-peer",
      project: "demo",
      childPid: 99999999,
      provider: "stale-prov",
      model: "stale-model",
      startedAt: new Date(now).toISOString(),
    }));

    const apiSummary = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: root,
        now: () => now,
      },
      "demo",
      root,
    );
    const carbon = apiSummary.peers.find((p) => p.name === "carbon-peer");
    const plain = apiSummary.peers.find((p) => p.name === "plain-peer");
    assert.ok(carbon && plain);
    assert.equal(carbon.provider, "google");
    assert.equal(carbon.model, "gemini-4-carbon");
    assert.equal(carbon.requestedProvider, "google");
    assert.equal(carbon.requestedModel, "gemini-4-carbon");
    assert.equal(plain.provider, null);
    assert.equal(plain.model, "gemini-4-neon");
    assert.equal(plain.requestedProvider, null);
    assert.equal(plain.requestedModel, null);

    // attachSupervisionMeta + buildPidashComsPeersPayload + formatPeerDetailLines parity
    const enriched = attachSupervisionMeta(reg.readLiveRows(now), reg.readSupervisionRecords());
    const payload = buildPidashComsPeersPayload({
      rows: enriched,
      cards: [],
      supervisedKeys: new Set(["demo::carbon-peer"]),
      self: null,
      scope: "project",
      ownProject: "demo",
    });
    const uiCarbon = payload.peers.find((p) => p.name === "carbon-peer");
    assert.ok(uiCarbon);
    assert.equal(uiCarbon.provider, "google");
    assert.equal(uiCarbon.model, "gemini-4-carbon");
    assert.equal(uiCarbon.requestedProvider, "google");
    assert.equal(uiCarbon.requestedModel, "gemini-4-carbon");

    const carbonRow = enriched.find((r) => r.name === "carbon-peer")!;
    assert.match(formatPeerDetailLines(carbonRow).join("\n"), /model\s+google\/gemini-4-carbon/);
  });
});
