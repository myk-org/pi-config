/**
 * Unit tests for remote peer helpers, config bundle sanitization, GitHub token isolation,
 * native supervisor fail-fast, SSH identityFile quoting, and /coms-machines single-key removal.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  openComsMachinesOverlay,
  type ComsMachinesOverlayDeps,
  type RemoteMachineView,
} from "../../../extensions/coms/coms-machines-ui.js";
import {
  buildRemoteGitCloneScript,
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
import {
  buildMachineSshCommand,
  type RemoteMachineProbeResult,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.js";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";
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
    sshOk: true,
    backendOk: true,
    reverseHubOk: true,
    hubProbeUrl: "http://10.0.0.1:7878/api/health",
    versions: {
      node: "22.19.0",
      pi: "1.4.0",
      git: "2.47.0",
      podman: machine.backend === "podman" ? "5.2.0" : null,
    },
    errors: [],
    latencyMs: 12,
  };
}

interface CapturedSshCall {
  remoteCmd: string;
  stdinData: string;
}

function makeSpawnArgs(
  machine: RemoteMachineRecord,
  remoteHome: string,
  httpsUrl: string,
  sshCalls: CapturedSshCall[],
  overrides: Partial<SpawnRemotePeerArgs> = {},
): SpawnRemotePeerArgs {
  const root = makeTempDir("remote-peer-spawn-");
  const agentDir = path.join(root, "agent");
  const peersDir = path.join(root, "peers");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(peersDir, { recursive: true });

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
    peersDir,
    podmanImage: "localhost/pi-peer:8f00d03ffecf",
    ...overrides,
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
      syncBundle: async () => {},
      runSsh: async (_m, remoteCmd, stdinData) => {
        sshCalls.push({
          remoteCmd,
          stdinData: Buffer.isBuffer(stdinData) ? stdinData.toString("utf8") : stdinData,
        });
        if (remoteCmd.includes("$HOME")) {
          return { stdout: `${remoteHome}\n`, stderr: "" };
        }
        return { stdout: "REMOTE_PID=43210\n", stderr: "" };
      },
      ...overrides.deps,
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
    assert.match(cmd, /^ssh -F \/dev\/null /);
    assert.match(cmd, /-p 2222 /);
    assert.match(cmd, /podman exec -it 'pi-peer-demo-worker1' bash$/);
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
    const sshCalls: CapturedSshCall[] = [];
    let tokenResolverCalls = 0;

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://evil.example/org/repo.git", sshCalls, {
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
          syncBundle: async () => {},
          runSsh: async (_m, remoteCmd, stdinData) => {
            sshCalls.push({
              remoteCmd,
              stdinData: Buffer.isBuffer(stdinData) ? stdinData.toString("utf8") : stdinData,
            });
            if (remoteCmd.includes("$HOME")) return { stdout: "/home/worker\n", stderr: "" };
            return { stdout: "REMOTE_PID=11111\n", stderr: "" };
          },
        },
      }),
    );

    assert.equal(result.ok, true);
    assert.equal(tokenResolverCalls, 0);
    const envWrite = sshCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite, "expected peer.env write call");
    assert.doesNotMatch(envWrite.stdinData, /GITHUB_TOKEN|ghp_super_secret_token/);

    const cloneCall = sshCalls.find((c) => c.stdinData.includes("git clone"));
    assert.ok(cloneCall, "expected git clone call");
    assert.doesNotMatch(cloneCall.stdinData, /GIT_ASKPASS/);
  });

  it("writes GITHUB_TOKEN and emits host-scoped GIT_ASKPASS for github.com HTTPS origins", async () => {
    const machine = makeMachine({ backend: "podman" });
    const sshCalls: CapturedSshCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", sshCalls, {
        remoteMachinesEnabled: true,
      }),
    );

    assert.equal(result.ok, true);
    const envWrite = sshCalls.find((c) => c.remoteCmd.includes("peer.env"));
    assert.ok(envWrite, "expected peer.env write call");
    assert.match(envWrite.stdinData, /^GITHUB_TOKEN=ghp_super_secret_token$/m);

    const cloneCall = sshCalls.find((c) => c.stdinData.includes("git clone"));
    assert.ok(cloneCall, "expected git clone call");
    assert.match(cloneCall.stdinData, /export GIT_ASKPASS=/);
    assert.match(cloneCall.stdinData, /\*github\.com\*/);
  });
});

describe("spawnRemoteSupervisedPeer remote_machines_enabled gate", () => {
  it("rejects spawning with an actionable remote_machines_enabled hint when disabled", async () => {
    const machine = makeMachine({ backend: "podman" });
    const sshCalls: CapturedSshCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", sshCalls, {
        remoteMachinesEnabled: false,
      }),
    );

    assert.equal(result.ok, false);
    assert.equal(result.pid, null);
    assert.match(result.message, /remote_machines_enabled/);
    assert.equal(sshCalls.length, 0);
  });

  it("fails closed with an actionable remote_machines_enabled hint when remoteMachinesEnabled is omitted and default setting is false", async () => {
    const machine = makeMachine({ backend: "podman" });
    const sshCalls: CapturedSshCall[] = [];
    const prevEnv = process.env.PI_REMOTE_MACHINES_ENABLED;
    delete process.env.PI_REMOTE_MACHINES_ENABLED;
    try {
      const result = await spawnRemoteSupervisedPeer(
        makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", sshCalls),
      );

      assert.equal(result.ok, false);
      assert.equal(result.pid, null);
      assert.match(result.message, /remote_machines_enabled/);
      assert.equal(sshCalls.length, 0);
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

  it("does not return reason 'remote' when an active remote record matches a live local peer", () => {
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
        [{ name: "worker1", project: "demo", signalPid: 54321, reason: "peer" }],
        `expected local peer kill when row.remote is ${String(remoteFlag)}`,
      );
    }
  });
});

describe("spawnRemoteSupervisedPeer native launch fail-fast", () => {
  it("exits non-zero when synced supervisor is absent and never falls back to pi --mode rpc", async () => {
    const machine = makeMachine({ alias: "native-box", backend: "native" });
    const remoteHome = makeTempDir("remote-native-home-");
    const sshCalls: CapturedSshCall[] = [];

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, remoteHome, "https://github.com/org/repo.git", sshCalls, {
        remoteMachinesEnabled: true,
      }),
    );
    assert.equal(result.ok, true);

    const launchCall = sshCalls.find((c) => c.stdinData.includes("coms-peer-supervisor.mjs"));
    assert.ok(launchCall, "expected native supervisor launch script");
    assert.doesNotMatch(launchCall.stdinData, /pi\s+--mode\s+rpc/);

    // Materialize peer.env in remoteHome WITHOUT creating _runtime/scripts/coms-peer-supervisor.mjs
    const peerBase = path.join(remoteHome, ".pi", "remote-peers", "worker1@demo");
    const peerEnvPath = path.join(peerBase, "peer.env");
    fs.mkdirSync(peerBase, { recursive: true });
    fs.writeFileSync(peerEnvPath, "PI_PEER_CNAME=worker1\n", { mode: 0o600 });

    const execRes = spawnSync("/bin/sh", ["-c", launchCall.stdinData], { encoding: "utf8" });
    assert.notEqual(execRes.status, 0, "launch script must fail non-zero when synced supervisor is absent");
    assert.match(execRes.stderr, /Synced supervisor .*coms-peer-supervisor\.mjs not found/);
    assert.equal(fs.existsSync(peerEnvPath), false, "peer.env must be cleaned up on fail-fast exit");
  });
});

describe("buildMachineSshCommand identityFile quoting", () => {
  it("POSIX single-quotes identityFile paths containing spaces and shell metacharacters", () => {
    const trickyPath = "/tmp/my keys/id$(uname)";
    const cmd = buildMachineSshCommand({
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      identityFile: trickyPath,
    });

    assert.ok(cmd.includes(`-i '${trickyPath}'`), `expected single-quoted identityFile in: ${cmd}`);

    // Parse the generated command with /bin/sh (printing args instead of executing ssh) to verify
    // metacharacters are not expanded and spaces do not split the -i argument.
    const argDump = execFileSync("/bin/sh", ["-c", `set -- ${cmd}; printf '%s\\0' "$@"`], {
      encoding: "utf8",
    });
    const argv = argDump.split("\0").slice(0, -1);
    const iIdx = argv.indexOf("-i");
    assert.notEqual(iIdx, -1);
    assert.equal(argv[iIdx + 1], trickyPath);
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
});

describe("buildRemotePodmanLaunchScript stdin keepalive", () => {
  function capturePodmanRunArgv(piArgs: readonly string[]): {
    podmanImage: string;
    runArgv: string[];
    containerCmd: string[];
  } {
    const tmp = makeTempDir("remote-podman-stdin-");
    const agentDir = path.join(tmp, "agent");
    const workspaceDir = path.join(tmp, "workspace");
    const envFile = path.join(tmp, "peer.env");
    const binDir = path.join(tmp, "bin");
    const argvDump = path.join(tmp, "podman-run.argv");
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(envFile, "PI_WS_TOKEN=tok\n", { mode: 0o600 });

    const podmanImage = "localhost/pi-peer:test123";
    const script = buildRemotePodmanLaunchScript({
      containerName: "pi-peer-demo-worker1",
      podmanImage,
      cpus: 4,
      memory: "4g",
      pidsLimit: 512,
      envFile,
      workspaceDir,
      agentDir,
      piArgs,
      probeUrl: "http://10.0.0.1:7878/api/health",
      hubLeaseMs: 60_000,
    });

    fs.writeFileSync(path.join(binDir, "id"), "#!/bin/sh\necho 1001\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "podman"),
      [
        "#!/bin/sh",
        'case "$1" in',
        "  image|rm) exit 0 ;;",
        "  inspect) exit 1 ;;",
        "  run)",
        `    printf '%s\\0' "$@" > ${JSON.stringify(argvDump)}`,
        "    echo fake-cid-456",
        "    exit 0 ;;",
        "esac",
        "exit 0",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    execFileSync("/bin/sh", [], {
      input: `${script}\n`,
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}` },
    });

    const runArgv = fs.readFileSync(argvDump, "utf8").split("\0").slice(0, -1);
    const imgIdx = runArgv.indexOf(podmanImage);
    assert.notEqual(imgIdx, -1, "expected podman image in podman run argv");
    return { podmanImage, runArgv, containerCmd: runArgv.slice(imgIdx + 1) };
  }

  it("passes -i for detached podman run stdin keepalive", () => {
    const { runArgv } = capturePodmanRunArgv(["--mode", "rpc", "--coms", "--cname", "worker1", "--project", "demo"]);
    assert.equal(runArgv[0], "run");
    assert.ok(runArgv.includes("-d"), "expected -d flag");
    assert.ok(runArgv.includes("-i"), "expected -i flag to keep detached stdin open");
    assert.ok(runArgv.includes("--init"), "expected --init flag for signal forwarding");
  });

  it("keeps process.stdin open without premature EOF under /dev/null stdin", () => {
    const piArgs = ["--mode", "rpc", "--coms", "--cname", "worker1", "--project", "demo"];
    const { containerCmd } = capturePodmanRunArgv(piArgs);
    const tmp = makeTempDir("remote-podman-eof-");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, "pi"),
      [
        `#!${process.execPath}`,
        "let eofSeen = false;",
        'process.stdin.on("data", () => {});',
        'process.stdin.on("end", () => { eofSeen = true; process.stdout.write("PREMATURE_EOF\\n"); process.exit(9); });',
        "process.stdin.resume();",
        "setTimeout(() => {",
        '  process.stdout.write(JSON.stringify({ eofSeen, argv: process.argv.slice(2) }) + "\\n");',
        "  process.exit(0);",
        "}, 200);",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const res = spawnSync(containerCmd[0], containerCmd.slice(1), {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, TMPDIR: tmp, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}` },
    });

    assert.equal(res.status, 0, `wrapper failed: stderr=${res.stderr} stdout=${res.stdout}`);
    const parsed = JSON.parse(res.stdout.trim()) as { eofSeen: boolean; argv: string[] };
    assert.equal(parsed.eofSeen, false);
    assert.deepEqual(parsed.argv, piArgs);
  });

  it("forwards SIGTERM directly to the exec'd pi process without hanging", async () => {
    const { containerCmd } = capturePodmanRunArgv(["--mode", "rpc", "--coms", "--cname", "worker1", "--project", "demo"]);
    const tmp = makeTempDir("remote-podman-term-");
    const binDir = path.join(tmp, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, "pi"),
      [
        `#!${process.execPath}`,
        'process.stdin.on("data", () => {});',
        'process.stdin.on("end", () => { process.exit(9); });',
        "process.stdin.resume();",
        'process.on("SIGTERM", () => { process.stdout.write("CLEAN_SIGTERM\\n"); process.exit(143); });',
        'process.stdout.write("READY\\n");',
        "setInterval(() => {}, 60000);",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );

    const child = spawn(containerCmd[0], containerCmd.slice(1), {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: tmp, PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}` },
    });

    let stdout = "";
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`timed out waiting for SIGTERM exit; stdout=${stdout}`));
      }, 5_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("READY\n")) {
          child.kill("SIGTERM");
        }
      });
      child.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });

    assert.equal(exited.code, 143);
    assert.equal(exited.signal, null);
    assert.match(stdout, /CLEAN_SIGTERM/);
  });
});

describe("buildRemoteGitCloneScript branch handling", () => {
  function runGit(dir: string, args: string[]): string {
    const env = isolatedGitEnv();
    return execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();
  }

  function setupBareOriginRepo(): {
    root: string;
    originUrl: string;
    seedDir: string;
    mainSha: string;
    featureSha: string;
  } {
    const root = makeTempDir("remote-git-origin-");
    const bareDir = path.join(root, "origin.git");
    const seedDir = path.join(root, "seed");
    const env = isolatedGitEnv();

    execFileSync("git", ["init", "--bare", "-b", "main", bareDir], { env, stdio: "ignore" });
    execFileSync("git", ["clone", bareDir, seedDir], { env, stdio: "ignore" });
    runGit(seedDir, ["config", "user.name", "Test User"]);
    runGit(seedDir, ["config", "user.email", "test@example.com"]);

    fs.writeFileSync(path.join(seedDir, "README.md"), "main-v1\n");
    runGit(seedDir, ["add", "README.md"]);
    runGit(seedDir, ["commit", "-m", "main v1"]);
    runGit(seedDir, ["push", "-u", "origin", "main"]);
    const mainSha = runGit(seedDir, ["rev-parse", "HEAD"]);

    runGit(seedDir, ["checkout", "-b", "feat/remote-branch"]);
    fs.writeFileSync(path.join(seedDir, "feature.txt"), "feat-v1\n");
    runGit(seedDir, ["add", "feature.txt"]);
    runGit(seedDir, ["commit", "-m", "feature v1"]);
    runGit(seedDir, ["push", "-u", "origin", "feat/remote-branch"]);
    const featureSha = runGit(seedDir, ["rev-parse", "HEAD"]);

    return { root, originUrl: `file://${bareDir}`, seedDir, mainSha, featureSha };
  }

  function runCloneScript(script: string): { status: number | null; stdout: string; stderr: string } {
    const env = isolatedGitEnv();
    const res = spawnSync("/bin/sh", [], {
      input: `${script}\n`,
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }

  it("clones a pushed remote branch directly on a fresh workspace", () => {
    const { root, originUrl, featureSha } = setupBareOriginRepo();
    const workspaceDir = path.join(root, "ws-pushed");

    const script = buildRemoteGitCloneScript({
      workspaceDir,
      httpsUrl: originUrl,
      branch: "feat/remote-branch",
    });
    const res = runCloneScript(script);

    assert.equal(res.status, 0, `expected exit 0, got stderr=${res.stderr}`);
    assert.equal(runGit(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "feat/remote-branch");
    assert.equal(runGit(workspaceDir, ["rev-parse", "HEAD"]), featureSha);
    assert.doesNotMatch(res.stdout, /REMOTE_GIT_BRANCH_FALLBACK=/);
  });

  it("falls back to origin default HEAD for an unpushed local branch on fresh clone", () => {
    const { root, originUrl, mainSha } = setupBareOriginRepo();
    const workspaceDir = path.join(root, "ws-unpushed");

    const script = buildRemoteGitCloneScript({
      workspaceDir,
      httpsUrl: originUrl,
      branch: "stage",
    });
    const res = runCloneScript(script);

    assert.equal(res.status, 0, `expected exit 0, got stderr=${res.stderr}`);
    assert.equal(runGit(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "stage");
    assert.equal(runGit(workspaceDir, ["rev-parse", "HEAD"]), mainSha);
    assert.match(res.stdout, /REMOTE_GIT_BRANCH_FALLBACK=stage/);
  });

  it("refreshes an existing workspace onto origin default HEAD for an unpushed local branch", () => {
    const { root, originUrl, seedDir } = setupBareOriginRepo();
    const workspaceDir = path.join(root, "ws-refresh-unpushed");

    const initialRes = runCloneScript(
      buildRemoteGitCloneScript({ workspaceDir, httpsUrl: originUrl, branch: "feat/remote-branch" }),
    );
    assert.equal(initialRes.status, 0, initialRes.stderr);

    // Advance default branch `main` on origin
    runGit(seedDir, ["checkout", "main"]);
    fs.writeFileSync(path.join(seedDir, "README.md"), "main-v2\n");
    runGit(seedDir, ["add", "README.md"]);
    runGit(seedDir, ["commit", "-m", "main v2"]);
    runGit(seedDir, ["push", "origin", "main"]);
    const newMainSha = runGit(seedDir, ["rev-parse", "HEAD"]);

    const refreshRes = runCloneScript(
      buildRemoteGitCloneScript({ workspaceDir, httpsUrl: originUrl, branch: "stage" }),
    );
    assert.equal(refreshRes.status, 0, `expected exit 0, got stderr=${refreshRes.stderr}`);
    assert.equal(runGit(workspaceDir, ["rev-parse", "--abbrev-ref", "HEAD"]), "stage");
    assert.equal(runGit(workspaceDir, ["rev-parse", "HEAD"]), newMainSha);
    assert.match(refreshRes.stdout, /REMOTE_GIT_BRANCH_FALLBACK=stage/);
  });

  it("refreshes an existing workspace onto the latest commit of a pushed remote branch", () => {
    const { root, originUrl, seedDir } = setupBareOriginRepo();
    const workspaceDir = path.join(root, "ws-refresh-pushed");

    const initialRes = runCloneScript(
      buildRemoteGitCloneScript({ workspaceDir, httpsUrl: originUrl, branch: "feat/remote-branch" }),
    );
    assert.equal(initialRes.status, 0, initialRes.stderr);

    fs.writeFileSync(path.join(seedDir, "feature.txt"), "feat-v2\n");
    runGit(seedDir, ["add", "feature.txt"]);
    runGit(seedDir, ["commit", "-m", "feature v2"]);
    runGit(seedDir, ["push", "origin", "feat/remote-branch"]);
    const newFeatureSha = runGit(seedDir, ["rev-parse", "HEAD"]);

    const refreshRes = runCloneScript(
      buildRemoteGitCloneScript({ workspaceDir, httpsUrl: originUrl, branch: "feat/remote-branch" }),
    );
    assert.equal(refreshRes.status, 0, `expected exit 0, got stderr=${refreshRes.stderr}`);
    assert.equal(runGit(workspaceDir, ["rev-parse", "HEAD"]), newFeatureSha);
    assert.doesNotMatch(refreshRes.stdout, /REMOTE_GIT_BRANCH_FALLBACK=/);
  });

  it("aborts non-zero when git ls-remote fails on an unreachable origin", () => {
    const root = makeTempDir("remote-git-fail-");
    const workspaceDir = path.join(root, "ws-unreachable");

    const script = buildRemoteGitCloneScript({
      workspaceDir,
      httpsUrl: `file://${path.join(root, "missing.git")}`,
      branch: "stage",
    });
    const res = runCloneScript(script);

    assert.notEqual(res.status, 0);
    assert.equal(fs.existsSync(workspaceDir), false);
  });

  it("logs remote_peer_git_branch_fallback with redacted origin URL when clone reports fallback", async () => {
    const machine = makeMachine({ backend: "podman" });
    const sshCalls: CapturedSshCall[] = [];
    const infoCalls: Array<{ event: string; payload: Record<string, unknown> }> = [];
    const logger = {
      debug: () => {},
      info: (event: string, payload?: Record<string, unknown>) => {
        if (payload) infoCalls.push({ event, payload });
      },
      warn: () => {},
      error: () => {},
    };

    const rawUrl = "https://github.com/org/repo.git?access_token=secret_query_tok#secret_frag";
    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", rawUrl, sshCalls, {
        remoteMachinesEnabled: true,
        deps: {
          resolveGitSpec: () => ({
            ok: true,
            spec: { httpsUrl: rawUrl, branch: "stage", headSha: "deadbeef" },
          }),
          logger,
          runSsh: async (_m, remoteCmd, stdinData) => {
            const text = Buffer.isBuffer(stdinData) ? stdinData.toString("utf8") : stdinData;
            sshCalls.push({ remoteCmd, stdinData: text });
            if (remoteCmd.includes("$HOME")) return { stdout: "/home/worker\n", stderr: "" };
            if (text.includes("git ls-remote")) {
              return { stdout: "REMOTE_GIT_BRANCH_FALLBACK=stage\n", stderr: "" };
            }
            return { stdout: "REMOTE_PID=43210\n", stderr: "" };
          },
        },
      }),
    );

    assert.equal(result.ok, true);
    const fallbackLogs = infoCalls.filter((c) => c.event === "remote_peer_git_branch_fallback");
    assert.equal(fallbackLogs.length, 1);
    assert.deepEqual(fallbackLogs[0].payload, {
      cname: "worker1",
      project: "demo",
      machine: "gpu-box",
      branch: "stage",
      httpsUrl: "https://github.com/org/repo.git",
    });
    assert.doesNotMatch(JSON.stringify(fallbackLogs[0].payload), /secret_query_tok|secret_frag/);
  });

  it("omits remote_peer_git_branch_fallback log when remote branch exists", async () => {
    const machine = makeMachine({ backend: "podman" });
    const sshCalls: CapturedSshCall[] = [];
    const infoEvents: string[] = [];
    const logger = {
      debug: () => {},
      info: (event: string) => {
        infoEvents.push(event);
      },
      warn: () => {},
      error: () => {},
    };

    const result = await spawnRemoteSupervisedPeer(
      makeSpawnArgs(machine, "/home/worker", "https://github.com/org/repo.git", sshCalls, {
        remoteMachinesEnabled: true,
        deps: { logger },
      }),
    );

    assert.equal(result.ok, true);
    assert.equal(infoEvents.includes("remote_peer_git_branch_fallback"), false);
  });
});
