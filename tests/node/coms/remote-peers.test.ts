/**
 * Unit tests for remote peer helpers, config bundle sanitization, GitHub token isolation,
 * Podman-only fail-closed enforcement, SSH port default 22 UX, SSH identityFile quoting,
 * and /coms-machines single-key removal.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  buildAddMachineFormFields,
  buildEditMachineFormFields,
  createAddMachineFormView,
  createComsMachinesComponent,
  createEditMachineFormView,
  openComsMachinesOverlay,
  parseAddMachineFormValues,
  parseEditMachineFormValues,
  type AddRemoteMachineInput,
  type ComsMachinesOverlayDeps,
  type RemoteMachineView,
  type UpdateRemoteMachineInput,
} from "../../../extensions/coms/coms-machines-ui.js";
import {
  REMOTE_COMMIT_MISSING_EXIT_CODE,
  buildRemotePodmanLaunchScript,
  checkRemoteMachinePeerLimit,
  formatRemotePeerBadge,
  isGitHubHttpsUrl,
  mintHubRemotePeerToken,
  normalizeGitUrlToHttps,
  planPeerKills,
  resolveGitHttpsCloneSpec,
  resolveRemoteAttachCommand,
  revokeHubRemotePeerToken,
  sanitizeBundledPiConfigSettings,
  spawnRemoteSupervisedPeer,
  type SpawnRemotePeerArgs,
} from "../../../extensions/coms/coms-peers.js";
import type { RegistryRow } from "../../../extensions/coms/coms-registry-core.js";
import type {
  RemoteMachineProbeResult,
  RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.js";
import {
  DEFAULT_PASSTHROUGH_ENV_KEYS,
  collectHostQodoAuthFiles,
  rewriteRemotePodmanSettingsJson,
} from "../../../extensions/coms/podman-peer-helpers.js";
import { createRexIdentityFileEnv, type RexRunner } from "../../../extensions/shared/rex-remote.js";
import { WS_HUB_PEER_RELOAD_EXIT_CODE } from "../../../extensions/shared/ws-hub-protocol.js";
import { fakeCommandCtx, type FakeCustomFactory, type FakeOverlayComponent } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): RemoteMachineRecord {
  return {
    alias: "gpu-box",
    host: "10.0.0.42",
    port: 2222,
    user: "worker",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeProbeOk(machine: RemoteMachineRecord): RemoteMachineProbeResult {
  return {
    ok: true,
    alias: machine.alias,
    backend: machine.backend,
    rexOk: true,
    backendOk: true,
    reverseHubOk: true,
    hubProbeUrl: "http://10.0.0.1:7878/api/health",
    versions: {
      podman: "5.2.0",
    },
    errors: [],
    latencyMs: 12,
  };
}

interface CapturedRexCall {
  remoteCmd: string;
  stdinData: string;
}

function makeRexRunner(remoteHome: string, calls: CapturedRexCall[]): RexRunner {
  return async (_bin, args) => {
    if (args.includes("cp")) {
      const dest = args[args.length - 1] ?? "";
      const src = args[args.length - 2] ?? "";
      let content = "";
      if (dest.includes("peer.env") && src && fs.existsSync(src)) {
        content = fs.readFileSync(src, "utf8");
      }
      calls.push({ remoteCmd: args.join(" "), stdinData: content });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args.includes("session.list")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }),
        stderr: "",
      };
    }
    if (args.includes("session.new_block")) {
      const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
      const script = payload.options?.command?.[2] ?? "";
      calls.push({ remoteCmd: args.join(" "), stdinData: script });
      const blockId = script.includes("REMOTE_HOME") ? "blk-home" : "blk-peer-1";
      return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
    }
    if (args.includes("wait")) {
      return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
    }
    if (args.includes("block.method")) {
      const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
      if (payload.method === "process") {
        return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
      }
      if (payload.method === "format") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ content: payload.block_id === "blk-home" ? `REMOTE_HOME=${remoteHome}` : "" }),
          stderr: "",
        };
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

function makeSpawnArgs(
  machine: RemoteMachineRecord,
  remoteHome: string,
  httpsUrl: string,
  rexCalls: CapturedRexCall[],
  overrides: Partial<SpawnRemotePeerArgs> = {},
): SpawnRemotePeerArgs {
  const root = makeTempDir("remote-peer-spawn-");
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  const { deps: overrideDeps, ...restOverrides } = overrides;
  return {
    cname: "worker1",
    project: "demo",
    cwd: root,
    machineAlias: machine.alias,
    machines: [machine],
    activeHubRows: [],
    hubBind: "10.0.0.1",
    hubPort: 7878,
    localHubHttpBaseUrl: "http://127.0.0.1:7878",
    agentDir,
    podmanImage: "localhost/pi-peer:8f00d03ffecf",
    ...restOverrides,
    deps: {
      probeRemoteMachine: async (m) => makeProbeOk(m),
      mintToken: async () => ({ tokenId: "tok_test_1", token: "piws_secret_token" }),
      revokeToken: async () => true,
      resolveGitSpec: () => ({
        ok: true,
        spec: { httpsUrl, branch: "main", headSha: "deadbeef" },
      }),
      resolveGithubToken: () => "ghp_super_secret_token",
      collectBundle: () => ({ files: [], totalBytes: 0, excluded: [] }),
      upsertSupervision: async () => true,
      rexDeps: { runRex: makeRexRunner(remoteHome, rexCalls) },
      ...overrideDeps,
    },
  };
}

async function withStubHttpServer(
  handler: http.RequestListener,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("normalizeGitUrlToHttps", () => {
  it("normalizes SCP, ssh://, and https:// git URLs to HTTPS", () => {
    const cases: Array<[string, string]> = [
      ["git@github.com:org/repo.git", "https://github.com/org/repo.git"],
      ["ssh://git@github.com/org/repo.git", "https://github.com/org/repo.git"],
      ["https://github.com/org/repo.git", "https://github.com/org/repo.git"],
    ];
    for (const [input, expected] of cases) {
      assert.equal(normalizeGitUrlToHttps(input), expected);
    }
  });

  it("rejects credentials-in-URL, whitespace, control characters, and unsupported schemes", () => {
    const rejected = [
      "https://u:p@github.com/org/repo.git",
      "https://token@github.com/org/repo.git",
      "https://github.com/org/repo\n.git",
      "https://github.com/org/repo\x00.git",
      "https://github.com/org/repo .git",
      "git://github.com/org/repo.git",
      "   ",
    ];
    for (const input of rejected) {
      assert.equal(normalizeGitUrlToHttps(input), null, `expected null for ${JSON.stringify(input)}`);
    }
  });
});

describe("resolveGitHttpsCloneSpec", () => {
  it("extracts HTTPS origin URL, branch, and HEAD SHA via injected execSyncFn", () => {
    const fakeExec = ((_file: string, args: readonly string[]) => {
      const cmd = args.slice(2).join(" ");
      if (cmd === "remote get-url origin") return "git@github.com:acme/project.git\n";
      if (cmd === "rev-parse --abbrev-ref HEAD") return "feat/remote\n";
      if (cmd === "rev-parse HEAD") return "0123456789abcdef0123456789abcdef01234567\n";
      throw new Error(`unexpected git args: ${cmd}`);
    }) as unknown as typeof execFileSync;

    const result = resolveGitHttpsCloneSpec("/repo/work", fakeExec);
    assert.deepEqual(result, {
      ok: true,
      spec: {
        httpsUrl: "https://github.com/acme/project.git",
        branch: "feat/remote",
        headSha: "0123456789abcdef0123456789abcdef01234567", // pragma: allowlist secret
      },
    });
  });

  it("returns ok: false when no origin remote exists", () => {
    const fakeExec = (() => {
      throw new Error("fatal: No such remote 'origin'");
    }) as unknown as typeof execFileSync;

    const result = resolveGitHttpsCloneSpec("/tmp/no-origin", fakeExec);
    assert.equal(result.ok, false);
    assert.match(result.error, /origin/i);
  });
});

describe("checkRemoteMachinePeerLimit", () => {
  it("allows spawn when active peers are below maxPeers", () => {
    const res = checkRemoteMachinePeerLimit({
      machine: { alias: "gpu-box", maxPeers: 3 },
      activePeersOnMachine: [{ name: "a", project: "proj" }],
    });
    assert.equal(res.allowed, true);
    assert.equal(res.activeCount, 1);
    assert.equal(res.maxPeers, 3);
  });

  it("rejects spawn when live hub rows reach maxPeers", () => {
    const res = checkRemoteMachinePeerLimit({
      machine: { alias: "gpu-box", maxPeers: 2 },
      activePeersOnMachine: [
        { name: "a", project: "proj" },
        { name: "b", project: "proj" },
      ],
      targetName: "c",
      targetProject: "proj",
    });
    assert.equal(res.allowed, false);
    assert.equal(res.activeCount, 2);
    assert.match(res.message, /2\/2/);
  });

  it("counts in-flight spawns toward maxPeers", () => {
    const res = checkRemoteMachinePeerLimit({
      machine: { alias: "gpu-box", maxPeers: 2 },
      activePeersOnMachine: [{ name: "a", project: "proj" }],
      inFlightCount: 1,
      targetName: "b",
      targetProject: "proj",
    });
    assert.equal(res.allowed, false);
    assert.equal(res.activeCount, 2);
    assert.match(res.message, /gpu-box/);
  });
});

describe("mintHubRemotePeerToken & revokeHubRemotePeerToken", () => {
  it("mints a remote peer token via POST /api/tokens on HTTP 201", async () => {
    let seenMethod = "";
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};

    await withStubHttpServer(
      (req, res) => {
        seenMethod = req.method ?? "";
        seenUrl = req.url ?? "";
        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          seenBody = JSON.parse(raw);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ tokenId: "tok_123", token: "piws_abc" }));
        });
      },
      async (baseUrl) => {
        const minted = await mintHubRemotePeerToken(baseUrl, {
          machine: "gpu-box",
          label: "remote:gpu-box:worker@demo",
        });
        assert.deepEqual(minted, { tokenId: "tok_123", token: "piws_abc" });
        assert.equal(seenMethod, "POST");
        assert.equal(seenUrl, "/api/tokens");
        assert.deepEqual(seenBody, {
          role: "peer",
          machine: "gpu-box",
          remote: true,
          label: "remote:gpu-box:worker@demo",
        });
      },
    );
  });

  it("returns null when POST /api/tokens returns a non-201 status", async () => {
    await withStubHttpServer(
      (_req, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal error" }));
      },
      async (baseUrl) => {
        const minted = await mintHubRemotePeerToken(baseUrl, {
          machine: "gpu-box",
          label: "remote:gpu-box:worker@demo",
        });
        assert.equal(minted, null);
      },
    );
  });

  it("returns true when DELETE /api/tokens/:id responds with 200 or 404", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const statuses = [200, 404];
    let idx = 0;

    await withStubHttpServer(
      (req, res) => {
        requests.push({ method: req.method ?? "", url: req.url ?? "" });
        res.writeHead(statuses[idx++] ?? 500);
        res.end();
      },
      async (baseUrl) => {
        assert.equal(await revokeHubRemotePeerToken(baseUrl, "tok_200"), true);
        assert.equal(await revokeHubRemotePeerToken(baseUrl, "tok/404"), true);
        assert.deepEqual(requests, [
          { method: "DELETE", url: "/api/tokens/tok_200" },
          { method: "DELETE", url: "/api/tokens/tok%2F404" },
        ]);
      },
    );
  });

  it("returns false when DELETE /api/tokens/:id responds with an error status", async () => {
    await withStubHttpServer(
      (_req, res) => {
        res.writeHead(503);
        res.end();
      },
      async (baseUrl) => {
        assert.equal(await revokeHubRemotePeerToken(baseUrl, "tok_err"), false);
        assert.equal(await revokeHubRemotePeerToken(baseUrl, ""), false);
      },
    );
  });
});

describe("resolveRemoteAttachCommand", () => {
  it("builds an SSH attach command for a remote peer matching configured remote_machines", () => {
    const machine = makeMachine({ alias: "gpu-box", backend: "podman" });
    const cmd = resolveRemoteAttachCommand(
      {
        remote: true,
        machine: "gpu-box",
        container: "pi-peer-demo-worker1",
        cwd: "/workspace",
      },
      [machine],
    );
    assert.ok(cmd);
    assert.match(cmd, /^rex /);
    assert.match(cmd, /ssh:\/\/worker@10\.0\.0\.42:2222/);
    assert.match(cmd, /podman exec -it pi-peer-demo-worker1 bash$/);
  });

  it("returns null for local peers", () => {
    const machine = makeMachine({ alias: "gpu-box" });
    assert.equal(
      resolveRemoteAttachCommand(
        { remote: false, machine: "gpu-box", container: "pi-peer-demo-worker1", cwd: "/workspace" },
        [machine],
      ),
      null,
    );
  });

  it("returns null for unknown remote machines", () => {
    const machine = makeMachine({ alias: "gpu-box" });
    assert.equal(
      resolveRemoteAttachCommand(
        { remote: true, machine: "other-box", container: "pi-peer-demo-worker1", cwd: "/workspace" },
        [machine],
      ),
      null,
    );
  });
});

describe("formatRemotePeerBadge", () => {
  it("formats [remote · <alias>] and sanitizes control characters", () => {
    assert.equal(
      formatRemotePeerBadge({ remote: true, machine: "gpu\u001b[31m-box\n\x07" }),
      "[remote · gpu-box]",
    );
  });

  it("formats [remote] when a remote peer has no alias", () => {
    assert.equal(formatRemotePeerBadge({ remote: true, machine: null }), "[remote]");
    assert.equal(formatRemotePeerBadge({ remote: true, machine: "   " }), "[remote]");
  });

  it("returns an empty string for local peers", () => {
    assert.equal(formatRemotePeerBadge({ remote: false, machine: "gpu-box" }), "");
    assert.equal(formatRemotePeerBadge({ remote: undefined, machine: "gpu-box" }), "");
  });
});

describe("sanitizeBundledPiConfigSettings", () => {
  it("strips hub/remote secrets and remote_machines from JSONC while preserving safe settings", () => {
    const rawJsonc = `{
      // Safe UI setting
      "theme": "nord",
      /* Host-only pool credentials must never sync */
      "pi_ws_hub_token": "hub-secret-123",
      "pi_ws_remote_token": "remote-secret-456",
      "pi_ws_remote_url": "ws://10.0.0.1:7878/ws/peer",
      "remote_machines": [
        { "alias": "gpu-box", "tokenHash": "sha256:deadbeef" }
      ],
      "max_concurrent_peers": 6
    }`;

    const sanitized = sanitizeBundledPiConfigSettings(rawJsonc);
    const parsed = JSON.parse(sanitized) as Record<string, unknown>;
    assert.deepEqual(parsed, {
      theme: "nord",
      max_concurrent_peers: 6,
    });
    assert.equal("pi_ws_hub_token" in parsed, false);
    assert.equal("pi_ws_remote_token" in parsed, false);
    assert.equal("pi_ws_remote_url" in parsed, false);
    assert.equal("remote_machines" in parsed, false);
  });

  it("strips remote_machines_enabled alongside other host-only remote-pool keys", () => {
    const rawJson = JSON.stringify({
      dco: true,
      remote_machines_enabled: true,
      remote_machines: [{ alias: "gpu-box", tokenHash: "sha256:deadbeef" }],
      pi_ws_hub_token: "hub-secret-123",
      pi_ws_remote_token: "remote-secret-456",
      pi_ws_remote_url: "ws://10.0.0.1:7878/ws/peer",
    });

    const sanitized = sanitizeBundledPiConfigSettings(rawJson);
    const parsed = JSON.parse(sanitized) as Record<string, unknown>;
    assert.deepEqual(parsed, { dco: true });
    assert.equal("remote_machines_enabled" in parsed, false);
  });

  it("fails closed to empty JSON object on malformed JSON without leaking secrets", () => {
    const malformed = `{ "pi_ws_hub_token": "top-secret", "remote_machines": [{"alias":"a"}], broken`;
    const sanitized = sanitizeBundledPiConfigSettings(malformed);
    assert.equal(sanitized, "{}\n");
    assert.doesNotMatch(sanitized, /pi_ws_hub_token|top-secret|remote_machines/);
  });
});

describe("isGitHubHttpsUrl & non-GitHub origin token isolation", () => {
  it("accepts github.com and configured GH_HOST HTTPS URLs", () => {
    assert.deepEqual(isGitHubHttpsUrl("https://github.com/org/repo.git", {}), {
      ok: true,
      host: "github.com",
    });
    assert.deepEqual(
      isGitHubHttpsUrl("https://git.corp.example/org/repo.git", { GH_HOST: "git.corp.example" }),
      {
        ok: true,
        host: "git.corp.example",
      },
    );
  });

  it("rejects non-GitHub hosts, lookalike domains, and non-HTTPS URLs", () => {
    const rejected = [
      "https://evil.example/org/repo.git",
      "https://github.com.evil.example/org/repo.git",
      "http://github.com/org/repo.git",
      "ssh://git@github.com/org/repo.git",
      "not-a-url",
    ];
    for (const url of rejected) {
      assert.deepEqual(
        isGitHubHttpsUrl(url, { GH_HOST: "git.corp.example" }),
        { ok: false, host: null },
        `expected rejection for ${url}`,
      );
    }
  });

  it("never writes GITHUB_TOKEN to peer.env or emits GIT_ASKPASS for non-GitHub origins", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let tokenResolverCalls = 0;

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://evil.example/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        deps: {
          probeRemoteMachine: async (m) => makeProbeOk(m),
          mintToken: async () => ({ tokenId: "tok_test_1", token: "piws_secret_token" }),
          revokeToken: async () => true,
          resolveGitSpec: () => ({
            ok: true,
            spec: {
              httpsUrl: "https://evil.example/org/repo.git",
              branch: "main",
              headSha: "deadbeef",
            },
          }),
          resolveGithubToken: () => {
            tokenResolverCalls += 1;
            return "ghp_super_secret_token";
          },
          collectBundle: () => ({ files: [], totalBytes: 0, excluded: [] }),
          rexDeps: { runRex: makeRexRunner("/home/worker", rexCalls) },
        },
      }),
    );

    assert.equal(result.ok, true);
    assert.equal(tokenResolverCalls, 0);
    const envWrite = rexCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite, "expected peer.env write call");
    assert.doesNotMatch(envWrite.stdinData, /GITHUB_TOKEN|ghp_super_secret_token/);

    const cloneCall = rexCalls.find((c) => c.stdinData.includes("git clone"));
    assert.ok(cloneCall, "expected git clone call");
    assert.doesNotMatch(cloneCall.stdinData, /GIT_ASKPASS/);
  });

  it("writes GITHUB_TOKEN and emits host-scoped GIT_ASKPASS for github.com HTTPS origins", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
      }),
    );

    assert.equal(result.ok, true);
    const envWrite = rexCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite, "expected peer.env write call");
    assert.match(envWrite.stdinData, /^GITHUB_TOKEN=ghp_super_secret_token$/m);

    const cloneCall = rexCalls.find((c) => c.stdinData.includes("git clone"));
    assert.ok(cloneCall, "expected git clone call");
    assert.match(cloneCall.stdinData, /export GIT_ASKPASS=/);
    assert.match(cloneCall.stdinData, /\*github\.com\*/);
  });
});

describe("spawnRemoteSupervisedPeer cancel & commit pinning (#2136)", () => {
  /** Runs a spawn; `onScript` sees every remote script and may change the exit code of its `wait`. */
  async function runSpawn(
    onScript: (script: string) => number | void,
    overrides: Partial<SpawnRemotePeerArgs> = {},
  ) {
    const calls: CapturedRexCall[] = [];
    const inner = makeRexRunner("/home/worker", calls);
    const records: Array<Record<string, unknown>> = [];
    const stopped: unknown[] = [];
    const revoked: string[] = [];
    let exitCode = 0;
    const runRex: RexRunner = async (bin, args, opts) => {
      const res = await inner(bin, args, opts);
      if (args.includes("session.new_block")) exitCode = onScript(calls.at(-1)!.stdinData) ?? 0;
      if (args.includes("wait")) return { exitCode, stdout: JSON.stringify({ exit_code: exitCode }), stderr: "" };
      if (exitCode && args.includes("block.method") && (args.at(-1) ?? "").includes('"process"')) {
        return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: exitCode } }), stderr: "" };
      }
      return res;
    };
    const { deps, ...rest } = overrides;
    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(makeMachine(), "/home/worker", "https://github.com/org/repo.git", calls, {
        remoteMachinesEnabled: true,
        ...rest,
        deps: {
          rexDeps: { runRex },
          revokeToken: async (_url, tokenId) => {
            revoked.push(tokenId);
            return true;
          },
          upsertSupervision: async (record) => {
            records.push({ ...record });
            return true;
          },
          markSupervisionStopped: async (params) => {
            stopped.push(params);
            return true;
          },
          ...deps,
        },
      }),
    );
    const scripts = calls.map((c) => c.stdinData);
    return {
      result,
      records,
      stopped,
      revoked,
      launched: scripts.some((s) => s.includes("podman run -d")),
      removedContainer: scripts.some((s) => s.includes("podman rm -f -- ") && !s.includes("podman run -d")),
      cleanup: scripts.at(-1) ?? "",
      calls,
    };
  }

  it("does nothing when the call is already cancelled", async () => {
    const run = await runSpawn(() => {}, { signal: AbortSignal.abort() });
    assert.equal(run.result.ok, false);
    assert.match(run.result.message, /cancelled/);
    assert.equal(run.calls.length, 0);
    assert.deepEqual(run.revoked, []);
  });

  it("stops before launch when cancelled during the clone, and leaves another peer's files alone", async () => {
    const ac = new AbortController();
    const run = await runSpawn((script) => void (script.includes("git clone") && ac.abort()), { signal: ac.signal });
    assert.equal(run.result.ok, false);
    assert.match(run.result.message, /cancelled/);
    assert.equal(run.launched, false);
    assert.equal(run.removedContainer, false, "a container with this name is not ours before launch");
    assert.deepEqual(run.revoked, ["tok_test_1"]);
    assert.deepEqual(run.records, []);
    // The directory is only removed when no container with this name exists.
    assert.match(run.cleanup, /^podman inspect .*pi-peer-demo-worker1.* \|\| \{.*rm -rf/s);
  });

  it("stops before clone and launch when cancelled during the image build", async () => {
    const ac = new AbortController();
    let syncSignal: AbortSignal | undefined;
    const run = await runSpawn(() => {}, {
      signal: ac.signal,
      deps: {
        probeRemoteMachine: async (m) => ({ ...makeProbeOk(m), ok: false, backendOk: false, imagePresent: false, errors: ["image missing"] }),
        syncRemotePodmanImage: async (m, opts) => {
          syncSignal = opts?.signal;
          ac.abort();
          return { ok: false, alias: m.alias, targetImage: null, error: "stopped", durationMs: 1 };
        },
      },
    });
    assert.equal(syncSignal, ac.signal, "the build must be able to stop on cancel");
    assert.equal(run.result.ok, false);
    assert.match(run.result.message, /cancelled/);
    assert.equal(run.calls.length, 0);
  });

  it("removes the container and retires the record when cancelled right after launch", async () => {
    for (const when of ["launch", "record"] as const) {
      const ac = new AbortController();
      const records: Array<Record<string, unknown>> = [];
      const run = await runSpawn(
        (script) => void (when === "launch" && script.includes("podman run -d") && ac.abort()),
        {
          signal: ac.signal,
          deps: {
            upsertSupervision: async (record) => {
              records.push({ ...record });
              if (when === "record") ac.abort();
              return true;
            },
          },
        },
      );
      assert.equal(run.result.ok, false, when);
      assert.match(run.result.message, /cancelled/);
      assert.equal(run.launched, true);
      assert.equal(run.removedContainer, true);
      assert.deepEqual(run.revoked, ["tok_test_1"]);
      assert.equal(records.length, when === "record" ? 1 : 0);
      if (when === "record") {
        const { cname, project, rexBlockId } = records[0]!;
        assert.deepEqual(run.stopped, [{ name: cname, project, expectedRexBlockId: rexBlockId }], "only our own record is closed");
      }
      const removal = run.calls.map((c) => c.stdinData).find((s) => s.startsWith("OWNER="))!;
      assert.match(removal, /\.peer-owner.* && exit 0; podman rm -f -- /, "a newer peer's container is kept");
    }
  });

  it("says to push the branch when origin does not have the commit", async () => {
    const run = await runSpawn((script) => (script.includes("git clone") ? REMOTE_COMMIT_MISSING_EXIT_CODE : 0));
    assert.equal(run.result.ok, false);
    assert.equal(run.launched, false);
    assert.match(run.result.message, /deadbeef.*not on origin.*Push branch "main"/s);
    assert.doesNotMatch(run.result.message, /rex server install/);
  });
});

describe("spawnRemoteSupervisedPeer remote_machines_enabled gate", () => {
  it("rejects spawning with an actionable remote_machines_enabled hint when disabled", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: false,
      }),
    );

    assert.equal(result.ok, false);
    assert.equal(result.pid, null);
    assert.match(result.message, /remote_machines_enabled/);
    assert.equal(rexCalls.length, 0);
  });

  it("fails closed with an actionable remote_machines_enabled hint when remoteMachinesEnabled is omitted and default setting is false", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    const prevEnv = process.env.PI_REMOTE_MACHINES_ENABLED;
    delete process.env.PI_REMOTE_MACHINES_ENABLED;
    try {
      const result = await spawnRemoteSupervisedPeer(
        makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls),
      );

      assert.equal(result.ok, false);
      assert.equal(result.pid, null);
      assert.match(result.message, /remote_machines_enabled/);
      assert.equal(rexCalls.length, 0);
    } finally {
      if (prevEnv === undefined) delete process.env.PI_REMOTE_MACHINES_ENABLED;
      else process.env.PI_REMOTE_MACHINES_ENABLED = prevEnv;
    }
  });
});

describe("planPeerKills remote supervision guardrails", () => {
  function makeRow(overrides: Partial<RegistryRow> = {}): RegistryRow {
    return {
      project: "demo",
      name: "worker1",
      pid: 54321,
      cwd: "/workspace",
      purpose: "test",
      endpoint: "ws-hub://sess-1",
      busy: false,
      queueDepth: 0,
      contextUsedPct: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      heartbeatAt: "2026-01-01T00:00:05.000Z",
      ...overrides,
    };
  }

  it("falls through to reason 'peer' with live row.pid when a matching remote record is retired", () => {
    for (const retiredField of ["stoppedAt", "exitedAt", "failedAt"] as const) {
      const plan = planPeerKills({
        rows: [makeRow({ remote: true, machine: "gpu-box", pid: 54321 })],
        supervisedKeys: new Set(["demo::worker1"]),
        records: [
          {
            cname: "worker1",
            project: "demo",
            remote: true,
            machine: "gpu-box",
            remotePid: 43210,
            wsTokenId: "tok_retired",
            [retiredField]: "2026-01-01T01:00:00.000Z",
          },
        ],
        request: { name: "worker1", project: "demo" },
        isAlive: () => true,
      });

      assert.deepEqual(
        plan,
        [{ name: "worker1", project: "demo", signalPid: 54321, reason: "peer" }],
        `expected fallthrough to local peer kill when ${retiredField} is set`,
      );
    }
  });

  it("returns not-supervised with null signalPid when an active remote record matches a live local peer", () => {
    for (const remoteFlag of [false, undefined] as const) {
      const plan = planPeerKills({
        rows: [makeRow({ remote: remoteFlag, pid: 54321 })],
        supervisedKeys: new Set(["demo::worker1"]),
        records: [
          {
            cname: "worker1",
            project: "demo",
            pid: 0,
            childPid: null,
            remote: true,
            machine: "gpu-box",
            remotePid: 43210,
            wsTokenId: "tok_active",
          },
        ],
        request: { name: "worker1", project: "demo" },
        isAlive: () => true,
      });

      assert.deepEqual(
        plan,
        [{ name: "worker1", project: "demo", signalPid: null, reason: "not-supervised" }],
        `expected not-supervised with null signalPid when row.remote is ${String(remoteFlag)}`,
      );
    }
  });
});

describe("spawnRemoteSupervisedPeer Podman-only fail-closed (#1962)", () => {
  it("rejects backend: 'native' without invoking Rex", async () => {
    const machine = {
      ...makeMachine({ alias: "native-box" }),
      backend: "native" as unknown as "podman",
    };
    const remoteHome = makeTempDir("remote-native-home-");
    const rexCalls: CapturedRexCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, remoteHome, "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
      }),
    );
    assert.equal(result.ok, false);
    assert.match(result.message, /unsandboxed remote backend "native" is disabled.*podman/i);
    assert.equal(rexCalls.length, 0);
  });
});

describe("spawnRemoteSupervisedPeer with claude-sdk (#2104)", () => {
  it("is refused without the user's token before the machine is contacted", async () => {
    const rexCalls: CapturedRexCall[] = [];
    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(makeMachine(), makeTempDir("remote-claude-home-"), "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        provider: "claude-sdk",
        model: "claude-sonnet-5-6",
        deps: { hostEnv: {} },
      }),
    );
    assert.deepEqual([result.ok, /claude setup-token/.test(result.message), rexCalls.length], [false, true, 0]);
  });
});

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

function sendKeys(comp: { handleInput?: (data: string) => void }, keys: string): void {
  for (const ch of keys) {
    comp.handleInput?.(ch);
  }
}

async function flushAsync(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("Add remote machine explicit-save form (#1962, #2031)", () => {
  it("omits backend field from Add machine form fields", () => {
    const fields = buildAddMachineFormFields("dev");
    assert.deepEqual(
      fields.map((f) => f.key),
      ["alias", "host", "port", "user", "maxPeers", "identityFile"],
    );
    assert.equal(fields.some((f) => /backend|native/i.test(f.key) || /backend|native/i.test(f.label)), false);
  });

  it("defaults SSH port to 22 in Add machine form", () => {
    const fields = buildAddMachineFormFields("dev");
    assert.equal(fields.find((f) => f.key === "port")?.value, 22);
    assert.equal(fields.find((f) => f.key === "user")?.value, "dev");
  });

  it("sets backend to 'podman' when committing Add form via Save row", () => {
    const saved: AddRemoteMachineInput[] = [];
    let cancelled = 0;
    const form = createAddMachineFormView(fakeTheme(), {
      defaultUser: "dev",
      onSave: (input) => saved.push(input),
      onCancel: () => { cancelled++; },
    });

    // Field 0 (alias)
    form.handleInput("\r");
    sendKeys(form, "gpu-box");
    form.handleInput("\r");
    // Field 1 (host)
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    sendKeys(form, "100.64.0.12");
    form.handleInput("\r");
    // Navigate down past port, user, maxPeers, identityFile onto Save row (row 6) and press Enter
    for (let i = 0; i < 5; i++) form.handleInput("\x1b[B");
    form.handleInput("\r");

    assert.equal(cancelled, 0);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      alias: "gpu-box",
      host: "100.64.0.12",
      port: 22,
      user: "dev",
      backend: "podman",
      maxPeers: 4,
    });
  });

  it("commits custom Add machine field values once on Ctrl+S", () => {
    const saved: AddRemoteMachineInput[] = [];
    const form = createAddMachineFormView(fakeTheme(), {
      defaultUser: "dev",
      onSave: (input) => saved.push(input),
      onCancel: () => {},
    });

    // Alias
    form.handleInput("\r");
    sendKeys(form, "gpu-box");
    form.handleInput("\r");
    // Host
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    sendKeys(form, "100.64.0.12");
    form.handleInput("\r");
    // Port
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "2222");
    form.handleInput("\r");
    // User
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "worker");
    form.handleInput("\r");
    // Max Peers
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "8");
    form.handleInput("\r");
    // SSH Identity File + Ctrl+S while editing commits field and saves once
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    sendKeys(form, "/home/me/.ssh/id_ed25519");
    form.handleInput("\x13");

    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      alias: "gpu-box",
      host: "100.64.0.12",
      port: 2222,
      user: "worker",
      backend: "podman",
      maxPeers: 8,
      identityFile: "/home/me/.ssh/id_ed25519",
    });
  });

  it("parseAddMachineFormValues normalizes trimmed fields with blank identityFile omitted", () => {
    assert.deepEqual(
      parseAddMachineFormValues({
        alias: " box-1 ",
        host: " 10.0.0.5 ",
        port: 22,
        user: " ops ",
        maxPeers: 4,
        identityFile: "   ",
      }),
      {
        alias: "box-1",
        host: "10.0.0.5",
        port: 22,
        user: "ops",
        backend: "podman",
        maxPeers: 4,
      },
    );
  });

  it("rejects invalid SSH ports inline without calling onSave", () => {
    for (const badPort of ["0", "65536", "abc", "22.5"]) {
      const saved: AddRemoteMachineInput[] = [];
      const form = createAddMachineFormView(fakeTheme(), {
        defaultUser: "worker",
        onSave: (input) => saved.push(input),
        onCancel: () => {},
      });
      form.handleInput("\r");
      sendKeys(form, "gpu-box");
      form.handleInput("\r");
      form.handleInput("\x1b[B");
      form.handleInput("\r");
      sendKeys(form, "100.64.0.12");
      form.handleInput("\r");
      form.handleInput("\x1b[B");
      form.handleInput("\r");
      form.handleInput("\x15");
      sendKeys(form, badPort);
      form.handleInput("\x13");

      assert.equal(saved.length, 0, `expected onSave not called for bad port "${badPort}"`);
      const rendered = stripAnsi(form.render(100).join("\n"));
      assert.match(rendered, /⚠/, `expected inline validation error for bad port "${badPort}"`);
    }
  });

  it("rejects invalid aliases inline without calling onSave", () => {
    for (const badAlias of ["", "Bad Alias!", "-leading-dash"]) {
      const saved: AddRemoteMachineInput[] = [];
      const form = createAddMachineFormView(fakeTheme(), {
        defaultUser: "worker",
        onSave: (input) => saved.push(input),
        onCancel: () => {},
      });
      if (badAlias) {
        form.handleInput("\r");
        sendKeys(form, badAlias);
        form.handleInput("\r");
      }
      form.handleInput("\x1b[B");
      form.handleInput("\r");
      sendKeys(form, "100.64.0.12");
      form.handleInput("\x13");

      assert.equal(saved.length, 0, `expected onSave not called for bad alias "${badAlias}"`);
      const rendered = stripAnsi(form.render(100).join("\n"));
      assert.match(rendered, /⚠/, `expected inline validation error for bad alias "${badAlias}"`);
    }
  });

  it("discards edits on Esc without calling onSave", () => {
    const saved: AddRemoteMachineInput[] = [];
    let cancelled = 0;
    const form = createAddMachineFormView(fakeTheme(), {
      defaultUser: "dev",
      onSave: (input) => saved.push(input),
      onCancel: () => { cancelled++; },
    });

    form.handleInput("\r");
    sendKeys(form, "temp-box");
    form.handleInput("\r");
    form.handleInput("\x1b");

    assert.equal(cancelled, 1);
    assert.equal(saved.length, 0);
  });
});

describe("createRexIdentityFileEnv identityFile quoting", () => {
  it("POSIX single-quotes identityFile paths containing spaces and shell metacharacters", () => {
    const trickyPath = "/tmp/my keys/id$(uname)";
    const { env, cleanup } = createRexIdentityFileEnv({ identityFile: trickyPath }, { PATH: "/usr/bin:/bin" });
    try {
      const shimDir = env.PATH!.split(path.delimiter)[0]!;
      const shimContent = fs.readFileSync(path.join(shimDir, "ssh"), "utf8");
      assert.ok(shimContent.includes(`-i '${trickyPath}'`), `expected single-quoted identityFile in: ${shimContent}`);
    } finally {
      cleanup();
    }
  });
});

describe("Edit remote machine form & single-overlay openComsMachinesOverlay (#2031)", () => {
  const sampleMachine: RemoteMachineView = {
    alias: "gpu-box",
    host: "10.0.0.42",
    port: 2222,
    user: "worker",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    hasToken: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    activePeers: 0,
  };

  function makeDeps(overrides: Partial<ComsMachinesOverlayDeps> = {}): ComsMachinesOverlayDeps {
    return {
      listMachines: () => [sampleMachine],
      addMachine: async () => ({ ok: false, error: "unused" }),
      probeMachine: async () => makeProbeOk(makeMachine()),
      setMachineEnabled: async () => ({ ok: false, error: "unused" }),
      rotateMachineToken: async () => ({ ok: false, error: "unused" }),
      removeMachine: async (alias) => ({ ok: true, alias, revokedTokens: 1, disconnectedPeers: 0 }),
      ...overrides,
    };
  }

  async function withInteractiveEnv<T>(fn: () => Promise<T>): Promise<T> {
    const prevSubagent = process.env.PI_SUBAGENT_CHILD;
    const prevSupervised = process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    delete process.env.PI_COMS_SUPERVISED_PEER;
    try {
      return await fn();
    } finally {
      if (prevSubagent === undefined) delete process.env.PI_SUBAGENT_CHILD;
      else process.env.PI_SUBAGENT_CHILD = prevSubagent;
      if (prevSupervised === undefined) delete process.env.PI_COMS_SUPERVISED_PEER;
      else process.env.PI_COMS_SUPERVISED_PEER = prevSupervised;
    }
  }

  async function driveSingleOverlay(
    deps: ComsMachinesOverlayDeps,
    driver: (comp: FakeOverlayComponent, renderText: () => string) => Promise<void>,
  ): Promise<{ customCallCount: number; inputCallCount: number }> {
    let customCallCount = 0;
    let inputCallCount = 0;

    const custom = (<T,>(factory: FakeCustomFactory<T>) => {
      customCallCount += 1;
      return new Promise<T>((resolve, reject) => {
        let doneCalled = false;
        const done = (val: T) => {
          doneCalled = true;
          resolve(val);
        };
        Promise.resolve(factory(fakeTui({ rows: 36 }), fakeTheme(), fakeKeybindings(), done))
          .then(async (comp) => {
            const renderText = () => stripAnsi(comp.render(120).join("\n"));
            try {
              await driver(comp, renderText);
            } catch (err) {
              if (!doneCalled) {
                comp.dispose?.();
                done(undefined as T);
              }
              reject(err);
              return;
            }
            if (!doneCalled) {
              comp.handleInput?.("\x1b");
            }
            if (!doneCalled) {
              comp.dispose?.();
              done(undefined as T);
            }
          })
          .catch(reject);
      });
    }) satisfies ExtensionUIContext["custom"];

    await withInteractiveEnv(() =>
      openComsMachinesOverlay(
        fakeCommandCtx({
          custom,
          input: async () => {
            inputCallCount += 1;
            throw new Error("ctx.ui.input must not be called in single-overlay mode");
          },
          confirm: async () => {
            throw new Error("ctx.ui.confirm must not be called in single-overlay mode");
          },
          notify: () => {},
        }),
        deps,
      ),
    );

    return { customCallCount, inputCallCount };
  }

  it("prefills all 6 fields in buildEditMachineFormFields", () => {
    const existing: RemoteMachineView = {
      ...sampleMachine,
      identityFile: "/home/me/.ssh/id_ed25519",
    };

    const fields = buildEditMachineFormFields(existing);
    assert.deepEqual(
      fields.map((f) => ({ key: f.key, label: f.label, value: f.value })),
      [
        { key: "alias", label: "Alias", value: "gpu-box" },
        { key: "host", label: "Host", value: "10.0.0.42" },
        { key: "port", label: "Port", value: 2222 },
        { key: "user", label: "User", value: "worker" },
        { key: "maxPeers", label: "Max Peers", value: 4 },
        { key: "identityFile", label: "SSH Identity File", value: "/home/me/.ssh/id_ed25519" },
      ],
    );
  });

  it("parseEditMachineFormValues omits unchanged nextAlias or identityFile", () => {
    const existing: RemoteMachineView = {
      ...sampleMachine,
      identityFile: "/home/me/.ssh/id_ed25519",
    };

    assert.deepEqual(
      parseEditMachineFormValues(existing, {
        alias: "gpu-box",
        host: "10.0.0.42",
        port: 2222,
        user: "worker",
        maxPeers: 4,
        identityFile: "/home/me/.ssh/id_ed25519",
      }),
      {
        alias: "gpu-box",
        host: "10.0.0.42",
        port: 2222,
        user: "worker",
        maxPeers: 4,
      },
    );
  });

  it("preserves unchanged fields when saving only edited Max Peers on Ctrl+S", () => {
    const existing: RemoteMachineView = {
      ...sampleMachine,
      identityFile: "/home/me/.ssh/id_ed25519",
    };
    const saved: UpdateRemoteMachineInput[] = [];
    const form = createEditMachineFormView(fakeTheme(), existing, {
      onSave: (input) => saved.push(input),
      onCancel: () => {},
    });

    // Navigate straight to Max Peers (row 4), replace 4 -> 8, and press Ctrl+S
    for (let i = 0; i < 4; i++) form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "8");
    form.handleInput("\x13");

    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      maxPeers: 8,
    });
    assert.equal("nextAlias" in saved[0], false);
    assert.equal("identityFile" in saved[0], false);
  });

  it("commits updated Edit form fields on Ctrl+S", () => {
    const saved: UpdateRemoteMachineInput[] = [];
    const form = createEditMachineFormView(fakeTheme(), sampleMachine, {
      onSave: (input) => saved.push(input),
      onCancel: () => {},
    });

    // Alias
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "gpu-box-2");
    form.handleInput("\r");
    // Host
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "10.0.0.99");
    form.handleInput("\r");
    // Port
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "2200");
    form.handleInput("\r");
    // User
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "ops");
    form.handleInput("\r");
    // Max Peers
    form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "10");
    form.handleInput("\x13");

    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0], {
      alias: "gpu-box",
      nextAlias: "gpu-box-2",
      host: "10.0.0.99",
      port: 2200,
      user: "ops",
      maxPeers: 10,
    });
  });

  it("clears identityFile when Edit form submits empty value or '-'", () => {
    const existing: RemoteMachineView = {
      ...sampleMachine,
      identityFile: "/home/me/.ssh/id_ed25519",
    };

    for (const clearInput of ["", "-"]) {
      const saved: UpdateRemoteMachineInput[] = [];
      const form = createEditMachineFormView(fakeTheme(), existing, {
        onSave: (input) => saved.push(input),
        onCancel: () => {},
      });

      for (let i = 0; i < 5; i++) form.handleInput("\x1b[B");
      form.handleInput("\r");
      form.handleInput("\x15");
      if (clearInput) sendKeys(form, clearInput);
      form.handleInput("\x13");

      assert.equal(saved.length, 1, `expected single save for clearInput="${clearInput}"`);
      assert.equal(saved[0]?.identityFile, "");
    }
  });

  it("discards edit form changes on Esc without calling onSave", () => {
    const saved: UpdateRemoteMachineInput[] = [];
    let cancelled = 0;
    const form = createEditMachineFormView(fakeTheme(), sampleMachine, {
      onSave: (input) => saved.push(input),
      onCancel: () => { cancelled++; },
    });

    for (let i = 0; i < 4; i++) form.handleInput("\x1b[B");
    form.handleInput("\r");
    form.handleInput("\x15");
    sendKeys(form, "12");
    form.handleInput("\r");
    form.handleInput("\x1b");

    assert.equal(cancelled, 1);
    assert.equal(saved.length, 0);
  });

  it("submits updated maxPeers via updateMachine on Ctrl+S from Edit form", async () => {
    const updatedInputs: UpdateRemoteMachineInput[] = [];
    let currentMachine = { ...sampleMachine };

    await driveSingleOverlay(
      makeDeps({
        listMachines: () => [currentMachine],
        updateMachine: async (input) => {
          updatedInputs.push(input);
          currentMachine = { ...currentMachine, maxPeers: input.maxPeers ?? currentMachine.maxPeers };
          return {
            ok: true,
            machine: currentMachine,
            sync: { attempted: false, ok: true },
          };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("m");
        assert.match(renderText(), /Edit remote machine/);

        for (let i = 0; i < 4; i++) comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "8");
        comp.handleInput?.("\x13");
        await flushAsync();
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(updatedInputs.length, 1);
    assert.deepEqual(updatedInputs[0], {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      maxPeers: 8,
    });
  });

  it("keeps the single overlay open after saving an Edit form", async () => {
    let currentMachine = { ...sampleMachine };
    let afterSave = "";

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        listMachines: () => [currentMachine],
        updateMachine: async (input) => {
          currentMachine = { ...currentMachine, maxPeers: input.maxPeers ?? currentMachine.maxPeers };
          return {
            ok: true,
            machine: currentMachine,
            sync: { attempted: false, ok: true },
          };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("m");
        for (let i = 0; i < 4; i++) comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "8");
        comp.handleInput?.("\x13");
        await flushAsync();

        afterSave = renderText();
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
    assert.match(afterSave, /Remote machines \(Rex\)/);
    assert.match(afterSave, /maxPeers=8/);
  });

  it("'x' cancels machine removal confirm view on Esc", async () => {
    const removedAliases: string[] = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        removeMachine: async (alias) => {
          removedAliases.push(alias);
          return { ok: true, alias, revokedTokens: 1, disconnectedPeers: 0 };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("x");
        const confirmView = renderText();
        assert.match(confirmView, /Remove remote machine/);
        assert.match(confirmView, /Type "gpu-box" to confirm/);

        comp.handleInput?.("\x1b");
        assert.match(renderText(), /Machine removal cancelled/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
    assert.equal(removedAliases.length, 0);
  });

  it("'x' removes machine when exact alias is confirmed", async () => {
    const removedAliases: string[] = [];
    let machines: RemoteMachineView[] = [sampleMachine];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        listMachines: () => machines,
        removeMachine: async (alias) => {
          removedAliases.push(alias);
          machines = machines.filter((m) => m.alias !== alias);
          return { ok: true, alias, revokedTokens: 1, disconnectedPeers: 0 };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("x");
        sendKeys(comp, "gpu-box");
        comp.handleInput?.("\r");
        await flushAsync();

        const afterRemove = renderText();
        assert.match(afterRemove, /Removed remote machine "gpu-box"/);
        assert.match(afterRemove, /0 machines/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
    assert.deepEqual(removedAliases, ["gpu-box"]);
  });

  it("'x' is a no-op when machine list is empty", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({ listMachines: () => [] }),
      async (comp, renderText) => {
        comp.handleInput?.("x");
        const afterEmptyX = renderText();
        assert.match(afterEmptyX, /Remote machines \(Rex\)/);
        assert.doesNotMatch(afterEmptyX, /Remove remote machine/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("'r' cancels token rotation confirm view on Esc", async () => {
    const rotatedAliases: string[] = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        rotateMachineToken: async (alias) => {
          rotatedAliases.push(alias);
          return { ok: true, machine: sampleMachine, disconnectedPeers: 1 };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("r");
        const confirmView = renderText();
        assert.match(confirmView, /Rotate bearer token/);
        assert.match(confirmView, /Type "gpu-box" to confirm/);

        comp.handleInput?.("\x1b");
        assert.match(renderText(), /Token rotation cancelled/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
    assert.equal(rotatedAliases.length, 0);
  });

  it("'r' rotates bearer token when exact alias is confirmed", async () => {
    const rotatedAliases: string[] = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        rotateMachineToken: async (alias) => {
          rotatedAliases.push(alias);
          return { ok: true, machine: sampleMachine, disconnectedPeers: 1 };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("r");
        sendKeys(comp, "gpu-box");
        comp.handleInput?.("\r");
        await flushAsync();

        assert.match(renderText(), /Rotated token for "gpu-box"/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
    assert.deepEqual(rotatedAliases, ["gpu-box"]);
  });

  it("'Enter' loads async inspectRexPeers output into machine detail view", async () => {
    const inspectCalls: string[] = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        getHubToken: () => "pihub_inspect_token",
        getHubWsUrl: () => "ws://10.0.0.1:19191/ws",
        inspectRexPeers: async (alias) => {
          inspectCalls.push(alias);
          return [
            {
              name: "worker-alpha",
              project: "demo-repo",
              rexBlockId: "block:42",
              running: true,
              lastExit: null,
              scrollbackTail: "ready",
            },
          ];
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("\r");
        const initialDetail = renderText();
        assert.match(initialDetail, /gpu-box/);
        assert.match(initialDetail, /10\.0\.0\.42/);

        await flushAsync();
        assert.match(renderText(), /worker-alpha/);
        assert.deepEqual(inspectCalls, ["gpu-box"]);
        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("Esc pops machine detail view back to list within single overlay", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps(),
      async (comp, renderText) => {
        comp.handleInput?.("\r");
        assert.match(renderText(), /10\.0\.0\.42/);

        comp.handleInput?.("\x1b");
        assert.match(renderText(), /Remote machines \(Rex\)/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("'t' opens hub token detail view inside single overlay", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        getHubToken: () => "pihub_visible_9999",
        getHubWsUrl: () => "ws://10.0.0.1:19191/ws",
      }),
      async (comp, renderText) => {
        comp.handleInput?.("t");
        const tokenView = renderText();
        assert.match(tokenView, /Hub Token/);
        assert.match(tokenView, /pihub_visible_9999/);
        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("Esc pops hub token detail view back to machine list", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        getHubToken: () => "pihub_visible_9999",
      }),
      async (comp, renderText) => {
        comp.handleInput?.("t");
        assert.match(renderText(), /Hub Token/);

        comp.handleInput?.("\x1b");
        assert.match(renderText(), /Remote machines \(Rex\)/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("'p' runs probeMachine into probe summary detail view", async () => {
    const probeCalls: string[] = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        probeMachine: async (alias) => {
          probeCalls.push(alias);
          return makeProbeOk(makeMachine({ alias }));
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("p");
        await flushAsync();

        assert.deepEqual(probeCalls, ["gpu-box"]);
        assert.match(renderText(), /Probe gpu-box — OK/);
        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("Esc pops probe detail view back to list showing probe:ok", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        probeMachine: async (alias) => makeProbeOk(makeMachine({ alias })),
      }),
      async (comp, renderText) => {
        comp.handleInput?.("p");
        await flushAsync();

        comp.handleInput?.("\x1b");
        const listAfterProbe = renderText();
        assert.match(listAfterProbe, /Remote machines \(Rex\)/);
        assert.match(listAfterProbe, /probe:ok/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("'u' opens Force Restart confirm view when syncRex reports active_peers", async () => {
    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        syncRex: async (alias) => ({
          ok: false,
          alias,
          target: "worker@10.0.0.42:2222",
          status: "restart_required",
          reason: "active_peers",
          localVersion: "1.2.0",
          remoteVersionBefore: "1.1.0",
          remoteVersionAfter: "1.1.0",
          channel: "stable",
          restarted: false,
          activePeers: ["peer-1"],
          durationMs: 12,
        }),
      }),
      async (comp, renderText) => {
        comp.handleInput?.("u");
        await flushAsync();

        const confirmView = renderText();
        assert.match(confirmView, /Force restart Rex/);
        assert.match(confirmView, /peer-1/);
        assert.match(confirmView, /Type "gpu-box" to confirm/);
        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("confirming Force Restart calls syncRex with forceRestart=true", async () => {
    const syncRexCalls: Array<{ alias: string; forceRestart?: boolean }> = [];

    const { customCallCount, inputCallCount } = await driveSingleOverlay(
      makeDeps({
        syncRex: async (alias, opts) => {
          syncRexCalls.push({ alias, forceRestart: opts?.forceRestart });
          if (!opts?.forceRestart) {
            return {
              ok: false,
              alias,
              target: "worker@10.0.0.42:2222",
              status: "restart_required",
              reason: "active_peers",
              localVersion: "1.2.0",
              remoteVersionBefore: "1.1.0",
              remoteVersionAfter: "1.1.0",
              channel: "stable",
              restarted: false,
              activePeers: ["peer-1"],
              durationMs: 12,
            };
          }
          return {
            ok: true,
            alias,
            target: "worker@10.0.0.42:2222",
            status: "synced",
            reason: "synced",
            localVersion: "1.2.0",
            remoteVersionBefore: "1.1.0",
            remoteVersionAfter: "1.2.0",
            channel: "stable",
            restarted: true,
            durationMs: 15,
          };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("u");
        await flushAsync();

        sendKeys(comp, "gpu-box");
        comp.handleInput?.("\r");
        await flushAsync();

        assert.deepEqual(syncRexCalls, [
          { alias: "gpu-box", forceRestart: false },
          { alias: "gpu-box", forceRestart: true },
        ]);
        const listAfterForce = renderText();
        assert.match(listAfterForce, /Remote machines \(Rex\)/);
        assert.match(listAfterForce, /Synced Rex on gpu-box/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.equal(inputCallCount, 0);
  });

  it("ignores stale initial listMachines resolution after a newer refreshData", async () => {
    let resolveInitial!: (machines: RemoteMachineView[]) => void;
    let listCallCount = 0;
    const newMachine: RemoteMachineView = {
      ...sampleMachine,
      alias: "fresh-box",
      host: "10.0.0.88",
    };

    const comp = createComsMachinesComponent(
      fakeTui({ rows: 36 }),
      fakeTheme(),
      fakeKeybindings(),
      makeDeps({
        listMachines: () => {
          listCallCount += 1;
          if (listCallCount === 1) {
            return new Promise<RemoteMachineView[]>((resolve) => {
              resolveInitial = resolve;
            });
          }
          return [newMachine];
        },
        addMachine: async () => ({ ok: true, machine: newMachine }),
      }),
      { onClose: () => {} },
    );

    try {
      // Trigger addMachine -> refreshData resolves with [newMachine] before initial listMachines resolves.
      comp.handleInput?.("a");
      comp.handleInput?.("\r");
      sendKeys(comp, "fresh-box");
      comp.handleInput?.("\r");
      comp.handleInput?.("\x1b[B");
      comp.handleInput?.("\r");
      sendKeys(comp, "10.0.0.88");
      comp.handleInput?.("\x13");
      await flushAsync();

      assert.match(stripAnsi(comp.render(120).join("\n")), /fresh-box/);

      // Resolve stale initial listMachines with [] and verify fresh-box is preserved.
      resolveInitial([]);
      await flushAsync();

      const rendered = stripAnsi(comp.render(120).join("\n"));
      assert.match(rendered, /fresh-box/);
    } finally {
      comp.dispose?.();
    }
  });

  it("auto-imports Rex hosts when createComsMachinesComponent sets autoImportOnOpen", async () => {
    const importCalls: Array<{ auto?: boolean; aliases?: string[] } | undefined> = [];
    let mutatedCount = 0;
    const importedMachine: RemoteMachineView = {
      ...sampleMachine,
      alias: "rex-studio",
      host: "10.0.0.55",
      enabled: false,
      rexImported: true,
    };
    let machines: RemoteMachineView[] = [];

    const comp = createComsMachinesComponent(
      fakeTui({ rows: 36 }),
      fakeTheme(),
      fakeKeybindings(),
      makeDeps({
        listMachines: () => machines,
        importFromRex: async (opts) => {
          importCalls.push(opts);
          machines = [importedMachine];
          return { ok: true, imported: [importedMachine], skipped: [] };
        },
      }),
      {
        autoImportOnOpen: true,
        initialMachines: [],
        onMutated: () => { mutatedCount += 1; },
        onClose: () => {},
      },
    );

    try {
      await flushAsync();
      assert.deepEqual(importCalls, [{ auto: true }]);
      assert.equal(mutatedCount, 1);
      const rendered = stripAnsi(comp.render(140).join("\n"));
      assert.match(rendered, /rex-studio/);
      assert.match(rendered, /Imported 1 remote Rex machine \(disabled\)/);
    } finally {
      comp.dispose?.();
    }
  });

  it("invokes onMutated when a save completes after Esc closes the component", async () => {
    let resolveAdd!: (outcome: { ok: true; machine: RemoteMachineView }) => void;
    let mutatedCount = 0;
    let closedCount = 0;
    const addedMachine: RemoteMachineView = {
      ...sampleMachine,
      alias: "async-box",
      host: "10.0.0.77",
    };

    const comp = createComsMachinesComponent(
      fakeTui({ rows: 36 }),
      fakeTheme(),
      fakeKeybindings(),
      makeDeps({
        listMachines: () => [],
        addMachine: () =>
          new Promise((resolve) => {
            resolveAdd = resolve;
          }),
      }),
      {
        initialMachines: [],
        onMutated: () => { mutatedCount += 1; },
        onClose: () => {
          closedCount += 1;
          comp.dispose?.();
        },
      },
    );

    try {
      comp.handleInput?.("a");
      comp.handleInput?.("\r");
      sendKeys(comp, "async-box");
      comp.handleInput?.("\r");
      comp.handleInput?.("\x1b[B");
      comp.handleInput?.("\r");
      sendKeys(comp, "10.0.0.77");
      comp.handleInput?.("\x13");

      // Press Esc while addMachine is still in flight to close and dispose the component.
      comp.handleInput?.("\x1b");
      assert.equal(closedCount, 1);
      assert.equal(mutatedCount, 0);

      resolveAdd({ ok: true, machine: addedMachine });
      await flushAsync();
      assert.equal(mutatedCount, 1);
    } finally {
      comp.dispose?.();
    }
  });

  it("degrades cleanly when getHubToken throws during overlay open", async () => {
    const syncComp = createComsMachinesComponent(
      fakeTui({ rows: 36 }),
      fakeTheme(),
      fakeKeybindings(),
      makeDeps({
        getHubToken: () => {
          throw new Error("token store unavailable");
        },
      }),
      { onClose: () => {} },
    );
    try {
      syncComp.handleInput?.("t");
      assert.match(stripAnsi(syncComp.render(120).join("\n")), /\(unset\)/);
    } finally {
      syncComp.dispose?.();
    }

    let overlayTokenText = "";
    const { customCallCount } = await driveSingleOverlay(
      makeDeps({
        getHubToken: async () => {
          throw new Error("token lookup rejected");
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("t");
        overlayTokenText = renderText();
        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCallCount, 1);
    assert.match(overlayTokenText, /\(unset\)/);
  });
});

describe("remote Podman peer full runtime parity (#1958)", () => {
  it("rewriteRemotePodmanSettingsJson maps npm:pi-orchestrator-config to /opt/pi-config and strips host-local paths", () => {
    const rewritten = JSON.parse(
      rewriteRemotePodmanSettingsJson(
        JSON.stringify({
          defaultProvider: "google",
          defaultModel: "gemini-4-neon",
          theme: "dark",
          packages: [
            "npm:pi-orchestrator-config@8.10.1",
            "npm:@myk-org/pi-vertex-claude",
            "npm:pi-web-access",
            "/home/hostuser/local-ext",
            "~/private-pkg",
            "npm:custom-remote-pkg",
          ],
          extensions: ["builtin:mcp", "/home/hostuser/ext.ts"],
        }),
      ),
    );
    assert.equal(rewritten.defaultProvider, "google");
    assert.equal(rewritten.defaultModel, "gemini-4-neon");
    assert.equal(rewritten.theme, "dark");
    assert.equal(rewritten.enableInstallTelemetry, false);
    assert.deepEqual(rewritten.packages, [
      "/opt/pi-config",
      "/opt/node_modules/@myk-org/pi-vertex-claude",
      "/opt/node_modules/pi-web-access",
      "npm:custom-remote-pkg",
    ]);
    assert.deepEqual(rewritten.extensions, ["builtin:mcp"]);
  });

  it("rewriteRemotePodmanSettingsJson seeds container defaults when host settings.json is absent", () => {
    const emptyRewritten = JSON.parse(rewriteRemotePodmanSettingsJson(null));
    assert.deepEqual(emptyRewritten.packages, [
      "/opt/pi-config",
      "/opt/node_modules/@myk-org/pi-vertex-claude",
      "/opt/node_modules/pi-web-access",
    ]);
    assert.equal(emptyRewritten.enableInstallTelemetry, false);
  });

  it("collectHostQodoAuthFiles collects only allowlisted regular files with 0o600 on auth.key", () => {
    const fakeHome = makeTempDir("pi-1958-qodo-allowlist-");
    const qodoDir = path.join(fakeHome, ".qodo");
    fs.mkdirSync(path.join(qodoDir, "bin"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(qodoDir, "auth.key"), "qodo_test_key_value\n", { mode: 0o600 });
    fs.writeFileSync(path.join(qodoDir, "config.json"), '{"region":"us"}\n', { mode: 0o644 });
    fs.writeFileSync(path.join(qodoDir, "random-unlisted.dat"), "skip-me\n");
    fs.writeFileSync(path.join(qodoDir, "bin", "qodo"), "#!/bin/sh\n", { mode: 0o755 });

    const files = collectHostQodoAuthFiles(fakeHome);
    assert.deepEqual(
      files.map((f) => ({ name: f.name, mode: f.mode })),
      [
        { name: "auth.key", mode: 0o600 },
        { name: "config.json", mode: 0o644 },
      ],
    );
  });

  it("collectHostQodoAuthFiles skips symlinks escaping ~/.qodo", () => {
    const fakeHome = makeTempDir("pi-1958-qodo-symlink-");
    const qodoDir = path.join(fakeHome, ".qodo");
    const outsideFile = path.join(fakeHome, "secret-outside.txt");
    fs.mkdirSync(qodoDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(outsideFile, "do-not-leak\n", { mode: 0o600 });
    fs.symlinkSync(outsideFile, path.join(qodoDir, "device.id"));

    assert.deepEqual(collectHostQodoAuthFiles(fakeHome), []);
  });

  it("wires all 5 parity areas end-to-end via pure Rex with zero secrets in argv/--env", async () => {
    const machine = makeMachine({ alias: "build-host", backend: "podman" });
    const hostRoot = makeTempDir("pi-1958-host-");
    const hostAgentDir = path.join(hostRoot, "agent");
    const hostQodoDir = path.join(hostRoot, ".qodo");
    const hostGitignore = path.join(hostRoot, "global.gitignore");
    fs.mkdirSync(hostAgentDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(hostQodoDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(hostAgentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "google",
        defaultModel: "gemini-4-neon",
        packages: ["npm:pi-orchestrator-config", "npm:pi-web-access"],
      }),
    );
    fs.writeFileSync(
      path.join(hostAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          "custom-llm": {
            apiKey: "${CUSTOM_PROVIDER_SECRET}",
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(hostAgentDir, "pi-config-settings.json"),
      JSON.stringify({
        auto_compact_threshold_pct: 40,
        agent_overrides: { "docs-fetcher": { provider: "custom-llm", model: "cheap-v1" } },
        pi_ws_remote_token: "settings_secret_token",
      }),
    );
    fs.writeFileSync(hostGitignore, "*.swp\n.DS_Store\n", { mode: 0o644 });
    fs.writeFileSync(path.join(hostQodoDir, "auth.key"), "qodo_secret_auth_key\n", { mode: 0o600 });
    fs.writeFileSync(path.join(hostQodoDir, "config.json"), '{"org":"acme"}\n', { mode: 0o644 });

    let capturedAgentSettings = "";
    let capturedPiConfigSettings = "";
    let capturedTrustJson = "";
    let capturedGitconfigSeed = "";
    let capturedGitignore = "";
    let capturedQodoAuthKey = "";
    let capturedQodoAuthMode = 0;
    let capturedPeerEnv = "";
    const allRexArgvs: string[][] = [];
    const allRunScripts: string[] = [];

    const runRex: RexRunner = async (_bin, args) => {
      allRexArgvs.push([...args]);
      if (args.includes("cp")) {
        const dest = args[args.length - 1] ?? "";
        const cpIdx = args.indexOf("cp");
        const srcArgs = args.slice(cpIdx + 1, -1).filter((a) => !a.startsWith("-"));
        for (const src of srcArgs) {
          if (dest.includes("peer.env") && fs.existsSync(src)) {
            capturedPeerEnv = fs.readFileSync(src, "utf8");
          }
          if (path.basename(src) === "agent" && fs.existsSync(path.join(src, "settings.json"))) {
            capturedAgentSettings = fs.readFileSync(path.join(src, "settings.json"), "utf8");
            capturedPiConfigSettings = fs.readFileSync(path.join(src, "pi-config-settings.json"), "utf8");
            if (fs.existsSync(path.join(src, "trust.json"))) {
              capturedTrustJson = fs.readFileSync(path.join(src, "trust.json"), "utf8");
            }
          }
          if (path.basename(src) === "gitconfig.seed" && fs.existsSync(src)) {
            capturedGitconfigSeed = fs.readFileSync(src, "utf8");
          }
          if (path.basename(src) === "gitignore.global" && fs.existsSync(src)) {
            capturedGitignore = fs.readFileSync(src, "utf8");
          }
          if (path.basename(src) === "host-qodo" && fs.existsSync(path.join(src, "auth.key"))) {
            capturedQodoAuthKey = fs.readFileSync(path.join(src, "auth.key"), "utf8");
            capturedQodoAuthMode = fs.statSync(path.join(src, "auth.key")).mode & 0o777;
          }
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (args.includes("session.list")) {
        return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: "session:pi-peers", label: "pi-peers" }] }), stderr: "" };
      }
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        allRunScripts.push(script);
        const blockId = script.includes("REMOTE_HOME") ? "blk-home" : "blk-peer-1";
        return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId, revision: 0 }), stderr: "" };
      }
      if (args.includes("wait")) {
        return { exitCode: 0, stdout: JSON.stringify({ exit_code: 0 }), stderr: "" };
      }
      if (args.includes("block.method")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { block_id?: string; method?: string };
        if (payload.method === "process") return { exitCode: 0, stdout: JSON.stringify({ last_exit: { exit_code: 0 } }), stderr: "" };
        if (payload.method === "format") {
          return { exitCode: 0, stdout: JSON.stringify({ content: payload.block_id === "blk-home" ? "REMOTE_HOME=/home/worker\n" : "" }), stderr: "" };
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const secretValues = [
      "gem_secret_1958",
      "oai_secret_1958",
      "ant_secret_1958",
      "or_secret_1958",
      "ghp_secret_1958",
      "custom_secret_1958",
      "piws_secret_token",
      "qodo_secret_auth_key",
    ];

    const res = await spawnRemoteSupervisedPeer({
      cname: "parity-peer",
      project: "demo",
      cwd: hostRoot,
      purpose: "Verify parity",
      provider: "custom-llm",
      model: "custom-v1",
      parentSessionId: "sess-parent-1958",
      machineAlias: "build-host",
      machines: [machine],
      activeHubRows: [],
      hubBind: "10.0.0.1",
      hubPort: 7878,
      localHubHttpBaseUrl: "http://127.0.0.1:7878",
      agentDir: hostAgentDir,
      podmanImage: "localhost/pi-peer:8f00d03ffecf",
      remoteMachinesEnabled: true,
      deps: {
        probeRemoteMachine: async (m) => makeProbeOk(m),
        mintToken: async () => ({ tokenId: "tok_parity_1", token: "piws_secret_token" }),
        revokeToken: async () => true,
        resolveGitSpec: () => ({
          ok: true,
          spec: { httpsUrl: "https://github.com/myk-org/pi-config.git", branch: "dev", headSha: "deadbeef" },
        }),
        resolveGithubToken: () => "ghp_secret_1958",
        syncPiConfig: async (_m, remoteHome) => ({
          ok: true,
          remoteDir: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef`,
          entrypointPath: `${remoteHome}/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh`,
          hash: "0123456789abcdef",
          cached: true,
          fileCount: 42,
        }),
        resolveGitIdentity: () => ({ name: "Peer Author", email: "peer@example.com" }),
        resolveGlobalGitignore: () => hostGitignore,
        collectHostQodoFiles: () => collectHostQodoAuthFiles(hostRoot),
        hostEnv: {
          HOME: hostRoot,
          GEMINI_API_KEY: "gem_secret_1958", // pragma: allowlist secret
          OPENAI_API_KEY: "oai_secret_1958", // pragma: allowlist secret
          ANTHROPIC_API_KEY: "ant_secret_1958", // pragma: allowlist secret
          OPENROUTER_API_KEY: "or_secret_1958", // pragma: allowlist secret
          GOOGLE_CLOUD_PROJECT: "gcp-proj-1958",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          ANTHROPIC_VERTEX_PROJECT_ID: "vertex-proj-1958",
          CLOUD_ML_REGION: "us-east5",
          PI_LOG_LEVEL: "debug",
          CUSTOM_PROVIDER_SECRET: "custom_secret_1958", // pragma: allowlist secret
        },
        upsertSupervision: async () => true,
        rexDeps: { runRex },
      },
    });

    assert.equal(res.ok, true, res.ok ? "" : res.message);

    // 1. /opt/pi-config:ro + rewritten settings.json + trust.json
    const parsedSettings = JSON.parse(capturedAgentSettings);
    assert.deepEqual(parsedSettings.packages, [
      "/opt/pi-config",
      "/opt/node_modules/@myk-org/pi-vertex-claude",
      "/opt/node_modules/pi-web-access",
    ]);
    assert.equal(parsedSettings.enableInstallTelemetry, false);
    assert.deepEqual(JSON.parse(capturedTrustJson), { "/workspace": true });

    // 2. DEFAULT_PASSTHROUGH_ENV_KEYS + provider key + GH_TOKEN mirror + entrypoint env vars in 0o600 peer.env
    for (const expectedLine of [
      "PI_PEER_CNAME=parity-peer",
      "PI_PEER_PROJECT=demo",
      "PI_PEER_PURPOSE=Verify parity",
      "PI_PEER_PROVIDER=custom-llm",
      "PI_PEER_MODEL=custom-v1",
      "PI_COMS_PARENT_SESSION_ID=sess-parent-1958",
      "RTK_TELEMETRY_DISABLED=1",
      "GITHUB_TOKEN=ghp_secret_1958", // pragma: allowlist secret
      "GH_TOKEN=ghp_secret_1958", // pragma: allowlist secret
      "GEMINI_API_KEY=gem_secret_1958", // pragma: allowlist secret
      "OPENAI_API_KEY=oai_secret_1958", // pragma: allowlist secret
      "ANTHROPIC_API_KEY=ant_secret_1958", // pragma: allowlist secret
      "OPENROUTER_API_KEY=or_secret_1958", // pragma: allowlist secret
      "GOOGLE_CLOUD_PROJECT=gcp-proj-1958", // pragma: allowlist secret
      "GOOGLE_CLOUD_LOCATION=us-central1",
      "ANTHROPIC_VERTEX_PROJECT_ID=vertex-proj-1958", // pragma: allowlist secret
      "CLOUD_ML_REGION=us-east5",
      "PI_LOG_LEVEL=debug",
      "CUSTOM_PROVIDER_SECRET=custom_secret_1958", // pragma: allowlist secret
    ]) {
      assert.ok(capturedPeerEnv.includes(`${expectedLine}\n`), `missing env line: ${expectedLine}`);
    }
    assert.ok(DEFAULT_PASSTHROUGH_ENV_KEYS.includes("GEMINI_API_KEY"));

    // 3. Zero secrets in any Rex argv or --env flags or launch script!
    for (const argv of allRexArgvs) {
      assert.equal(argv.includes("--env"), false, "must never pass --env to rex");
      const joined = argv.join(" ");
      for (const secret of secretValues) {
        assert.equal(joined.includes(secret), false, `secret ${secret} leaked into rex argv!`);
      }
    }

    // 4. gitconfig.seed, gitignore.global, and host-qodo (0o600 auth.key)
    assert.match(capturedGitconfigSeed, /name = Peer Author/);
    assert.match(capturedGitconfigSeed, /email = peer@example\.com/);
    assert.match(capturedGitconfigSeed, /excludesFile = \/opt\/gitignore\.global/);
    assert.match(capturedGitconfigSeed, /directory = \*/);
    assert.equal(capturedGitignore, "*.swp\n.DS_Store\n");
    assert.equal(capturedQodoAuthKey, "qodo_secret_auth_key\n");
    assert.equal(capturedQodoAuthMode, 0o600);

    // 5. Launch script reuses buildPodmanRunArgs() directly with exact local Podman paths and /opt/entrypoint.sh
    const launchScript = allRunScripts.find((s) => s.includes("podman run")) ?? "";
    assert.ok(launchScript.includes("/home/worker/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef:/opt/pi-config:ro"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-runtime/pi-orchestrator-config-0123456789abcdef/scripts/podman-peer-entrypoint.sh:/opt/entrypoint.sh:ro"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-peers/parity-peer@demo/gitconfig.seed:/opt/gitconfig.seed:ro"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-peers/parity-peer@demo/gitignore.global:/opt/gitignore.global:ro"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-peers/parity-peer@demo/host-qodo:/opt/host-qodo:ro"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-peers/parity-peer@demo/workspace:/workspace:rw"));
    assert.ok(launchScript.includes("/home/worker/.pi/remote-peers/parity-peer@demo/agent:/home/peer/.pi/agent:rw"));
    // The peer reads global settings from ~/.pi/, so the synced file must be mounted there
    assert.ok(
      launchScript.includes(
        "/home/worker/.pi/remote-peers/parity-peer@demo/agent/pi-config-settings.json:/home/peer/.pi/pi-config-settings.json:ro",
      ),
    );
    assert.deepEqual(JSON.parse(capturedPiConfigSettings), {
      auto_compact_threshold_pct: 40,
      agent_overrides: { "docs-fetcher": { provider: "custom-llm", model: "cheap-v1" } },
    });
    assert.match(launchScript, /'-w' '\/workspace' '--env-file' '\/home\/worker\/\.pi\/remote-peers\/parity-peer@demo\/peer\.env' 'localhost\/pi-peer:8f00d03ffecf' '\/opt\/entrypoint\.sh'\)/);
    assert.equal(launchScript.includes("mkfifo"), false, "must not use bespoke FIFO shell wrapper");
  });

  it("rejects half-specified provider without model before any remote Rex call", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];

    const halfRes = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        provider: "google",
      }),
    );
    assert.equal(halfRes.ok, false);
    assert.match(halfRes.message, /provider and model together/i);
    assert.equal(rexCalls.length, 0);
  });

  it("omits GITHUB_TOKEN and GH_TOKEN for non-GitHub origins while forwarding provider keys", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];

    const nonGhRes = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://gitlab.example/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        deps: {
          hostEnv: {
            GITHUB_TOKEN: "ghp_must_not_leak", // pragma: allowlist secret
            GH_TOKEN: "ghp_must_not_leak_2", // pragma: allowlist secret
            GEMINI_API_KEY: "gem_allowed_key", // pragma: allowlist secret
          },
        },
      }),
    );
    assert.equal(nonGhRes.ok, true);
    const envWrite = rexCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite);
    assert.doesNotMatch(envWrite.stdinData, /GITHUB_TOKEN|GH_TOKEN|ghp_must_not_leak/);
    assert.match(envWrite.stdinData, /^GEMINI_API_KEY=gem_allowed_key$/m);
  });

  it("never inherits spawning peer's PI_COMS_SHUTDOWN_TOKEN or PI_COMS_PARENT_SESSION_ID from hostEnv", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];

    const res = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        deps: {
          hostEnv: {
            PI_COMS_SHUTDOWN_TOKEN: "host_peer_shutdown_secret", // pragma: allowlist secret
            PI_COMS_PARENT_SESSION_ID: "host_peer_parent_session",
            PI_COMS_INSTANCE_ID: "host_peer_instance_id",
            GEMINI_API_KEY: "gem_allowed_key", // pragma: allowlist secret
          },
        },
      }),
    );
    assert.equal(res.ok, true);
    const envWrite = rexCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite);
    assert.doesNotMatch(envWrite.stdinData, /PI_COMS_SHUTDOWN_TOKEN|host_peer_shutdown_secret/);
    assert.doesNotMatch(envWrite.stdinData, /PI_COMS_PARENT_SESSION_ID|host_peer_parent_session/);
    assert.doesNotMatch(envWrite.stdinData, /host_peer_instance_id/);
    assert.match(envWrite.stdinData, /^GEMINI_API_KEY=gem_allowed_key$/m);
  });

  it("removes staged host-qodo credentials when remote peer spawn fails post-staging", async () => {
    const machine = makeMachine({ backend: "podman" });
    const hostRoot = makeTempDir("pi-1958-qodo-cleanup-");
    const qodoDir = path.join(hostRoot, ".qodo");
    fs.mkdirSync(qodoDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(qodoDir, "auth.key"), "qodo_cleanup_secret\n", { mode: 0o600 });
    const rexCalls: CapturedRexCall[] = [];

    const res = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        deps: {
          collectHostQodoFiles: () => collectHostQodoAuthFiles(hostRoot),
          upsertSupervision: async () => false,
        },
      }),
    );
    assert.equal(res.ok, false);
    const qodoCleanup = rexCalls.find((c) => c.stdinData.includes("rm -rf -- '/home/worker/.pi/remote-peers/worker1@demo/host-qodo'"));
    assert.ok(qodoCleanup, "failed spawn must remove staged remote host-qodo directory");
  });

  it("removes entire remote peer directory with podman unshare fallback after podman rm -f when spawn fails post-launch (#2004)", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    const res = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
        remoteMachinesEnabled: true,
        deps: {
          upsertSupervision: async () => false,
        },
      }),
    );
    assert.equal(res.ok, false);
    const cleanupCalls = rexCalls.filter((c) => !c.stdinData.includes("podman run -d"));
    const rmContainerIdx = cleanupCalls.findIndex((c) => c.stdinData.includes("podman rm -f -- "));
    const expectedDirRm =
      "rm -rf -- '/home/worker/.pi/remote-peers/worker1@demo' 2>/dev/null || podman unshare rm -rf -- '/home/worker/.pi/remote-peers/worker1@demo' >/dev/null 2>&1 || true";
    const rmDirIdx = cleanupCalls.findIndex((c) => c.stdinData.includes(expectedDirRm));
    assert.ok(rmContainerIdx >= 0, "failed post-launch spawn must run podman rm -f");
    assert.ok(rmDirIdx > rmContainerIdx, "remote peer directory cleanup must run after podman rm -f");
    assert.ok(
      cleanupCalls[rmDirIdx]!.stdinData.includes("/home/worker/.pi/remote-peers/worker1@demo/.peer-owner"),
      "catch cleanup must verify .peer-owner marker before removing remote peer directory",
    );
  });

  it("preserves remote peer directory when post-launch catch podman rm -f fails (#2004)", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    const baseArgs = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      deps: {
        upsertSupervision: async () => false,
      },
    });
    const baseRunRex = baseArgs.deps!.rexDeps!.runRex!;
    baseArgs.deps!.rexDeps!.runRex = async (bin, args, opts) => {
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        if (script.includes("podman rm -f -- ") && !script.includes("podman run -d")) {
          rexCalls.push({ remoteCmd: args.join(" "), stdinData: script });
          return { exitCode: 1, stdout: "", stderr: "container still running" };
        }
      }
      return baseRunRex(bin, args, opts);
    };

    const res = await spawnRemoteSupervisedPeer(baseArgs);
    assert.equal(res.ok, false);
    const cleanupDirCall = rexCalls.find(
      (c) =>
        !c.stdinData.includes("podman run -d") &&
        c.stdinData.includes("rm -rf -- '/home/worker/.pi/remote-peers/worker1@demo'"),
    );
    assert.equal(cleanupDirCall, undefined, "must not remove remote peer directory when podman rm -f fails");
  });

  it("removes staged host-qodo credentials when chmod-parity-artifacts fails mid-staging", async () => {
    const machine = makeMachine({ backend: "podman" });
    const hostRoot = makeTempDir("pi-1958-qodo-chmod-fail-");
    const qodoDir = path.join(hostRoot, ".qodo");
    fs.mkdirSync(qodoDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(qodoDir, "auth.key"), "qodo_partial_secret\n", { mode: 0o600 });
    const rexCalls: CapturedRexCall[] = [];
    const baseArgs = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      deps: {
        collectHostQodoFiles: () => collectHostQodoAuthFiles(hostRoot),
      },
    });
    const baseRunRex = baseArgs.deps!.rexDeps!.runRex!;
    baseArgs.deps!.rexDeps!.runRex = async (bin, args, opts) => {
      if (args.includes("session.new_block")) {
        const payload = JSON.parse(args[args.length - 1] ?? "{}") as { options?: { command?: string[] } };
        const script = payload.options?.command?.[2] ?? "";
        if (script.includes("chmod 700 '/home/worker/.pi/remote-peers/worker1@demo/host-qodo'")) {
          rexCalls.push({ remoteCmd: args.join(" "), stdinData: script });
          return { exitCode: 1, stdout: "", stderr: "chmod: operation not permitted" };
        }
      }
      return baseRunRex(bin, args, opts);
    };

    const res = await spawnRemoteSupervisedPeer(baseArgs);
    assert.equal(res.ok, false);
    const qodoCleanup = rexCalls.find((c) =>
      c.stdinData.includes("rm -rf -- '/home/worker/.pi/remote-peers/worker1@demo/host-qodo'"),
    );
    assert.ok(qodoCleanup, "mid-staging failure after rex cp must remove staged remote host-qodo directory");
  });

  it("scripts/podman-peer-entrypoint.sh keeps detached pi stdin pipe open when container stdin is /dev/null", async () => {
    const tmp = makeTempDir("pi-1958-entrypoint-stdin-");
    const fakeBin = path.join(tmp, "bin");
    const fakeHome = path.join(tmp, "home");
    const markerFile = path.join(tmp, "pi-started.json");
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    // Fake `pi` that verifies stdin stays open (does NOT hit EOF immediately) and exits cleanly on EOF/SIGTERM
    fs.writeFileSync(
      path.join(fakeBin, "pi"),
      [
        "#!/usr/bin/env node",
        'const fs = require("node:fs");',
        "let eofImmediately = false;",
        "process.stdin.resume();",
        'process.stdin.on("end", () => { eofImmediately = true; });',
        "setTimeout(() => {",
        `  fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ argv: process.argv.slice(2), eofImmediately, rtkDisabled: process.env.RTK_TELEMETRY_DISABLED, purpose: process.env.PI_PEER_PURPOSE }));`,
        "  process.exit(eofImmediately ? 99 : 0);",
        "}, 150);",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const entrypointScript = path.resolve(process.cwd(), "scripts", "podman-peer-entrypoint.sh");
    const res = spawnSync("bash", [entrypointScript], {
      stdio: ["ignore", "pipe", "pipe"], // simulates detached `podman run -d` (/dev/null stdin)
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH || "/usr/bin:/bin"}`,
        PI_PEER_HOME: fakeHome,
        PI_PEER_CNAME: "detached-peer",
        PI_PEER_PROJECT: "demo",
        PI_PEER_PURPOSE: "--leading-dash-purpose",
        PI_PEER_PROVIDER: "google",
        PI_PEER_MODEL: "gemini-4-neon",
      },
    });

    assert.equal(res.status, 0, `entrypoint failed (status=${res.status}): ${res.stderr}`);
    const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    assert.equal(marker.eofImmediately, false, "pi stdin must stay open when container runs detached with /dev/null stdin");
    assert.equal(marker.rtkDisabled, "1");
    assert.equal(marker.purpose, "--leading-dash-purpose");
    assert.deepEqual(marker.argv, [
      "--mode",
      "rpc",
      "--coms",
      "--cname",
      "detached-peer",
      "--project",
      "demo",
      "--provider",
      "google",
      "--model",
      "gemini-4-neon",
    ]);
  });
});

describe("spawnRemoteSupervisedPeer rex forward share fallback (#2017)", () => {
  function makeStubForwardHandle(onClose?: () => void) {
    return {
      sharedUrl: "http://192.168.122.65:44123",
      host: "192.168.122.65",
      port: 44123,
      wsPeerUrl: "ws://192.168.122.65:44123/ws/peer",
      probeUrl: "http://192.168.122.65:44123/api/health",
      containerWsPeerUrl: "ws://host.containers.internal:44123/ws/peer",
      containerProbeUrl: "http://host.containers.internal:44123/api/health",
      command: "rex -S gpu-box forward share --bind * http://127.0.0.1:41234",
      close: () => {
        onClose?.();
      },
    };
  }

  it("falls back to scoped rex forward share on 0.0.0.0 hub when direct reverseHubOk is false and image is present", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let forwardCalls = 0;
    let seenForwardOpts: Record<string, unknown> | undefined;
    let persistedRecord: Record<string, unknown> | undefined;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      hubPort: 19192,
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: false,
          imagePresent: true,
          hubProbeUrl: url,
          versions: { podman: "podman version 6.1.3" },
          errors: [
            `Direct reverse hub probe from "${m.alias}" to ${url} failed (rc=7); peer spawns automatically fall back to a scoped \`rex forward share\` reverse tunnel.`,
          ],
          latencyMs: 15,
        }),
        startRexForward: async (_m, _port, opts) => {
          forwardCalls++;
          seenForwardOpts = opts as Record<string, unknown>;
          return makeStubForwardHandle();
        },
        upsertSupervision: async (rec) => {
          persistedRecord = rec as unknown as Record<string, unknown>;
          return true;
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, true, res.message);
    assert.equal(forwardCalls, 1);
    assert.equal(seenForwardOpts?.bindAddress, "*");
    assert.equal(seenForwardOpts?.localHubHost, "127.0.0.1");
    assert.equal(seenForwardOpts?.allowedBearerToken, "piws_secret_token");
    assert.equal(persistedRecord?.usedRexForward, true);

    const peerEnvCall = rexCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(peerEnvCall?.stdinData.includes("PI_WS_URL=ws://host.containers.internal:44123/ws/peer"));
    const launchCall = rexCalls.find((c) => c.stdinData.includes("podman run -d"));
    assert.ok(launchCall?.stdinData.includes("--add-host=host.containers.internal:host-gateway"));
  });

  it("auto-syncs missing Podman image AND falls back to rex forward share when both imagePresent and reverseHubOk are false", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let syncCalls = 0;
    let forwardCalls = 0;
    let persistedRecord: Record<string, unknown> | undefined;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      hubPort: 19192,
      autoSyncPodmanImage: true,
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: false,
          imagePresent: false,
          hubProbeUrl: url,
          versions: { podman: "podman version 6.1.3" },
          errors: [
            `Remote machine "${m.alias}" (podman backend): image "localhost/pi-peer:8f00d03ffecf" not found.`,
            `Direct reverse hub probe from "${m.alias}" to ${url} failed (rc=7); peer spawns automatically fall back to a scoped \`rex forward share\` reverse tunnel.`,
          ],
          latencyMs: 18,
        }),
        syncRemotePodmanImage: async () => {
          syncCalls++;
          return {
            ok: true,
            alias: machine.alias,
            targetImage: "localhost/pi-peer:8f00d03ffecf",
            method: "remote_build",
            durationMs: 25,
          };
        },
        startRexForward: async () => {
          forwardCalls++;
          return makeStubForwardHandle();
        },
        upsertSupervision: async (rec) => {
          persistedRecord = rec as unknown as Record<string, unknown>;
          return true;
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, true, res.message);
    assert.equal(syncCalls, 1);
    assert.equal(forwardCalls, 1);
    assert.equal(persistedRecord?.usedRexForward, true);
  });

  it("fails closed without calling startRexForward when probe.rexOk is false", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let forwardCalls = 0;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: false,
          backendOk: false,
          reverseHubOk: false,
          hubProbeUrl: url,
          versions: {},
          errors: ["Rex both-ends probe failed"],
          latencyMs: 5,
        }),
        startRexForward: async () => {
          forwardCalls++;
          return makeStubForwardHandle();
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, false);
    assert.equal(forwardCalls, 0);
  });

  it("fails closed without calling startRexForward when remote podman version is missing", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let forwardCalls = 0;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: false,
          imagePresent: false,
          hubProbeUrl: url,
          versions: { podman: null },
          errors: [
            `Remote machine "${m.alias}" (podman backend): "podman" was not found on PATH.`,
            `Direct reverse hub probe from "${m.alias}" to ${url} failed (rc=7).`,
          ],
          latencyMs: 8,
        }),
        startRexForward: async () => {
          forwardCalls++;
          return makeStubForwardHandle();
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, false);
    assert.equal(forwardCalls, 0);
  });

  it("fails closed without calling syncRemotePodmanImage or startRexForward when imagePresent is false and autoSyncPodmanImage is false", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let syncCalls = 0;
    let forwardCalls = 0;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      autoSyncPodmanImage: false,
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: false,
          reverseHubOk: false,
          imagePresent: false,
          hubProbeUrl: url,
          versions: { podman: "podman version 6.1.3" },
          errors: [
            `Remote machine "${m.alias}" (podman backend): image "localhost/pi-peer:8f00d03ffecf" not found.`,
            `Direct reverse hub probe from "${m.alias}" to ${url} failed (rc=7).`,
          ],
          latencyMs: 9,
        }),
        syncRemotePodmanImage: async () => {
          syncCalls++;
          return {
            ok: true,
            alias: machine.alias,
            targetImage: "localhost/pi-peer:8f00d03ffecf",
            method: "remote_build",
            durationMs: 10,
          };
        },
        startRexForward: async () => {
          forwardCalls++;
          return makeStubForwardHandle();
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, false);
    assert.equal(syncCalls, 0);
    assert.equal(forwardCalls, 0);
  });

  it("fails closed without calling startRexForward when probe reports unexpected errors beyond reverseHubOk", async () => {
    const machine = makeMachine({ backend: "podman" });
    const rexCalls: CapturedRexCall[] = [];
    let forwardCalls = 0;

    const args = makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", rexCalls, {
      remoteMachinesEnabled: true,
      hubBind: "0.0.0.0",
      deps: {
        probeRemoteMachine: async (m, url) => ({
          ok: false,
          alias: m.alias,
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: false,
          imagePresent: true,
          hubProbeUrl: url,
          versions: { podman: "podman version 6.1.3" },
          errors: [
            `Direct reverse hub probe from "${m.alias}" to ${url} failed (rc=7).`,
            "Unexpected remote preflight error",
          ],
          latencyMs: 9,
        }),
        startRexForward: async () => {
          forwardCalls++;
          return makeStubForwardHandle();
        },
      },
    });

    const res = await spawnRemoteSupervisedPeer(args);
    assert.equal(res.ok, false);
    assert.equal(forwardCalls, 0);
  });
});

describe("buildRemotePodmanLaunchScript global settings", () => {
  it("adds no settings mount when the host has no settings file", () => {
    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-abc123",
      podmanImage: "localhost/pi-peer:test",
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      envFile: "/home/worker/.pi/remote-peers/a@demo/peer.env",
      workspaceDir: "/home/worker/.pi/remote-peers/a@demo/workspace",
      agentDir: "/home/worker/.pi/remote-peers/a@demo/agent",
      probeUrl: "http://127.0.0.1:1/api/health",
      hubLeaseMs: 0,
    });
    assert.equal(script.includes("pi-config-settings.json"), false);
  });
});

describe("buildRemotePodmanLaunchScript reload loop (#2013)", () => {
  interface RemoteReloadHarnessOptions {
    waitPlan: readonly string[];
    hubLeaseMs: number;
    instanceId?: string;
    handoffOwner?: string;
    handoffEnv?: string;
  }

  function countContinueFlags(args: readonly string[]): { pairCount: number; tokenCount: number } {
    let pairCount = 0;
    let tokenCount = 0;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-e" && args[i + 1] === "PI_PEER_CONTINUE=1") {
        pairCount += 1;
      }
      if (args[i]?.includes("PI_PEER_CONTINUE")) {
        tokenCount += 1;
      }
    }
    return { pairCount, tokenCount };
  }

  function isPidAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
    }
  }

  async function waitForPidDead(pid: number, timeoutMs = 2_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return !isPidAlive(pid);
  }

  async function waitForFile(
    filePath: string,
    timeoutMs = 4_000,
    abortReason?: () => string | null,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) return;
      const reason = abortReason?.();
      if (reason) {
        throw new Error(`Aborted waiting for ${filePath}: ${reason}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${filePath}`);
  }

  function setupRemoteReloadHarness(opts: RemoteReloadHarnessOptions) {
    const tmp = makeTempDir("pi-2013-remote-reload-");
    const fakeBin = path.join(tmp, "bin");
    const stateDir = path.join(tmp, "state");
    const peerBaseDir = path.join(tmp, ".pi", "remote-peers", "w1@demo");
    const workspaceDir = path.join(peerBaseDir, "workspace");
    const agentDir = path.join(peerBaseDir, "agent");
    const envFile = path.join(peerBaseDir, "peer.env");
    const ownerFile = path.join(peerBaseDir, ".peer-owner");
    const workspaceFile = path.join(workspaceDir, "keep.txt");
    const agentFile = path.join(agentDir, "session.jsonl");
    const containerName = "pi-peer-w1";
    const instanceId = opts.instanceId ?? "inst-2013-primary";

    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(workspaceFile, "keep-across-reload\n", "utf8");
    fs.writeFileSync(agentFile, '{"type":"session"}\n', "utf8");
    fs.writeFileSync(envFile, "PI_PEER_CNAME=w1\nPI_PEER_PROJECT=demo\n", { mode: 0o600 });
    fs.writeFileSync(path.join(stateDir, "wait-plan.txt"), `${opts.waitPlan.join("\n")}\n`, "utf8");

    const stubPodman = [
      "#!/bin/sh",
      "set -eu",
      'STATE="$STUB_STATE"',
      'sub="${1:-}"',
      "shift || true",
      'case "$sub" in',
      "  image)",
      '    if [ "${1:-}" = "exists" ]; then exit 0; fi',
      "    exit 1",
      "    ;;",
      "  rm)",
      '    target=""',
      '    for arg in "$@"; do target="$arg"; done',
      '    if [ -f "$STATE/container.active" ]; then',
      '      active=$(cat "$STATE/container.active")',
      '      if [ "$target" = "$STUB_CONTAINER_NAME" ] || [ "$target" = "$active" ]; then',
      '        rm -f "$STATE/container.active"',
      "      fi",
      "    fi",
      '    printf \'rm:%s\\n\' "$target" >> "$STATE/events.log"',
      "    exit 0",
      "    ;;",
      "  inspect)",
      '    if [ ! -f "$STATE/container.active" ]; then exit 1; fi',
      '    case "$*" in',
      "      *State.Running*) printf 'true\\n' ;;",
      '      *) cat "$STATE/container.active" ;;',
      "    esac",
      "    exit 0",
      "    ;;",
      "  run)",
      "    n=0",
      '    if [ -f "$STATE/run.count" ]; then n=$(cat "$STATE/run.count"); fi',
      "    n=$((n + 1))",
      '    printf \'%s\\n\' "$n" > "$STATE/run.count"',
      '    cid="cid-$n"',
      '    printf \'%s\\n\' "$cid" > "$STATE/container.active"',
      '    printf \'run:%s\\n\' "$n" >> "$STATE/events.log"',
      '    printf \'%s\\n\' "$@" > "$STATE/run-$n.args"',
      "    env_ok=0; ws_ok=0; agent_ok=0",
      '    if [ -f "$STUB_ENV_FILE" ]; then env_ok=1; fi',
      '    if [ -f "$STUB_WORKSPACE_FILE" ]; then ws_ok=1; fi',
      '    if [ -f "$STUB_AGENT_FILE" ]; then agent_ok=1; fi',
      '    printf \'env=%s workspace=%s agent=%s\\n\' "$env_ok" "$ws_ok" "$agent_ok" > "$STATE/run-$n.files"',
      '    printf \'%s\\n\' "$cid"',
      "    exit 0",
      "    ;;",
      "  logs)",
      '    cid=""',
      '    for arg in "$@"; do cid="$arg"; done',
      '    printf \'%s\\n\' "$$" >> "$STATE/log-pids.txt"',
      '    : > "$STATE/logs-ready-$cid"',
      "    exec sleep 60",
      "    ;;",
      "  wait)",
      '    cid="${1:-}"',
      "    i=0",
      '    while [ ! -f "$STATE/logs-ready-$cid" ] && [ "$i" -lt 100 ]; do',
      "      sleep 0.01 2>/dev/null || sleep 1",
      "      i=$((i + 1))",
      "    done",
      "    n=0",
      '    if [ -f "$STATE/wait.count" ]; then n=$(cat "$STATE/wait.count"); fi',
      "    n=$((n + 1))",
      '    printf \'%s\\n\' "$n" > "$STATE/wait.count"',
      '    action=$(sed -n "${n}p" "$STATE/wait-plan.txt" || true)',
      '    case "$action" in',
      "      block)",
      '        printf \'wait:%s:block\\n\' "$n" >> "$STATE/events.log"',
      '        : > "$STATE/wait-ready"',
      "        exec sleep 60",
      "        ;;",
      "      handoff-block)",
      '        printf \'%s\\n\' "$STUB_HANDOFF_OWNER" > "$STUB_OWNER_FILE"',
      '        printf \'%s\' "$STUB_HANDOFF_ENV" > "$STUB_ENV_FILE"',
      '        printf \'wait:%s:handoff-block\\n\' "$n" >> "$STATE/events.log"',
      '        : > "$STATE/wait-ready"',
      "        exec sleep 60",
      "        ;;",
      "      handoff:*)",
      '        code="${action#handoff:}"',
      '        printf \'%s\\n\' "$STUB_HANDOFF_OWNER" > "$STUB_OWNER_FILE"',
      '        printf \'%s\' "$STUB_HANDOFF_ENV" > "$STUB_ENV_FILE"',
      '        printf \'wait:%s:%s\\n\' "$n" "$code" >> "$STATE/events.log"',
      '        printf \'%s\\n\' "$code"',
      "        exit 0",
      "        ;;",
      "      *)",
      '        code="${action:-0}"',
      '        printf \'wait:%s:%s\\n\' "$n" "$code" >> "$STATE/events.log"',
      '        printf \'%s\\n\' "$code"',
      "        exit 0",
      "        ;;",
      "    esac",
      "    ;;",
      "  unshare)",
      '    "$@"',
      "    ;;",
      "  *)",
      "    exit 1",
      "    ;;",
      "esac",
    ].join("\n");
    fs.writeFileSync(path.join(fakeBin, "podman"), `${stubPodman}\n`, { mode: 0o755 });

    const script = buildRemotePodmanLaunchScript({
      containerName,
      podmanImage: "localhost/pi-peer:test",
      cpus: 2,
      memory: "2g",
      pidsLimit: 256,
      envFile,
      workspaceDir,
      agentDir,
      peerBaseDir,
      instanceId,
      probeUrl: "http://127.0.0.1:1/api/health",
      hubLeaseMs: opts.hubLeaseMs,
    });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH || "/usr/bin:/bin"}`,
      STUB_STATE: stateDir,
      STUB_CONTAINER_NAME: containerName,
      STUB_ENV_FILE: envFile,
      STUB_WORKSPACE_FILE: workspaceFile,
      STUB_AGENT_FILE: agentFile,
      STUB_OWNER_FILE: ownerFile,
      STUB_HANDOFF_OWNER: opts.handoffOwner ?? "",
      STUB_HANDOFF_ENV: opts.handoffEnv ?? "",
    };

    const readLines = (filePath: string): string[] => {
      if (!fs.existsSync(filePath)) return [];
      const raw = fs.readFileSync(filePath, "utf8").trimEnd();
      return raw ? raw.split("\n") : [];
    };

    return {
      containerName,
      stateDir,
      peerBaseDir,
      workspaceDir,
      agentDir,
      envFile,
      ownerFile,
      workspaceFile,
      agentFile,
      script,
      env,
      readRunCount: (): number => {
        const countPath = path.join(stateDir, "run.count");
        return fs.existsSync(countPath) ? Number.parseInt(fs.readFileSync(countPath, "utf8").trim(), 10) : 0;
      },
      readRunArgs: (runIndex: number): string[] => readLines(path.join(stateDir, `run-${runIndex}.args`)),
      readRunFiles: (runIndex: number): string =>
        fs.readFileSync(path.join(stateDir, `run-${runIndex}.files`), "utf8").trim(),
      readEvents: (): string[] => readLines(path.join(stateDir, "events.log")),
      readLogPids: (): number[] => readLines(path.join(stateDir, "log-pids.txt")).map((line) => Number.parseInt(line, 10)),
    };
  }

  function runScriptSync(h: ReturnType<typeof setupRemoteReloadHarness>) {
    return spawnSync("/bin/sh", ["-c", h.script], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 10_000,
      env: h.env,
    });
  }

  async function runScriptUntilSigterm(h: ReturnType<typeof setupRemoteReloadHarness>): Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
  }> {
    const child = spawn("/bin/sh", ["-c", h.script], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: h.env,
    });
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    let exited = false;
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => {
        exited = true;
        exitInfo = { code, signal };
        resolve(exitInfo);
      });
    });

    try {
      await waitForFile(path.join(h.stateDir, "wait-ready"), 4_000, () =>
        exited ? `script exited early (code=${exitInfo.code}, signal=${exitInfo.signal}): ${stderr}` : null,
      );

      assert.ok(child.pid, "spawned /bin/sh must have a PID");
      process.kill(-child.pid, "SIGTERM");

      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          exitTimer = setTimeout(() => reject(new Error(`Timed out waiting for SIGTERM exit; stderr=${stderr}`)), 5_000);
          exitTimer.unref();
        }),
      ]).finally(() => {
        if (exitTimer) clearTimeout(exitTimer);
      });

      return { ...result, stderr };
    } finally {
      if (child.pid && !exited) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // already exited
        }
      }
    }
  }

  it("reloads on exit 75 and passes -e PI_PEER_CONTINUE=1 once without duplicating on consecutive reloads (hubLeaseMs=0)", () => {
    const reloadCode = String(WS_HUB_PEER_RELOAD_EXIT_CODE);
    const h = setupRemoteReloadHarness({
      waitPlan: [reloadCode, reloadCode, "0"],
      hubLeaseMs: 0,
    });

    const res = runScriptSync(h);

    assert.equal(res.status, 0, `launch script failed (status=${res.status}): ${res.stderr}`);
    assert.equal(h.readRunCount(), 3, "script must run container 3 times across two exit-75 reloads");
    assert.deepEqual(countContinueFlags(h.readRunArgs(1)), { pairCount: 0, tokenCount: 0 });
    assert.deepEqual(countContinueFlags(h.readRunArgs(2)), { pairCount: 1, tokenCount: 1 });
    assert.deepEqual(
      countContinueFlags(h.readRunArgs(3)),
      { pairCount: 1, tokenCount: 1 },
      "2nd reload must not duplicate -e PI_PEER_CONTINUE=1",
    );
  });

  it("preserves peer.env, workspace, and agent files across exit-75 reload iterations (hubLeaseMs=0)", () => {
    const reloadCode = String(WS_HUB_PEER_RELOAD_EXIT_CODE);
    const h = setupRemoteReloadHarness({
      waitPlan: [reloadCode, reloadCode, "0"],
      hubLeaseMs: 0,
    });

    const res = runScriptSync(h);

    assert.equal(res.status, 0, `launch script failed (status=${res.status}): ${res.stderr}`);
    assert.equal(h.readRunFiles(2), "env=1 workspace=1 agent=1", "run #2 must see preserved peer.env, workspace, and agent files");
    assert.equal(h.readRunFiles(3), "env=1 workspace=1 agent=1", "run #3 must see preserved peer.env, workspace, and agent files");
  });

  it("removes container, peer.env, and peerBaseDir on terminal exit 0 after reload (hubLeaseMs=0)", () => {
    const reloadCode = String(WS_HUB_PEER_RELOAD_EXIT_CODE);
    const h = setupRemoteReloadHarness({
      waitPlan: [reloadCode, "0"],
      hubLeaseMs: 0,
    });

    const res = runScriptSync(h);

    assert.equal(res.status, 0, `launch script failed (status=${res.status}): ${res.stderr}`);
    assert.equal(fs.existsSync(path.join(h.stateDir, "container.active")), false, "container must be removed after terminal exit 0");
    assert.deepEqual(h.readEvents(), [
      `rm:${h.containerName}`,
      "run:1",
      `wait:1:${reloadCode}`,
      `rm:${h.containerName}`,
      "run:2",
      "wait:2:0",
      `rm:${h.containerName}`,
    ]);
    assert.equal(fs.existsSync(h.envFile), false, "peer.env must be deleted after terminal exit 0");
    assert.equal(fs.existsSync(h.workspaceDir), false, "workspace must be deleted after terminal exit 0");
    assert.equal(fs.existsSync(h.agentDir), false, "agent dir must be deleted after terminal exit 0");
    assert.equal(fs.existsSync(h.peerBaseDir), false, "peerBaseDir must be deleted after terminal exit 0");
  });

  it("reaps stub podman logs followers across exit-75 reloads and terminal exit (hubLeaseMs=0)", async () => {
    const reloadCode = String(WS_HUB_PEER_RELOAD_EXIT_CODE);
    const h = setupRemoteReloadHarness({
      waitPlan: [reloadCode, reloadCode, "0"],
      hubLeaseMs: 0,
    });

    const res = runScriptSync(h);

    assert.equal(res.status, 0, `launch script failed (status=${res.status}): ${res.stderr}`);
    const logPids = h.readLogPids();
    assert.equal(logPids.length, 3, "each container run must spawn a logs follower");
    for (const pid of logPids) {
      assert.equal(await waitForPidDead(pid), true, `stub podman logs PID ${pid} must be dead after script exit`);
    }
  });

  it("reloads on exit 75 with PI_PEER_CONTINUE=1 when hub lease watchdog is armed (hubLeaseMs=60_000)", () => {
    const h = setupRemoteReloadHarness({
      waitPlan: [String(WS_HUB_PEER_RELOAD_EXIT_CODE), "0"],
      hubLeaseMs: 60_000,
    });

    const startedAt = Date.now();
    const res = runScriptSync(h);
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.status, 0, `launch script failed (status=${res.status}): ${res.stderr}`);
    assert.ok(elapsedMs < 5_000, `launch script with watchdog armed took too long (${elapsedMs}ms)`);
    assert.equal(h.readRunCount(), 2, "script must run container twice across one exit-75 reload");
    assert.deepEqual(countContinueFlags(h.readRunArgs(1)), { pairCount: 0, tokenCount: 0 });
    assert.deepEqual(countContinueFlags(h.readRunArgs(2)), { pairCount: 1, tokenCount: 1 });
    assert.equal(fs.existsSync(path.join(h.stateDir, "container.active")), false, "container must be removed after terminal exit 0");
    assert.equal(fs.existsSync(h.envFile), false, "peer.env must be deleted after terminal exit 0");
    assert.equal(fs.existsSync(h.peerBaseDir), false, "peerBaseDir must be deleted after terminal exit 0");
  });

  it("does not reload on non-75 error exit and removes peer.env and peerBaseDir", () => {
    const h = setupRemoteReloadHarness({
      waitPlan: ["1"],
      hubLeaseMs: 0,
    });

    const res = runScriptSync(h);

    assert.equal(res.status, 1, `expected exit code 1, got ${res.status}: ${res.stderr}`);
    assert.equal(h.readRunCount(), 1, "non-75 error exit must not trigger a reload");
    assert.equal(fs.existsSync(path.join(h.stateDir, "container.active")), false, "container must be removed on error exit");
    assert.equal(fs.existsSync(h.envFile), false, "peer.env must be deleted on error exit");
    assert.equal(fs.existsSync(h.peerBaseDir), false, "peerBaseDir must be deleted on error exit");
  });

  it("handles SIGTERM while waiting without reloading, removes container and peer files, and exits 130", async () => {
    const h = setupRemoteReloadHarness({
      waitPlan: ["block"],
      hubLeaseMs: 0,
    });

    const result = await runScriptUntilSigterm(h);

    assert.equal(result.signal, null, `expected trapped exit 130 rather than raw signal ${result.signal}`);
    assert.equal(result.code, 130, `expected SIGTERM trap exit code 130, got ${result.code}: ${result.stderr}`);
    assert.equal(h.readRunCount(), 1, "SIGTERM trap must not reload container");
    assert.equal(
      fs.existsSync(path.join(h.stateDir, "container.active")),
      false,
      "SIGTERM trap must remove active container via podman rm -f",
    );
    const events = h.readEvents();
    assert.ok(
      events.lastIndexOf(`rm:${h.containerName}`) > events.indexOf("run:1"),
      `expected podman rm -f after run:1, got events=${JSON.stringify(events)}`,
    );
    assert.equal(fs.existsSync(h.envFile), false, "SIGTERM trap must delete peer.env");
    assert.equal(fs.existsSync(h.peerBaseDir), false, "SIGTERM trap must delete peerBaseDir");

    const logPids = h.readLogPids();
    assert.equal(logPids.length, 1);
    assert.equal(await waitForPidDead(logPids[0]!), true, `stub podman logs PID ${logPids[0]} must be dead after SIGTERM`);
  });

  it("removes only its own CID and skips reloading when .peer-owner changes before exit 75", () => {
    const replacementOwner = "inst-2013-replacement";
    const replacementEnv = "PI_PEER_CNAME=w1\nPI_PEER_REPLACEMENT=1\n";
    const h = setupRemoteReloadHarness({
      waitPlan: [`handoff:${WS_HUB_PEER_RELOAD_EXIT_CODE}`],
      hubLeaseMs: 0,
      instanceId: "inst-2013-old",
      handoffOwner: replacementOwner,
      handoffEnv: replacementEnv,
    });

    const res = runScriptSync(h);

    assert.equal(
      res.status,
      WS_HUB_PEER_RELOAD_EXIT_CODE,
      `expected script to exit with ${WS_HUB_PEER_RELOAD_EXIT_CODE} after owner handoff, got ${res.status}: ${res.stderr}`,
    );
    assert.equal(h.readRunCount(), 1, "old script must not relaunch a 2nd container after .peer-owner handoff");
    const events = h.readEvents();
    const runIdx = events.indexOf("run:1");
    assert.ok(runIdx >= 0, `expected run:1 in events=${JSON.stringify(events)}`);
    const postRunEvents = events.slice(runIdx + 1);
    assert.ok(postRunEvents.includes("rm:cid-1"), `expected own-CID removal rm:cid-1 after run:1, got ${JSON.stringify(postRunEvents)}`);
    assert.equal(
      postRunEvents.includes(`rm:${h.containerName}`),
      false,
      `must not remove shared container name after .peer-owner handoff, got ${JSON.stringify(postRunEvents)}`,
    );
    assert.equal(fs.existsSync(h.peerBaseDir), true, "replacement peerBaseDir must be preserved");
    assert.equal(fs.existsSync(h.envFile), true, "replacement peer.env must be preserved");
    assert.equal(fs.readFileSync(h.envFile, "utf8"), replacementEnv, "replacement peer.env contents must remain intact");
    assert.equal(fs.readFileSync(h.ownerFile, "utf8").trim(), replacementOwner, "replacement .peer-owner must remain intact");
    assert.equal(fs.existsSync(h.workspaceFile), true, "replacement workspace files must remain intact");
    assert.equal(fs.existsSync(h.agentFile), true, "replacement agent files must remain intact");
  });

  it("removes only its own CID and preserves replacement peer files on SIGTERM after .peer-owner handoff", async () => {
    const replacementOwner = "inst-2013-replacement";
    const replacementEnv = "PI_PEER_CNAME=w1\nPI_PEER_REPLACEMENT=1\n";
    const h = setupRemoteReloadHarness({
      waitPlan: ["handoff-block"],
      hubLeaseMs: 0,
      instanceId: "inst-2013-old",
      handoffOwner: replacementOwner,
      handoffEnv: replacementEnv,
    });

    const result = await runScriptUntilSigterm(h);

    assert.equal(result.signal, null, `expected trapped exit 130 rather than raw signal ${result.signal}`);
    assert.equal(result.code, 130, `expected SIGTERM trap exit code 130, got ${result.code}: ${result.stderr}`);
    assert.equal(h.readRunCount(), 1, "SIGTERM trap must not relaunch container after .peer-owner handoff");
    const events = h.readEvents();
    const runIdx = events.indexOf("run:1");
    assert.ok(runIdx >= 0, `expected run:1 in events=${JSON.stringify(events)}`);
    const postRunEvents = events.slice(runIdx + 1);
    assert.ok(postRunEvents.includes("rm:cid-1"), `expected own-CID removal rm:cid-1 after run:1, got ${JSON.stringify(postRunEvents)}`);
    assert.equal(
      postRunEvents.includes(`rm:${h.containerName}`),
      false,
      `must not remove shared container name on SIGTERM after .peer-owner handoff, got ${JSON.stringify(postRunEvents)}`,
    );
    assert.equal(fs.existsSync(h.peerBaseDir), true, "replacement peerBaseDir must be preserved");
    assert.equal(fs.existsSync(h.envFile), true, "replacement peer.env must be preserved");
    assert.equal(fs.readFileSync(h.envFile, "utf8"), replacementEnv, "replacement peer.env contents must remain intact");
    assert.equal(fs.readFileSync(h.ownerFile, "utf8").trim(), replacementOwner, "replacement .peer-owner must remain intact");
    assert.equal(fs.existsSync(h.workspaceFile), true, "replacement workspace files must remain intact");
    assert.equal(fs.existsSync(h.agentFile), true, "replacement agent files must remain intact");
  });
});
