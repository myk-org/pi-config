/**
 * Unit tests for remote peer helpers, config bundle sanitization, GitHub token isolation,
 * Podman-only fail-closed enforcement, SSH port default 22 UX, SSH identityFile quoting,
 * and /coms-machines single-key removal.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  openComsMachinesOverlay,
  promptAddMachine,
  promptEditMachine,
  type ComsMachinesOverlayDeps,
  type RemoteMachineView,
  type UpdateRemoteMachineInput,
} from "../../../extensions/coms/coms-machines-ui.js";
import {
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
import { createRexIdentityFileEnv, type RexRunner } from "../../../extensions/shared/rex-remote.js";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";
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
    if (args.includes("run")) {
      const script = args[args.length - 1] ?? "";
      calls.push({ remoteCmd: args.join(" "), stdinData: script });
      const blockId = script.includes("REMOTE_HOME") ? "blk-home" : "blk-peer-1";
      return { exitCode: 0, stdout: JSON.stringify({ block_id: blockId }), stderr: "" };
    }
    if (args.includes("capture")) {
      return { exitCode: 0, stdout: args.includes("blk-home") ? `REMOTE_HOME=${remoteHome}\n` : "", stderr: "" };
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

describe("promptAddMachine SSH port default 22 and Podman-only (#1962)", () => {
  it("defaults SSH port to 22 when input is empty", async () => {
    const prompts: Array<{ title: string; placeholder?: string }> = [];
    const answers = ["gpu-box", "100.64.0.12", "", "", "", ""];
    let idx = 0;

    const result = await promptAddMachine(
      fakeCommandCtx({
        input: async (title, placeholder) => {
          prompts.push({ title, placeholder });
          return answers[idx++];
        },
        notify: () => {},
      }),
    );

    assert.ok(result, "expected AddRemoteMachineInput");
    assert.equal(result.port, 22);
    const portPrompt = prompts.find((p) => /SSH port/i.test(p.title));
    assert.ok(portPrompt, "must prompt for SSH port");
    assert.match(portPrompt.title, /\[default: 22\]/);
    assert.match(portPrompt.placeholder ?? "", /22/);
  });

  it("omits the backend prompt and always sets backend to 'podman'", async () => {
    const promptTitles: string[] = [];
    const answers = ["gpu-box", "100.64.0.12", "", "", "", ""];
    let idx = 0;

    const result = await promptAddMachine(
      fakeCommandCtx({
        input: async (title) => {
          promptTitles.push(title);
          return answers[idx++];
        },
        notify: () => {},
      }),
    );

    assert.ok(result);
    assert.equal(result.backend, "podman");
    assert.equal(promptTitles.some((t) => /backend|native/i.test(t)), false);
  });

  it("accepts a custom valid SSH port", async () => {
    const answers = ["gpu-box", "100.64.0.12", "worker", "2222", "8", "/home/me/.ssh/id_ed25519"];
    let idx = 0;
    const result = await promptAddMachine(
      fakeCommandCtx({
        input: async () => answers[idx++],
        notify: () => {},
      }),
    );
    assert.ok(result);
    assert.equal(result.port, 2222);
    assert.equal(result.user, "worker");
    assert.equal(result.maxPeers, 8);
    assert.equal(result.identityFile, "/home/me/.ssh/id_ed25519");
    assert.equal(result.backend, "podman");
  });

  it("rejects invalid SSH ports with an error notification", async () => {
    for (const badPort of ["0", "65536", "abc", "22.5"]) {
      const notices: Array<{ msg: string; level?: string }> = [];
      const answers = ["gpu-box", "100.64.0.12", "worker", badPort];
      let idx = 0;
      const result = await promptAddMachine(
        fakeCommandCtx({
          input: async () => answers[idx++],
          notify: (msg, level) => { notices.push({ msg, level }); },
        }),
      );
      assert.equal(result, null, `expected null for bad port "${badPort}"`);
      assert.ok(
        notices.some((n) => n.level === "error" && /SSH port/i.test(n.msg)),
        `expected error notice for bad port "${badPort}"`,
      );
    }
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

describe("openComsMachinesOverlay single-key x removal", () => {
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

  it("returns 'close' from listSpec.onKey('x', row) and false when no row is selected", async () => {
    let returnWithRow: unknown;
    let returnWithoutRow: unknown;
    let opened = 0;

    await withInteractiveEnv(() =>
      openComsMachinesOverlay(
        fakeCommandCtx({
          input: async () => undefined,
        }),
        makeDeps({
          openOverlay: (async (_ctx, options) => {
            opened += 1;
            if (opened === 1) {
              const row = options.listSpec.listItems()[0];
              const noopNotify = () => {};
              returnWithoutRow = options.listSpec.onKey?.("x", undefined, [], noopNotify);
              returnWithRow = options.listSpec.onKey?.("x", row, [], noopNotify);
            }
          }) as NonNullable<ComsMachinesOverlayDeps["openOverlay"]>,
        }),
      ),
    );

    assert.equal(returnWithoutRow, false);
    assert.equal(returnWithRow, "close");
  });

  it("closes on a single 'x' keypress without Esc and triggers removal confirmation", async () => {
    const inputPrompts: string[] = [];
    const removedAliases: string[] = [];
    let openCount = 0;
    let closedAfterKeys = -1;

    const custom = (<T,>(factory: FakeCustomFactory<T>) => {
      openCount += 1;
      if (openCount === 1) {
        return fakeCustom(factory, ["x"], {
          onClose: (delivered) => {
            closedAfterKeys = delivered;
          },
        });
      }
      return Promise.resolve(null as never);
    }) satisfies ExtensionUIContext["custom"];

    await withInteractiveEnv(() =>
      openComsMachinesOverlay(
        fakeCommandCtx({
          custom,
          input: async (title) => {
            inputPrompts.push(title);
            return sampleMachine.alias;
          },
          notify: () => {},
        }),
        makeDeps({
          removeMachine: async (alias) => {
            removedAliases.push(alias);
            return { ok: true, alias, revokedTokens: 1, disconnectedPeers: 0 };
          },
        }),
      ),
    );

    assert.equal(closedAfterKeys, 1);
    assert.equal(inputPrompts.length, 1);
    assert.match(inputPrompts[0], /Remove remote machine "gpu-box"/);
    assert.deepEqual(removedAliases, ["gpu-box"]);
  });

  it("promptEditMachine keeps current values on empty Enter and applies modified fields including identityFile clear", async () => {
    const existing: RemoteMachineView = {
      ...sampleMachine,
      identityFile: "/home/me/.ssh/id_ed25519",
    };

    // 1. All Enter (empty strings) preserves current values without nextAlias or identityFile change
    const keepAnswers = ["", "", "", "", "", ""];
    let keepIdx = 0;
    const keepRes = await promptEditMachine(
      fakeCommandCtx({ input: async () => keepAnswers[keepIdx++] }),
      existing,
    );
    assert.deepEqual(keepRes, {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      maxPeers: 4,
    });

    // 2. Modify alias, host, port, user, maxPeers, and clear identityFile with "-"
    const editAnswers = ["gpu-box-2", "10.0.0.99", "2200", "ops", "10", "-"];
    let editIdx = 0;
    const editRes = await promptEditMachine(
      fakeCommandCtx({ input: async () => editAnswers[editIdx++] }),
      existing,
    );
    assert.deepEqual(editRes, {
      alias: "gpu-box",
      nextAlias: "gpu-box-2",
      host: "10.0.0.99",
      port: 2200,
      user: "ops",
      maxPeers: 10,
      identityFile: "",
    });
  });

  it("opens edit prompts on single 'm' keypress and calls updateMachine", async () => {
    const updatedInputs: UpdateRemoteMachineInput[] = [];
    const answers = ["", "", "", "", "8", ""];
    let ansIdx = 0;
    let openCount = 0;
    let closedAfterKeys = -1;

    const custom = (<T,>(factory: FakeCustomFactory<T>) => {
      openCount += 1;
      if (openCount === 1) {
        return fakeCustom(factory, ["m"], {
          onClose: (delivered) => {
            closedAfterKeys = delivered;
          },
        });
      }
      return Promise.resolve(null as never);
    }) satisfies ExtensionUIContext["custom"];

    await withInteractiveEnv(() =>
      openComsMachinesOverlay(
        fakeCommandCtx({
          custom,
          input: async () => answers[ansIdx++],
          notify: () => {},
        }),
        makeDeps({
          updateMachine: async (input) => {
            updatedInputs.push(input);
            return {
              ok: true,
              machine: { ...sampleMachine, maxPeers: input.maxPeers ?? sampleMachine.maxPeers },
              sync: { attempted: false, ok: true },
            };
          },
        }),
      ),
    );

    assert.equal(closedAfterKeys, 1);
    assert.equal(updatedInputs.length, 1);
    assert.deepEqual(updatedInputs[0], {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      maxPeers: 8,
    });
  });
});
