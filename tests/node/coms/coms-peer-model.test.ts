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
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { buildPeerInfoRow } from "../../../extensions/coms/coms-drilldown.js";
import { buildPeerSpawn, formatPeerDetailLines, isValidPeerModelToken, listStoppedSupervisedPeers } from "../../../extensions/coms/coms-peers.js";
import { openComsPeersOverlay } from "../../../extensions/coms/coms-peers-ui.js";
import { ComsRegistry, fetchWsHubSupervisionRecords, upsertWsHubSupervisionRecord } from "../../../extensions/coms/coms-registry.js";
import { buildPidashComsPeersPayload } from "../../../extensions/coms/coms-shared.js";
import { attachSupervisionMeta, registerComs, resolvePeerModelOverride } from "../../../extensions/coms/coms-wrapper.js";
import { registerAsyncAgents } from "../../../extensions/orchestrator/async-agents.js";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.js";
import { resolveComsRegistrationIdentity } from "../../../extensions/pidash/pidash.js";
import { collectPeers } from "../../../scripts/pidash-api.js";
import {
  buildPodmanRunArgs,
  isValidPeerModelToken as isValidPodmanModelToken,
  resolveProviderPassthroughEnvKeys,
} from "../../../scripts/podman-peer-image.mjs";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
import { withSubagentChildEnv } from "../helpers/subagent-env.js";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { useTestComsHub } from "../helpers/coms-ws-hub.js";

const { getHub } = useTestComsHub();

const SUPERVISOR_SCRIPT = join(process.cwd(), "scripts", "coms-peer-supervisor.mjs");
const ENTRYPOINT_SCRIPT = join(process.cwd(), "scripts", "podman-peer-entrypoint.sh");

const tempDirs: string[] = [];
const activeSupervisors = new Set<{ child: ChildProcess; cname: string; project: string }>();

function mkTmp(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

async function fetchSupervisorRecord(cname: string, project = "proj"): Promise<any | null> {
  const records = (await fetchWsHubSupervisionRecords({ wsHubUrl: getHub().wsPeerUrl, project })) ?? [];
  return records.find((r) => r?.cname === cname && (r?.project ?? "default") === project) ?? null;
}

async function stopSupervisorGracefully(child: ChildProcess, cname: string, project = "proj", timeoutMs = 4000): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  return await new Promise<number | null>((resolve) => {
    const timer = setTimeout(async () => {
      try {
        const rec = await fetchSupervisorRecord(cname, project);
        if (Number.isInteger(rec?.childPid) && rec.childPid > 0) {
          try { process.kill(rec.childPid, "SIGKILL"); } catch { /* gone */ }
        }
      } catch { /* no record */ }
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      resolve(child.exitCode);
    }, timeoutMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
  });
}

after(async () => {
  for (const entry of [...activeSupervisors]) {
    await stopSupervisorGracefully(entry.child, entry.cname, entry.project);
    activeSupervisors.delete(entry);
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeFakePi(flags: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  const pi = {
    registerFlag() {},
    getFlag(name: string) { return flags[name]; },
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    registerTool(def: any) { tools.set(def.name, def); },
    getAllTools() { return [...tools.values()].map((t) => ({ name: t.name })); },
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

function makeSupervisorHarness() {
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
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setTimeout(() => process.exit(0), 15000).unref();
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  env: {
    PI_MODEL: process.env.PI_MODEL ?? null,
    PI_PROVIDER: process.env.PI_PROVIDER ?? null,
    PI_PRIMARY_MODEL: process.env.PI_PRIMARY_MODEL ?? null,
    PI_PEER_PURPOSE: process.env.PI_PEER_PURPOSE ?? null,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER ?? null,
  },
}));
fs.writeFileSync(${JSON.stringify(readyFile)}, "ok");
setInterval(() => {}, 1000);
`,
  );
  chmodSync(join(bin, "pi"), 0o755);
  return { root, home, bin, coms, outFile, readyFile };
}

async function launchSupervisor(
  h: ReturnType<typeof makeSupervisorHarness>,
  cname: string,
  extraArgs: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ child: ChildProcess; cname: string; project: string }> {
  const project = "proj";
  const child = spawn(
    process.execPath,
    [SUPERVISOR_SCRIPT, cname, "--project", project, "--cwd", h.root, ...extraArgs],
    {
      env: isolatedChildEnv(h.home, {
        PI_COMS_DIR: h.coms,
        PI_WS_URL: getHub().wsPeerUrl,
        PATH: `${h.bin}:${process.env.PATH}`,
        ...envOverrides,
      }),
      stdio: "ignore",
    },
  );
  const tracked = { child, cname, project };
  activeSupervisors.add(tracked);
  const deadline = Date.now() + 8000;
  let rec: any = null;
  while (Date.now() < deadline) {
    rec = await fetchSupervisorRecord(cname, project);
    if (rec && existsSync(h.readyFile)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(Boolean(rec) && existsSync(h.readyFile), true, "supervisor did not start fake pi in time");
  return tracked;
}

describe("buildPeerSpawn model/provider flags (#1770)", () => {
  const sup = "/opt/pi-config/scripts/coms-peer-supervisor.mjs";

  it("appends --provider and --model flags for standard tokens", () => {
    assert.equal(isValidPeerModelToken("google"), true);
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
  });

  it("accepts slash-containing model IDs in buildPeerSpawn", () => {
    assert.equal(isValidPeerModelToken("anthropic/claude-sonnet-4"), true);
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
  });

  it("rejects control characters, whitespace, or leading dashes in provider/model tokens", () => {
    for (const bad of ["-evil", "--flag", "has space", "line\nbreak", "nul\x00byte", "tab\there"]) {
      assert.equal(buildPeerSpawn(sup, { cname: "w", provider: bad }).ok, false, `provider:${JSON.stringify(bad)}`);
      assert.equal(buildPeerSpawn(sup, { cname: "w", model: bad }).ok, false, `model:${JSON.stringify(bad)}`);
    }
  });
});

describe("resolvePeerModelOverride & coms_peer_spawn (#1770)", { concurrency: false }, () => {
  const registry = {
    getAvailable: () => [
      { provider: "google", id: "gemini-4-neon" },
      { provider: "google", id: "gemini-4-carbon" },
      { provider: "anthropic", id: "claude-sonnet-4" },
      { provider: "vertex", id: "claude-sonnet-4" },
      { provider: "openrouter", id: "meta-llama/llama-4" },
      { provider: "openrouter", id: "anthropic/claude-sonnet-4" },
      { provider: "openrouter", id: "anthropic/claude-sonnet-4.6" },
    ],
  };

  it("returns an empty override when model is omitted or blank", () => {
    assert.deepEqual(resolvePeerModelOverride(undefined, { modelRegistry: registry }), { ok: true });
    assert.deepEqual(resolvePeerModelOverride("   ", { modelRegistry: registry }), { ok: true });
  });

  it("resolves explicit provider/model-id pairs directly", () => {
    assert.deepEqual(
      resolvePeerModelOverride("google/gemini-4-carbon", { modelRegistry: registry }),
      { ok: true, provider: "google", model: "gemini-4-carbon" },
    );
    assert.deepEqual(
      resolvePeerModelOverride("openrouter/meta-llama/llama-4", { modelRegistry: registry }),
      { ok: true, provider: "openrouter", model: "meta-llama/llama-4" },
    );
  });

  it("prefers exact named provider/model over caller active provider's slashed catalog ID", () => {
    // Explicit "anthropic/claude-sonnet-4" from list_models always selects native Anthropic even for OpenRouter callers.
    assert.deepEqual(
      resolvePeerModelOverride("anthropic/claude-sonnet-4", {
        model: { provider: "openrouter", id: "meta-llama/llama-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "anthropic", model: "claude-sonnet-4" },
    );
    // OpenRouter callers can still select OpenRouter's entry explicitly via "openrouter/anthropic/claude-sonnet-4".
    assert.deepEqual(
      resolvePeerModelOverride("openrouter/anthropic/claude-sonnet-4", {
        model: { provider: "openrouter", id: "meta-llama/llama-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "openrouter", model: "anthropic/claude-sonnet-4" },
    );
  });

  it("falls back to bare resolution for slash-style catalog IDs when no exact qualified pair exists", () => {
    assert.deepEqual(
      resolvePeerModelOverride("anthropic/claude-sonnet-4.6", {
        model: { provider: "google", id: "gemini-4-neon" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "openrouter", model: "anthropic/claude-sonnet-4.6" },
    );
  });

  it("resolves bare model IDs via caller active provider first, else unique match", () => {
    assert.deepEqual(
      resolvePeerModelOverride("claude-sonnet-4", {
        model: { provider: "vertex", id: "claude-sonnet-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "vertex", model: "claude-sonnet-4" },
    );
    assert.deepEqual(
      resolvePeerModelOverride("gemini-4-carbon", {
        model: { provider: "anthropic", id: "claude-sonnet-4" },
        modelRegistry: registry,
      }),
      { ok: true, provider: "google", model: "gemini-4-carbon" },
    );
  });

  it("rejects ambiguous, unknown, malformed, or registry-less model overrides", () => {
    const ambig = resolvePeerModelOverride("claude-sonnet-4", {
      model: { provider: "google", id: "gemini-4-neon" },
      modelRegistry: registry,
    });
    assert.equal(ambig.ok, false);
    if (!ambig.ok) assert.match(ambig.message, /ambiguous/i);

    const unknown = resolvePeerModelOverride("google/nonexistent", { modelRegistry: registry });
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.match(unknown.message, /unknown or unavailable/i);

    for (const bad of ["-model", "google/bad model", "google/", "/gemini", "bad\nmodel"]) {
      assert.equal(resolvePeerModelOverride(bad, { modelRegistry: registry }).ok, false, bad);
    }
    assert.equal(resolvePeerModelOverride("google/gemini-4-carbon", {}).ok, false);
  });

  it("forwards validated --provider/--model from coms_peer_spawn without writing settings.json", async () => {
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
});

describe("revivePeer model preservation (#1770)", { concurrency: false }, () => {
  function setupReviveHarness(
    availableModels?: Array<{ provider: string; id: string }>,
    opts: { sandbox?: "off" | "podman" } = {},
  ) {
    const root = mkTmp("coms-peer-model-revive-");
    const comsDir = join(root, "coms");
    mkdirSync(comsDir, { recursive: true });
    const settingsPath = join(root, "pi-config-settings.json");
    writeFileSync(settingsPath, JSON.stringify({ coms_peer_sandbox: opts.sandbox ?? "off" }));
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();
    const spawned: string[][] = [];
    const spawnStub = ((_cmd: string, args: readonly string[]) => {
      spawned.push([...args]);
      return Object.assign(new EventEmitter(), { pid: 42000 + spawned.length, unref: () => {} });
    }) as any;
    const { pi, handlers } = makeFakePi();
    let registered!: ReturnType<typeof registerComs>;
    withSubagentChildEnv(undefined, () => {
      registered = registerComs(pi, {
        comsDir,
        wsHubUrl: getHub().wsPeerUrl,
        registerSignalHandlers: false,
        spawnProcess: spawnStub,
        ...(opts.sandbox === "podman"
          ? {
            resolvePodmanImage: async () => ({
              action: "run" as const,
              imageTag: "localhost/pi-peer:test",
              targetTag: "localhost/pi-peer:test",
              usingFallback: false,
              logPath: join(root, "build.log"),
            }),
          }
          : {}),
      });
    });
    const initLiveRegistry = async () => {
      if (!availableModels) return;
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, {
          cwd: root,
          hasUI: false,
          model: { provider: "openrouter", id: "meta-llama/llama-4" },
          modelRegistry: { getAvailable: () => availableModels },
        });
      }
    };
    const cleanup = () => {
      setGlobalSettingsPath(null);
      clearSettingsCache();
    };
    return { root, spawned, registered, initLiveRegistry, cleanup };
  }

  it("preserves provider/model from stopped rows produced by listStoppedSupervisedPeers", async () => {
    const h = setupReviveHarness();
    try {
      const stoppedRecord = {
        cname: "revive-me",
        project: "demo",
        cwd: h.root,
        purpose: "work",
        provider: "google",
        model: "gemini-4-carbon",
        piSessionId: "sess-123",
        startedAt: "2026-01-01T00:00:00.000Z",
        exitedAt: "2026-01-01T00:10:00.000Z",
        exitCode: 0,
      };
      const stoppedRows = listStoppedSupervisedPeers([stoppedRecord], []);
      assert.equal(stoppedRows.length, 1);
      assert.equal(stoppedRows[0]!.provider, "google");
      assert.equal(stoppedRows[0]!.model, "gemini-4-carbon");

      const res = await h.registered.revivePeer(stoppedRows[0]!);
      assert.equal(res.ok, true);
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--provider") + 1], "google");
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      h.cleanup();
    }
  });

  it("recovers saved provider/model from persisted supervision records when row omits them", async () => {
    const h = setupReviveHarness();
    try {
      await upsertWsHubSupervisionRecord({
        cname: "revive-rec",
        project: "demo",
        cwd: h.root,
        purpose: "work",
        provider: "google",
        model: "gemini-4-carbon",
        startedAt: "2026-01-01T00:00:00.000Z",
        exitedAt: "2026-01-01T00:10:00.000Z",
        exitCode: 0,
      }, { wsHubUrl: getHub().wsPeerUrl });
      const res = await h.registered.revivePeer({
        project: "demo",
        name: "revive-rec",
        pid: null,
        cwd: h.root,
        purpose: "work",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(res.ok, true);
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--provider") + 1], "google");
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      h.cleanup();
    }
  });

  it("refuses incomplete one-sided provider-only or model-only overrides on revival without guessing", async () => {
    const h = setupReviveHarness([
      { provider: "google", id: "gemini-4-carbon" },
      { provider: "openrouter", id: "meta-llama/llama-4" },
    ]);
    try {
      await h.initLiveRegistry();
      const provOnly = await h.registered.revivePeer({
        project: "demo",
        name: "prov-only",
        pid: null,
        cwd: h.root,
        purpose: "work",
        provider: "google",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(provOnly.ok, false);
      if (!provOnly.ok) assert.match(provOnly.reason, /incomplete saved model override/i);

      const modOnly = await h.registered.revivePeer({
        project: "demo",
        name: "mod-only",
        pid: null,
        cwd: h.root,
        purpose: "work",
        model: "gemini-4-carbon",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(modOnly.ok, false);
      if (!modOnly.ok) assert.match(modOnly.reason, /incomplete saved model override/i);
      assert.equal(h.spawned.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("refuses to revive a stopped peer when its saved model is no longer available in liveCtx.modelRegistry", async () => {
    const h = setupReviveHarness([{ provider: "google", id: "gemini-4-neon" }]);
    try {
      await h.initLiveRegistry();
      const outcome = await h.registered.revivePeer({
        project: "demo",
        name: "xai-worker",
        pid: null,
        cwd: h.root,
        purpose: "old",
        provider: "xai",
        model: "grok-4",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.match(outcome.reason, /unknown or unavailable/i);
      assert.equal(h.spawned.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("revives a stopped native peer with saved provider/model seamlessly after switching to Podman", async () => {
    const h = setupReviveHarness(
      [{ provider: "google", id: "gemini-4-carbon" }],
      { sandbox: "podman" },
    );
    try {
      await h.initLiveRegistry();
      const res = await h.registered.revivePeer({
        project: "demo",
        name: "native-to-pod",
        pid: null,
        cwd: h.root,
        purpose: "work",
        requestedProvider: "google",
        requestedModel: "gemini-4-carbon",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
      });
      assert.equal(res.ok, true);
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--sandbox") + 1], "podman");
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--provider") + 1], "google");
      assert.equal(h.spawned[0]![h.spawned[0]!.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      h.cleanup();
    }
  });
});

describe("coms-peer-supervisor model flags (#1770)", { concurrency: false }, () => {
  it("rejects invalid --provider values with exit code 2", () => {
    const h = makeSupervisorHarness();
    const badProv = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, "p1", "--provider", "-bad"], {
      env: isolatedChildEnv(h.home, { PI_COMS_DIR: h.coms }),
      encoding: "utf8",
    });
    assert.equal(badProv.status, 2);
  });

  it("rejects invalid --model values with exit code 2", () => {
    const h = makeSupervisorHarness();
    const badMod = spawnSync(process.execPath, [SUPERVISOR_SCRIPT, "p1", "--model", "bad model"], {
      env: isolatedChildEnv(h.home, { PI_COMS_DIR: h.coms }),
      encoding: "utf8",
    });
    assert.equal(badMod.status, 2);
  });

  it("passes leading-dash --purpose values like --model via PI_PEER_PURPOSE env instead of pi argv", async () => {
    const h = makeSupervisorHarness();
    const tracked = await launchSupervisor(h, "purpose-edge", ["--purpose", "--model"]);
    try {
      const observed = JSON.parse(readFileSync(h.outFile, "utf8"));
      assert.equal(observed.argv.includes("--purpose"), false);
      assert.equal(observed.argv.includes("--model"), false);
      assert.equal(observed.env.PI_PEER_PURPOSE, "--model");
      const state = await fetchSupervisorRecord("purpose-edge");
      assert.equal(state.purpose, "--model");
      assert.equal(state.model, undefined);
    } finally {
      await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
    }
  });

  it("scrubs inherited PI_PEER_PURPOSE when peer is spawned without --purpose", async () => {
    const h = makeSupervisorHarness();
    const tracked = await launchSupervisor(h, "no-purpose", [], {
      PI_PEER_PURPOSE: "stale-parent-purpose",
    });
    try {
      const observed = JSON.parse(readFileSync(h.outFile, "utf8"));
      assert.equal(observed.env.PI_PEER_PURPOSE, null);
    } finally {
      await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
    }
  });

  it("registers leading-dash PI_PEER_PURPOSE in coms-wrapper on supervised --coms startup", async () => {
    const root = mkTmp("coms-env-purpose-");
    const comsDir = join(root, "coms");
    const prev = {
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PEER_CNAME: process.env.PI_PEER_CNAME,
      PI_PEER_PROJECT: process.env.PI_PEER_PROJECT,
      PI_PEER_PURPOSE: process.env.PI_PEER_PURPOSE,
    };
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_PEER_CNAME = "env-peer";
    process.env.PI_PEER_PROJECT = "demo";
    process.env.PI_PEER_PURPOSE = "--model";
    const { pi, handlers } = makeFakePi({ coms: true, cname: "env-peer", project: "demo" });
    const ctx = {
      cwd: root,
      hasUI: false,
      model: { provider: "google", id: "gemini-4-carbon" },
      sessionManager: { getEntries: () => [], getSessionId: () => "sess-env-purpose" },
    };
    try {
      withSubagentChildEnv(undefined, () => {
        registerComs(pi, { comsDir, registerSignalHandlers: false });
      });
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, ctx);
      }
      const rows = await new ComsRegistry(comsDir).fetchLiveRows({ project: "demo", wsHubUrl: getHub().wsPeerUrl });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.name, "env-peer");
      assert.equal(rows[0]!.purpose, "--model");
    } finally {
      for (const fn of handlers.get("session_shutdown") ?? []) {
        await fn({ reason: "exit" }, ctx);
      }
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("ignores inherited PI_PEER_PURPOSE for manual --coms peers with a different identity", async () => {
    const root = mkTmp("coms-env-purpose-manual-");
    const comsDir = join(root, "coms");
    const prev = {
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PEER_CNAME: process.env.PI_PEER_CNAME,
      PI_PEER_PROJECT: process.env.PI_PEER_PROJECT,
      PI_PEER_PURPOSE: process.env.PI_PEER_PURPOSE,
    };
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_PEER_CNAME = "parent-peer";
    process.env.PI_PEER_PROJECT = "demo";
    process.env.PI_PEER_PURPOSE = "parent-purpose";
    const { pi, handlers } = makeFakePi({ coms: true, cname: "manual-peer", project: "demo" });
    const ctx = {
      cwd: root,
      hasUI: false,
      model: { provider: "google", id: "gemini-4-carbon" },
      sessionManager: { getEntries: () => [], getSessionId: () => "sess-env-manual" },
    };
    try {
      withSubagentChildEnv(undefined, () => {
        registerComs(pi, { comsDir, registerSignalHandlers: false });
      });
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ reason: "startup" }, ctx);
      }
      const rows = await new ComsRegistry(comsDir).fetchLiveRows({ project: "demo", wsHubUrl: getHub().wsPeerUrl });
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.name, "manual-peer");
      assert.equal(rows[0]!.purpose, "");
    } finally {
      for (const fn of handlers.get("session_shutdown") ?? []) {
        await fn({ reason: "exit" }, ctx);
      }
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("reads identity-matched PI_PEER_PURPOSE in PiDash pre-identity registration", () => {
    const matched = resolveComsRegistrationIdentity({
      comsIdentityKnown: false,
      comsIdentityName: undefined,
      comsIdentityPurpose: undefined,
      comsIdentityProject: undefined,
      comsFlag: true,
      cnameFlag: "env-peer",
      purposeFlag: undefined,
      projectFlag: "demo",
      env: {
        PI_COMS_SUPERVISED_PEER: "1",
        PI_PEER_CNAME: "env-peer",
        PI_PEER_PROJECT: "demo",
        PI_PEER_PURPOSE: "--model",
      },
    });
    assert.equal(matched.comsPurpose, "--model");

    const mismatched = resolveComsRegistrationIdentity({
      comsIdentityKnown: false,
      comsIdentityName: undefined,
      comsIdentityPurpose: undefined,
      comsIdentityProject: undefined,
      comsFlag: true,
      cnameFlag: "other-peer",
      purposeFlag: undefined,
      projectFlag: "demo",
      env: {
        PI_COMS_SUPERVISED_PEER: "1",
        PI_PEER_CNAME: "env-peer",
        PI_PEER_PROJECT: "demo",
        PI_PEER_PURPOSE: "--model",
      },
    });
    assert.equal(mismatched.comsPurpose, undefined);
  });

  it("forwards --provider and --model CLI flags to native pi", async () => {
    const h = makeSupervisorHarness();
    const tracked = await launchSupervisor(h, "peer-argv", ["--provider", "google", "--model", "gemini-4-carbon"]);
    try {
      const observed = JSON.parse(readFileSync(h.outFile, "utf8"));
      assert.equal(observed.argv[observed.argv.indexOf("--provider") + 1], "google");
      assert.equal(observed.argv[observed.argv.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
    }
  });

  it("persists provider, model, and instanceId in hub supervision state across SIGTERM", async () => {
    const h = makeSupervisorHarness();
    const tracked = await launchSupervisor(h, "peer-state", ["--provider", "google", "--model", "gemini-4-carbon"]);
    try {
      const state = await fetchSupervisorRecord("peer-state");
      assert.equal(state.provider, "google");
      assert.equal(state.model, "gemini-4-carbon");
      assert.equal(typeof state.instanceId, "string");
      assert.ok(state.instanceId.length >= 8);

      const exitCode = await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
      assert.equal(exitCode, 0);

      const finalState = await fetchSupervisorRecord("peer-state");
      assert.equal(finalState.provider, "google");
      assert.equal(finalState.model, "gemini-4-carbon");
      assert.equal(finalState.instanceId, state.instanceId);
    } finally {
      await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
    }
  });

  it("scrubs PI_MODEL, PI_PROVIDER, and PI_PRIMARY_MODEL from spawned peer env", async () => {
    const h = makeSupervisorHarness();
    const tracked = await launchSupervisor(
      h,
      "peer-scrub",
      ["--provider", "google", "--model", "gemini-4-carbon"],
      {
        PI_MODEL: "leaked-parent-model",
        PI_PROVIDER: "leaked-parent-provider",
        PI_PRIMARY_MODEL: "leaked-primary-model",
      },
    );
    try {
      const observed = JSON.parse(readFileSync(h.outFile, "utf8"));
      assert.equal(observed.env.PI_MODEL, null);
      assert.equal(observed.env.PI_PROVIDER, null);
      assert.equal(observed.env.PI_PRIMARY_MODEL, null);
      assert.equal(observed.env.PI_COMS_SUPERVISED_PEER, "1");
    } finally {
      await stopSupervisorGracefully(tracked.child, tracked.cname, tracked.project);
      activeSupervisors.delete(tracked);
    }
  });
});

describe("Podman peer model injection (#1770)", () => {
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
    env: {
      PI_MODEL: "leaked-model",
      PI_PROVIDER: "leaked-provider",
      PI_PRIMARY_MODEL: "leaked-primary",
      XAI_API_KEY: "dummy-xai-val", // pragma: allowlist secret — fake fixture
    },
  };

  it("injects PI_PEER_PROVIDER and PI_PEER_MODEL without leaking parent model env vars", () => {
    const withModel = buildPodmanRunArgs({ ...baseOpts, provider: "google", model: "gemini-4-carbon" });
    assert.ok(withModel.includes("PI_PEER_PROVIDER=google"));
    assert.ok(withModel.includes("PI_PEER_MODEL=gemini-4-carbon"));
    assert.equal(
      withModel.some((a: string) => a.startsWith("PI_MODEL") || a.startsWith("PI_PROVIDER") || a.startsWith("PI_PRIMARY_MODEL")),
      false,
    );

    const withoutModel = buildPodmanRunArgs(baseOpts);
    assert.equal(withoutModel.some((a: string) => a.startsWith("PI_PEER_PROVIDER=")), false);
    assert.equal(withoutModel.some((a: string) => a.startsWith("PI_PEER_MODEL=")), false);
  });

  it("rejects malformed provider or model values in buildPodmanRunArgs", () => {
    assert.throws(
      () => buildPodmanRunArgs({ ...baseOpts, provider: "-bad", model: "ok-model" }),
      /Invalid Podman peer provider/,
    );
    assert.throws(
      () => buildPodmanRunArgs({ ...baseOpts, provider: "ok-prov", model: "bad model" }),
      /Invalid Podman peer model/,
    );
  });

  it("forwards built-in provider credential env keys by key name (e.g. XAI_API_KEY)", () => {
    const xaiArgs = buildPodmanRunArgs({ ...baseOpts, provider: "xai", model: "grok-4" });
    const xaiIdx = xaiArgs.indexOf("XAI_API_KEY");
    assert.ok(xaiIdx > 0 && xaiArgs[xaiIdx - 1] === "-e");
    assert.equal(xaiArgs.some((a: string) => a.includes("dummy-xai-val")), false);
  });

  it("interpolates $NAME from models.json apiKey", () => {
    const tmp = mkTmp("podman-models-apikey-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          apiKey: "$MY_CORP_TOKEN", // pragma: allowlist secret
          models: [{ id: "corp-v1" }],
        },
      },
    }));

    assert.deepEqual(
      resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"),
      ["MY_CORP_TOKEN"],
    );
    const args = buildPodmanRunArgs({
      ...baseOpts,
      hostModelsJsonPath: modelsJsonPath,
      provider: "my-corp",
      model: "corp-v1",
      env: { MY_CORP_TOKEN: "dummy-corp-val" }, // pragma: allowlist secret — fake fixture
    });
    const idx = args.indexOf("MY_CORP_TOKEN");
    assert.ok(idx > 0 && args[idx - 1] === "-e");
    assert.equal(args.some((a: string) => a.includes("dummy-corp-val")), false);
  });

  it("interpolates ${NAME} from models.json provider headers", () => {
    const tmp = mkTmp("podman-models-headers-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: { "X-Proxy-Auth": "Bearer ${PROXY_AUTH_TOKEN}" },
          models: [{ id: "corp-v1" }],
        },
      },
    }));

    assert.deepEqual(
      resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"),
      ["PROXY_AUTH_TOKEN"],
    );
    const args = buildPodmanRunArgs({
      ...baseOpts,
      hostModelsJsonPath: modelsJsonPath,
      provider: "my-corp",
      model: "corp-v1",
      env: { PROXY_AUTH_TOKEN: "dummy-proxy-val" }, // pragma: allowlist secret — fake fixture
    });
    const idx = args.indexOf("PROXY_AUTH_TOKEN");
    assert.ok(idx > 0 && args[idx - 1] === "-e");
    assert.equal(args.some((a: string) => a.includes("dummy-proxy-val")), false);
  });

  it("ignores bare literal strings in models.json headers", () => {
    const tmp = mkTmp("podman-models-bare-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: { "X-Bare-Literal": "BARE_LITERAL_HEADER" },
          models: [{ id: "corp-v1" }],
        },
      },
    }));
    assert.deepEqual(resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"), []);
  });

  it("ignores escaped $$ or $! tokens in models.json headers", () => {
    const tmp = mkTmp("podman-models-escaped-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: { "X-Escaped": "$$ESCAPED_VAR", "X-Bang": "$!BANG_VAR" },
          models: [{ id: "corp-v1" }],
        },
      },
    }));
    assert.deepEqual(resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"), []);
  });

  it("ignores leading !command values in models.json apiKey", () => {
    const tmp = mkTmp("podman-models-cmd-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          apiKey: "!echo $NOT_AN_ENV_VAR", // pragma: allowlist secret
          models: [{ id: "corp-v1" }],
        },
      },
    }));
    assert.deepEqual(resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"), []);
  });

  it("keeps provider auth headers alongside merged override/custom headers for the selected model", () => {
    const tmp = mkTmp("podman-models-merge-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: {
            "X-Shared": "${SHARED_TOKEN}",
            "X-Proxy-Auth": "${PROVIDER_AUTH_TOKEN}",
          },
          models: [
            { id: "corp-v1", headers: { "X-Proxy-Auth": "${MODEL_V1_TOKEN}", "X-Same": "${CUSTOM_WINS_TOKEN}" } },
            { id: "corp-v2", headers: { "X-Other": "${MODEL_V2_OTHER_TOKEN}" } },
          ],
          modelOverrides: {
            "corp-v1": {
              headers: {
                "X-Override-Extra": "${OVERRIDE_EXTRA_TOKEN}",
                "X-Same": "${OVERRIDE_SHADOWED_TOKEN}",
              },
            },
          },
        },
      },
    }));

    assert.deepEqual(
      resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1").sort(),
      ["CUSTOM_WINS_TOKEN", "MODEL_V1_TOKEN", "OVERRIDE_EXTRA_TOKEN", "PROVIDER_AUTH_TOKEN", "SHARED_TOKEN"],
    );
  });

  it("forwards modelOverrides credentials for extension models when modelId is given", () => {
    const tmp = mkTmp("podman-models-ext-override-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: { "X-Shared": "${SHARED_TOKEN}" },
          modelOverrides: {
            "ext-custom-model": { headers: { "X-Ext": "${EXT_MODEL_TOKEN}" } },
            "other-retired-model": { headers: { "X-Retired": "${RETIRED_MODEL_TOKEN}" } },
          },
        },
      },
    }));

    assert.deepEqual(
      resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "ext-custom-model").sort(),
      ["EXT_MODEL_TOKEN", "SHARED_TOKEN"],
    );
  });

  it("rejects partial provider-only or model-only overrides across spawn, supervisor, and Podman", () => {
    assert.throws(
      () => buildPodmanRunArgs({ ...baseOpts, provider: "xai" }),
      /both provider and model together/i,
    );
    assert.throws(
      () => buildPodmanRunArgs({ ...baseOpts, model: "grok-3" }),
      /both provider and model together/i,
    );
    const partialNative = buildPeerSpawn("/tmp/sup.mjs", {
      cname: "peer-a",
      provider: "xai",
    });
    assert.equal(partialNative.ok, false);
    const partialPodman = buildPeerSpawn("/tmp/sup.mjs", {
      cname: "peer-a",
      sandbox: "podman",
      image: "localhost/pi-peer:abc",
      provider: "xai",
    });
    assert.equal(partialPodman.ok, false);
    const supTmp = mkTmp("podman-partial-sup-");
    const supRes = spawnSync(process.execPath, [
      SUPERVISOR_SCRIPT, "peer-a", "--sandbox", "podman", "--image", "localhost/pi-peer:abc", "--provider", "xai",
    ], {
      cwd: supTmp,
      env: isolatedChildEnv(supTmp, { PI_COMS_DIR: join(supTmp, "coms"), PATH: supTmp }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(supRes.status, 2);
    assert.match(supRes.stderr, /--provider and --model must be specified together/i);
  });

  it("blocks reserved container-control env keys referenced from models.json", () => {
    const tmp = mkTmp("podman-models-reserved-");
    const modelsJsonPath = join(tmp, "models.json");
    writeFileSync(modelsJsonPath, JSON.stringify({
      providers: {
        "my-corp": {
          headers: { "X-Agent": "$PI_CODING_AGENT_DIR" },
          models: [{ id: "corp-v1", headers: { "X-Boundary": "${PI_CWD_BOUNDARY_MODE}" } }],
        },
      },
    }));

    assert.deepEqual(resolveProviderPassthroughEnvKeys("my-corp", modelsJsonPath, "corp-v1"), []);
    const args = buildPodmanRunArgs({
      ...baseOpts,
      hostModelsJsonPath: modelsJsonPath,
      provider: "my-corp",
      model: "corp-v1",
      env: { PI_CODING_AGENT_DIR: "/host/override", PI_CWD_BOUNDARY_MODE: "deny" },
    });
    assert.equal(args.includes("PI_CODING_AGENT_DIR"), false);
    assert.equal(args.includes("PI_CWD_BOUNDARY_MODE"), false);
  });

  it("handles prototype-named custom providers like constructor without throwing", () => {
    assert.deepEqual(resolveProviderPassthroughEnvKeys("constructor"), []);
    const args = buildPodmanRunArgs({ ...baseOpts, provider: "constructor", model: "m1" });
    assert.ok(args.includes("PI_PEER_PROVIDER=constructor"));
  });

  it("forwards PI_PEER_PROVIDER and PI_PEER_MODEL in podman-peer-entrypoint.sh", () => {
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
  });

  it("keeps leading-dash PI_PEER_PURPOSE in child env without passing --purpose on pi argv in podman-peer-entrypoint.sh", () => {
    const root = mkTmp("podman-entry-purpose-");
    const peerHome = join(root, "home");
    const bin = join(root, "bin");
    const ws = join(root, "ws");
    const obsOut = join(root, "pi-obs.json");
    for (const d of [peerHome, bin, ws]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(bin, "pi"),
      `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(obsOut)}, JSON.stringify({
  argv: process.argv.slice(2),
  purposeEnv: process.env.PI_PEER_PURPOSE ?? null,
}));
process.exit(0);
`,
    );
    chmodSync(join(bin, "pi"), 0o755);

    const res = spawnSync("bash", [ENTRYPOINT_SCRIPT], {
      cwd: ws,
      env: isolatedChildEnv(peerHome, {
        PATH: `${bin}:${process.env.PATH}`,
        PI_PEER_HOME: peerHome,
        PI_PEER_CNAME: "pod-p",
        PI_PEER_PROJECT: "proj",
        PI_PEER_PURPOSE: "--model",
        PI_PEER_PROVIDER: "google",
        PI_PEER_MODEL: "gemini-4-carbon",
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr);
    const obs = JSON.parse(readFileSync(obsOut, "utf8"));
    assert.equal(obs.argv.includes("--purpose"), false);
    assert.equal(obs.argv[obs.argv.indexOf("--provider") + 1], "google");
    assert.equal(obs.argv[obs.argv.indexOf("--model") + 1], "gemini-4-carbon");
    assert.equal(obs.purposeEnv, "--model");
  });

  it("exits with code 2 when podman-peer-entrypoint.sh receives an invalid PI_PEER_MODEL", () => {
    const root = mkTmp("podman-entry-bad-");
    const peerHome = join(root, "home");
    const ws = join(root, "ws");
    for (const d of [peerHome, ws]) mkdirSync(d, { recursive: true });
    const badEntry = spawnSync("bash", [ENTRYPOINT_SCRIPT], {
      cwd: ws,
      env: isolatedChildEnv(peerHome, {
        PI_PEER_HOME: peerHome,
        PI_PEER_CNAME: "pod-m",
        PI_PEER_PROJECT: "proj",
        PI_PEER_PROVIDER: "google",
        PI_PEER_MODEL: "-injected",
      }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(badEntry.status, 2);
    assert.match(badEntry.stderr, /invalid PI_PEER_MODEL/i);
  });
});

describe("spawnAsyncAgent liveCtx.model fallback (#1770)", { concurrency: false }, () => {
  function setupAsyncHarness(globalSettings: Record<string, unknown> = {}) {
    const cwd = mkTmp("async-live-model-");
    const settingsPath = join(cwd, "pi-config-settings.json");
    writeFileSync(settingsPath, JSON.stringify(globalSettings));
    const prevInterval = global.setInterval;
    const cleanup = () => {
      global.setInterval = prevInterval;
      setGlobalSettingsPath(null);
      clearSettingsCache();
    };
    try {
      setGlobalSettingsPath(settingsPath);
      clearSettingsCache();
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
      return { cwd, api, cleanup, worker: { name: "worker", source: "user", systemPrompt: "" } as any };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  it("inherits liveCtx.model id and provider when parentModelId/parentProvider and overrides are omitted", () => {
    const h = setupAsyncHarness();
    try {
      const job = h.api.spawnAsyncAgent("worker", "check status", h.cwd, [h.worker], { name: "CronJob" });
      assert.equal(job.error, undefined);
      const cfg = JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", `async-cfg-${job.id}.json`), "utf8"));
      assert.equal(cfg.piArgs[cfg.piArgs.indexOf("--provider") + 1], "google");
      assert.equal(cfg.piArgs[cfg.piArgs.indexOf("--model") + 1], "gemini-4-carbon");
    } finally {
      h.cleanup();
    }
  });

  it("omits liveCtx.model.provider when a bare explicit override or bare parentModelId selects another model", () => {
    const h = setupAsyncHarness();
    try {
      const bareExplicit = h.api.spawnAsyncAgent("worker", "cron bare", h.cwd, [h.worker], {
        explicit: { model: "claude-sonnet-4" },
      });
      const cfg1 = JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", `async-cfg-${bareExplicit.id}.json`), "utf8"));
      assert.equal(cfg1.piArgs[cfg1.piArgs.indexOf("--model") + 1], "claude-sonnet-4");
      assert.equal(cfg1.piArgs.includes("--provider"), false);

      const fullExplicit = h.api.spawnAsyncAgent("worker", "override", h.cwd, [h.worker], {
        explicit: { provider: "anthropic", model: "claude-sonnet-4" },
      });
      const cfg2 = JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", `async-cfg-${fullExplicit.id}.json`), "utf8"));
      assert.equal(cfg2.piArgs[cfg2.piArgs.indexOf("--provider") + 1], "anthropic");
      assert.equal(cfg2.piArgs[cfg2.piArgs.indexOf("--model") + 1], "claude-sonnet-4");

      const bareParent = h.api.spawnAsyncAgent("worker", "dream bare", h.cwd, [h.worker], {
        parentModelId: "claude-haiku-4",
      });
      const cfg3 = JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", `async-cfg-${bareParent.id}.json`), "utf8"));
      assert.equal(cfg3.piArgs[cfg3.piArgs.indexOf("--model") + 1], "claude-haiku-4");
      assert.equal(cfg3.piArgs.includes("--provider"), false);
    } finally {
      h.cleanup();
    }
  });

  it("omits liveCtx.model.provider when agent_model is configured without agent_provider", () => {
    const h = setupAsyncHarness({ agent_model: "claude-opus-4" });
    try {
      const job = h.api.spawnAsyncAgent("worker", "configured model", h.cwd, [h.worker]);
      const cfg = JSON.parse(readFileSync(join(h.cwd, ".pi", "tmp", `async-cfg-${job.id}.json`), "utf8"));
      assert.equal(cfg.piArgs[cfg.piArgs.indexOf("--model") + 1], "claude-opus-4");
      assert.equal(cfg.piArgs.includes("--provider"), false);
    } finally {
      h.cleanup();
    }
  });
});

describe("PiDash /api/peers & /coms detail model exposure (#1770)", () => {
  it("exposes peer-reported active provider/model separately from verified requested launch settings", () => {
    const root = mkTmp("pidash-peer-model-");
    const comsDir = join(root, "coms");
    const now = 1_750_000_000_000;
    const liveRows = [
      {
        project: "demo",
        comsSessionId: "s-1",
        name: "carbon-peer",
        purpose: "benchmark",
        provider: "google",
        model: "gemini-4-carbon",
        pid: process.pid,
        endpoint: "ws-hub://s-1",
        cwd: root,
        startedAt: new Date(now).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        explicit: false,
        piSessionId: "pi-sess-1",
        instanceId: "inst-live-1",
      },
      {
        project: "demo",
        comsSessionId: "s-2",
        name: "switched-peer",
        purpose: "switched",
        model: "claude-sonnet-4",
        pid: process.pid,
        endpoint: "ws-hub://s-2",
        cwd: root,
        startedAt: new Date(now).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        explicit: false,
        instanceId: "inst-live-2",
      },
    ];

    const supervisionRecords = [
      {
        cname: "carbon-peer",
        project: "demo",
        instanceId: "inst-live-1",
        childPid: process.pid,
        provider: "google",
        model: "gemini-4-carbon",
        piSessionId: "pi-sess-1",
        startedAt: new Date(now).toISOString(),
      },
      {
        cname: "switched-peer",
        project: "demo",
        instanceId: "inst-live-2",
        childPid: process.pid,
        provider: "google",
        model: "gemini-4-carbon",
        startedAt: new Date(now).toISOString(),
      },
    ];

    const apiSummary = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getLivePeers: () => liveRows,
        getSupervisionRecords: () => supervisionRecords,
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: root,
        now: () => now,
      },
      "demo",
      root,
    );

    const carbon = apiSummary.peers.find((p) => p.name === "carbon-peer")!;
    assert.equal(carbon.provider, "google");
    assert.equal(carbon.model, "gemini-4-carbon");
    assert.equal(carbon.requestedProvider, "google");
    assert.equal(carbon.requestedModel, "gemini-4-carbon");

    const switched = apiSummary.peers.find((p) => p.name === "switched-peer")!;
    assert.equal(switched.provider, null);
    assert.equal(switched.model, "claude-sonnet-4");
    assert.equal(switched.requestedProvider, "google");
    assert.equal(switched.requestedModel, "gemini-4-carbon");

    const enriched = attachSupervisionMeta(liveRows, supervisionRecords);
    const payload = buildPidashComsPeersPayload({
      rows: enriched,
      cards: [],
      supervisedKeys: new Set(["demo::carbon-peer", "demo::switched-peer"]),
      self: null,
      scope: "project",
      ownProject: "demo",
    });
    const uiSwitched = payload.peers.find((p) => p.name === "switched-peer")!;
    assert.equal(uiSwitched.provider, undefined);
    assert.equal(uiSwitched.model, "claude-sonnet-4");
    assert.equal(uiSwitched.requestedProvider, "google");
    assert.equal(uiSwitched.requestedModel, "gemini-4-carbon");
  });

  it("isolates replacement peers from stale supervision records on resumed sessions or dead legacy Podman containers", () => {
    const root = mkTmp("pidash-peer-stale-");
    const comsDir = join(root, "coms");
    const now = 1_750_000_000_000;
    const liveRows = [
      {
        project: "demo",
        comsSessionId: "s-3",
        name: "resumed-peer",
        purpose: "resumed",
        provider: "anthropic",
        model: "claude-sonnet-4",
        pid: process.pid,
        endpoint: "ws-hub://s-3",
        cwd: root,
        startedAt: new Date(now).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        explicit: false,
        piSessionId: "shared-resumed-sess",
        instanceId: "inst-new-3",
      },
      {
        project: "demo",
        comsSessionId: "s-4",
        name: "legacy-pod",
        purpose: "restarted",
        provider: "google",
        model: "gemini-4-neon",
        pid: null,
        container: "pi-peer-demo-legacy-pod-12345678",
        endpoint: "ws-hub://s-4",
        cwd: root,
        startedAt: new Date(now).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        explicit: false,
      },
    ];

    const staleSupervisionRecords = [
      {
        cname: "resumed-peer",
        project: "demo",
        instanceId: "inst-old-crashed-3",
        pid: 99999998,
        childPid: 99999999,
        provider: "stale-prov",
        model: "stale-model",
        piSessionId: "shared-resumed-sess",
        startedAt: new Date(now - 60_000).toISOString(),
      },
      {
        cname: "legacy-pod",
        project: "demo",
        pid: 99999997,
        childPid: 99999996,
        sandbox: "podman" as const,
        container: "pi-peer-demo-legacy-pod-12345678",
        provider: "old-pod-prov",
        model: "old-pod-model",
        startedAt: new Date(now - 60_000).toISOString(),
      },
    ];

    const apiSummary = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getLivePeers: () => liveRows,
        getSupervisionRecords: () => staleSupervisionRecords,
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: root,
        now: () => now,
      },
      "demo",
      root,
    );
    const resumed = apiSummary.peers.find((p) => p.name === "resumed-peer")!;
    assert.equal(resumed.requestedProvider, null);
    assert.equal(resumed.requestedModel, null);

    // attachSupervisionMeta must evaluate supervisionRecordMatchesRow BEFORE copying hostPid
    // so a dead legacy Podman record never leaks its requested model to a replacement container.
    const enriched = attachSupervisionMeta(liveRows, staleSupervisionRecords);
    const legacyRow = enriched.find((r) => r.name === "legacy-pod")!;
    assert.equal(legacyRow.requestedProvider, undefined);
    assert.equal(legacyRow.requestedModel, undefined);
  });

  it("renders separate Model and Requested rows in live drilldown buildPeerInfoRow even for long model IDs", () => {
    const longActiveModel = `very-long-model-identifier-${"a".repeat(80)}`;
    const liveInfo = buildPeerInfoRow({
      name: "carbon-peer",
      project: "demo",
      cwd: "/repo",
      purpose: "bench",
      provider: "google",
      model: longActiveModel,
      requestedProvider: "google",
      requestedModel: "gemini-4-carbon",
      busy: false,
    });
    const modelField = liveInfo.items[0]!.detail.find(([label]) => label === "Model");
    const reqField = liveInfo.items[0]!.detail.find(([label]) => label === "Requested");
    assert.ok(modelField && modelField[1].startsWith("google/very-long-model-identifier-"));
    assert.deepEqual(reqField, ["Requested", "google/gemini-4-carbon"]);
  });

  it("renders separate model and requested lines in formatPeerDetailLines when launch model differs", () => {
    const plainDetail = formatPeerDetailLines({
      project: "demo",
      name: "carbon-peer",
      pid: 1234,
      cwd: "/repo",
      purpose: "bench",
      provider: "google",
      model: `long-active-${"x".repeat(80)}`,
      requestedProvider: "google",
      requestedModel: "gemini-4-carbon",
      endpoint: "/tmp/s.sock",
      busy: false,
      queueDepth: 0,
      contextUsedPct: 10,
      startedAt: null,
      heartbeatAt: null,
    }).join("\n");
    assert.match(plainDetail, /model\s+google\/long-active-/);
    assert.match(plainDetail, /requested\s+google\/gemini-4-carbon/);
  });

  it("renders Model field in the stopped-peer detail view inside /coms overlay", async () => {
    const frames: string[][] = [];
    let opened = 0;
    const scripts = [["\r", "close"], ["\x1b"], ["close"]];
    const custom = (<T,>(factory: FakeCustomFactory<T>) => {
      const idx = opened++;
      frames[idx] = [];
      return fakeCustom(factory, scripts[idx] ?? ["close"], {
        onOpen: (comp) => frames[idx]!.push((comp.render?.(100) ?? []).join("\n")),
        onKey: (_k, _d, comp) => frames[idx]!.push((comp.render?.(100) ?? []).join("\n")),
      });
    }) satisfies ExtensionUIContext["custom"];
    const ctx = fakeCommandCtx({ custom });
    await openComsPeersOverlay(ctx, {
      listPeers: () => [],
      listStoppedPeers: () => [{
        project: "demo",
        name: "stopped-carbon",
        pid: null,
        cwd: "/repo",
        purpose: "bench",
        provider: "google",
        model: "gemini-4-carbon",
        endpoint: "",
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: null,
        heartbeatAt: null,
        stopped: true,
        stoppedAt: "2026-01-01T00:00:00.000Z",
        exitCode: 0,
      }],
      killPeer: () => "",
      killAll: () => "",
    });
    assert.ok(frames.length >= 2, "expected stopped-peer detail view to open");
    assert.match(frames[1]!.join("\n"), /Model\s+google\/gemini-4-carbon/);
  });
});
