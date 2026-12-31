/**
 * Tests for per-peer model/provider selection and argv injection across native + Podman COMS peers (#1770).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildPeerSpawn } from "../../../extensions/coms/coms-peers.js";
import { fetchWsHubSupervisionRecords } from "../../../extensions/coms/coms-registry.js";
import { resolvePeerModelOverride } from "../../../extensions/coms/coms-wrapper.js";
import { buildPodmanRunArgs } from "../../../scripts/podman-peer-image.mjs";
import { isolatedChildEnv } from "../helpers/isolated-env.js";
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

  it("rejects control characters, whitespace, or leading dashes in provider/model tokens", () => {
    for (const bad of ["-evil", "--flag", "has space", "line\nbreak", "nul\x00byte", "tab\there"]) {
      assert.equal(buildPeerSpawn(sup, { cname: "w", provider: bad, model: "ok-model" }).ok, false, `provider:${JSON.stringify(bad)}`);
      assert.equal(buildPeerSpawn(sup, { cname: "w", provider: "google", model: bad }).ok, false, `model:${JSON.stringify(bad)}`);
    }
  });
});

describe("resolvePeerModelOverride (#1770)", { concurrency: false }, () => {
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
});

describe("coms-peer-supervisor model flags (#1770)", { concurrency: false }, () => {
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
});
