/**
 * Focused runtime, protocol, and security-contract tests for remote machines (#1895).
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import {
  buildRemoteAttachCommand,
  buildSshBaseArgs,
  collectPlatformSafeConfigBundle,
  mintRemoteMachineToken,
  resolveHubProbeUrlForRemote,
  verifyMachineToken,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  clearSettingsCache,
  getSetting,
  isRemoteHubMode,
  setGlobalSettingsPath,
  updateSetting,
} from "../../../extensions/orchestrator/project-settings.ts";
import { createDaemonClient, spawnDaemon } from "../../../extensions/shared/daemon-manager.ts";
import { createLogger } from "../../../extensions/shared/logger.ts";
import { createPidashApiRouter, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import {
  startPiWsServer,
  type PiWsServerHandle,
  type StartPiWsServerOptions,
} from "../../../scripts/pi-ws-server.ts";

const servers: PiWsServerHandle[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeMachine(overrides: Partial<RemoteMachineRecord> = {}): {
  machine: RemoteMachineRecord;
  plaintextToken: string;
} {
  const { plaintextToken, tokenHash } = mintRemoteMachineToken();
  return {
    plaintextToken,
    machine: {
      alias: "gpu-box",
      host: "10.0.0.42",
      port: 2222,
      user: "worker",
      backend: "podman",
      maxPeers: 4,
      enabled: true,
      tokenHash,
      createdAt: "2026-01-01T00:00:00.000Z",
      ...overrides,
    },
  };
}

function invokeRouter(
  router: ReturnType<typeof createPidashApiRouter>,
  opts: { urlPath: string; remoteAddress?: string; host?: string },
): Promise<{ statusCode: number; json: () => any }> {
  return new Promise((resolve) => {
    let statusCode = 0;
    let bodyText = "";
    let ended = false;
    const req = {
      method: "GET",
      url: opts.urlPath,
      headers: { host: opts.host ?? "127.0.0.1:19190" },
      socket: { remoteAddress: opts.remoteAddress ?? "127.0.0.1" },
    } as unknown as IncomingMessage;
    const res = {
      get writableEnded() { return ended; },
      setHeader() {},
      writeHead(code: number) { statusCode = code; },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) bodyText += String(chunk);
        ended = true;
        resolve({ statusCode, json: () => JSON.parse(bodyText) });
      },
    } as unknown as ServerResponse;
    const url = new URL(opts.urlPath, `http://${opts.host ?? "127.0.0.1:19190"}`);
    router(url, req, res);
  });
}

function connectWsPeer(
  port: number,
  bearerToken: string,
): Promise<{ ok: true; ws: WebSocket } | { ok: false; status: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/peer`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    sockets.push(ws);
    let settled = false;
    const finish = (v: { ok: true; ws: WebSocket } | { ok: false; status: number }) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    ws.on("unexpected-response", (_req, res) => {
      finish({ ok: false, status: res.statusCode ?? 0 });
    });
    ws.on("error", (err) => {
      if (!settled) reject(err);
    });
    ws.on("open", () => {
      finish({ ok: true, ws });
    });
  });
}

async function startServer(opts: StartPiWsServerOptions = {}): Promise<PiWsServerHandle> {
  const handle = await startPiWsServer({
    port: 0,
    bind: "127.0.0.1",
    lockfilePath: null,
    ...opts,
  });
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try { ws.terminate(); } catch {}
  }
  for (const s of servers.splice(0)) {
    try { await s.stop(); } catch {}
  }
  setGlobalSettingsPath(null);
  clearSettingsCache();
  delete process.env.PI_WS_REMOTE_URL;
  delete process.env.PI_WS_REMOTE_TOKEN;
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("remote-machines settings isolation & API redaction", () => {
  it("rejects pi_ws_remote_url, pi_ws_remote_token, and remote_machines in project scope and masks secrets in /api/settings and /api/machines", async () => {
    const tmp = makeTmpDir("pi-rm-settings-");
    const repoDir = path.join(tmp, "repo");
    const globalPath = path.join(tmp, "global-settings.json");
    fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    const { machine, plaintextToken } = makeMachine({ identityFile: "/home/user/.ssh/id_ed25519" });

    assert.equal(updateSetting(repoDir, "project", "pi_ws_remote_url", "ws://10.0.0.5:19192").ok, false);
    assert.equal(updateSetting(repoDir, "project", "pi_ws_remote_token", plaintextToken).ok, false);
    assert.equal(updateSetting(repoDir, "project", "remote_machines", [machine]).ok, false);

    // Even if written manually to project file, global-only resolution ignores project layer
    fs.writeFileSync(
      path.join(repoDir, ".pi", "pi-config-settings.json"),
      JSON.stringify({
        pi_ws_remote_url: "ws://evil.example:19192",
        pi_ws_remote_token: "pirm_project_injected",
        remote_machines: [machine],
      }),
    );
    clearSettingsCache();
    assert.equal(getSetting(repoDir, "pi_ws_remote_url"), "");
    assert.equal(getSetting(repoDir, "pi_ws_remote_token"), "");
    assert.deepEqual(getSetting(repoDir, "remote_machines"), []);

    // Persist in global scope and verify masking across /api/settings and /api/machines
    assert.equal(updateSetting(repoDir, "global", "pi_ws_remote_token", plaintextToken).ok, true);
    assert.equal(updateSetting(repoDir, "global", "remote_machines", [machine]).ok, true);
    clearSettingsCache();

    const deps: PidashApiDeps = {
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getLivePeers: () => [
        {
          project: "repo",
          name: "worker-1",
          pid: 123,
          cwd: "/workspace/repo",
          purpose: "remote build",
          endpoint: "ws-hub://sess-1",
          busy: false,
          queueDepth: 0,
          contextUsedPct: 12,
          startedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
          remote: true,
          machine: "gpu-box",
          container: "pi-peer-repo-worker-1",
        },
      ],
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      defaultCwd: repoDir,
    };
    const router = createPidashApiRouter(deps);

    const settingsRes = await invokeRouter(router, {
      urlPath: `/api/settings?cwd=${encodeURIComponent(repoDir)}`,
    });
    assert.equal(settingsRes.statusCode, 200);
    const settingsJson = settingsRes.json();
    const tokenEntry = settingsJson.settings.find((s: any) => s.key === "pi_ws_remote_token");
    const machinesEntry = settingsJson.settings.find((s: any) => s.key === "remote_machines");
    assert.ok(tokenEntry);
    assert.ok(!JSON.stringify(tokenEntry).includes(plaintextToken));
    assert.ok(String(tokenEntry.effective).includes("••••"));
    assert.ok(machinesEntry);
    assert.equal(machinesEntry.effective[0].tokenHash, "sha256:••••");
    assert.ok(!JSON.stringify(machinesEntry).includes(machine.tokenHash));

    const localMachinesRes = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "127.0.0.1",
      host: "127.0.0.1:19190",
    });
    assert.equal(localMachinesRes.statusCode, 200);
    const localBody = localMachinesRes.json();
    assert.equal(localBody.count, 1);
    assert.equal(localBody.machines[0].alias, "gpu-box");
    assert.equal(localBody.machines[0].activePeers, 1);
    assert.equal(localBody.machines[0].hasToken, true);
    assert.equal(localBody.machines[0].identityFile, "/home/user/.ssh/id_ed25519");
    assert.equal("tokenHash" in localBody.machines[0], false);

    const remoteMachinesRes = await invokeRouter(router, {
      urlPath: "/api/machines",
      remoteAddress: "10.0.0.99",
      host: "10.0.0.1:19190",
    });
    assert.equal(remoteMachinesRes.statusCode, 200);
    const remoteBody = remoteMachinesRes.json();
    assert.equal("tokenHash" in remoteBody.machines[0], false);
    assert.equal("identityFile" in remoteBody.machines[0], false);
  });
});

describe("pi-ws-server SHA-256 remote machine token auth & authoritative stamping", () => {
  it("accepts valid machine token, stamps authoritative machine & remote:true ignoring spoofed fields, and rejects unknown/revoked/disabled/IP-mismatched tokens", async () => {
    const enabledRec = makeMachine({ alias: "gpu-box", host: "127.0.0.1", enabled: true });
    const disabledRec = makeMachine({ alias: "paused-box", host: "127.0.0.1", enabled: false });
    const ipMismatchRec = makeMachine({ alias: "strict-box", host: "10.99.88.77", enabled: true, verifySourceIp: true });

    let machines: RemoteMachineRecord[] = [enabledRec.machine, disabledRec.machine, ipMismatchRec.machine];

    assert.equal(verifyMachineToken(enabledRec.plaintextToken, enabledRec.machine.tokenHash), true);
    assert.equal(verifyMachineToken("pirm_wrong", enabledRec.machine.tokenHash), false);

    const server = await startServer({
      isLocalClient: () => false,
      machinesOptions: {
        loadMachines: () => machines,
        saveMachines: (next) => {
          machines = next;
          return { ok: true };
        },
      },
    });

    // Valid token connects and authoritatively stamps machine & remote:true
    const conn = await connectWsPeer(server.port, enabledRec.plaintextToken);
    assert.equal(conn.ok, true);
    if (!conn.ok) return;

    const welcomePromise = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for welcome")), 3_000);
      conn.ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "welcome") {
          clearTimeout(timer);
          resolve(msg);
        }
      });
    });

    conn.ws.send(
      JSON.stringify({
        type: "hello",
        role: "peer",
        protocolVersion: 1,
        sessionId: "remote-sess-1",
        project: "demo",
        cwd: "/remote/demo",
        // Deliberately spoofed machine/remote flags — server must overwrite them
        machine: "spoofed-host",
        remote: false,
      }),
    );

    const welcome = await welcomePromise;
    assert.equal(welcome.type, "welcome");
    const sess = server.sessionsHandler.getSession("remote-sess-1", { remoteCaller: false });
    assert.ok(sess);
    assert.equal(sess.remote, true);
    assert.equal(sess.machine, "gpu-box");

    // Unknown token -> 401
    const unknownRes = await connectWsPeer(server.port, "pirm_unknown_token_value");
    assert.deepEqual(unknownRes, { ok: false, status: 401 });

    // Disabled machine -> 403
    const disabledRes = await connectWsPeer(server.port, disabledRec.plaintextToken);
    assert.deepEqual(disabledRes, { ok: false, status: 403 });

    // Source-IP mismatch -> 403
    const ipMismatchRes = await connectWsPeer(server.port, ipMismatchRec.plaintextToken);
    assert.deepEqual(ipMismatchRes, { ok: false, status: 403 });

    // Revoked (removed from machines pool) -> 401
    machines = machines.filter((m) => m.alias !== "gpu-box");
    const revokedRes = await connectWsPeer(server.port, enabledRec.plaintextToken);
    assert.deepEqual(revokedRes, { ok: false, status: 401 });
  });
});

describe("SSH builders, platform-safe config bundle, remote-hub daemon guard, and loopback bind check", () => {
  it("buildSshBaseArgs enforces -F /dev/null & BatchMode=yes, and buildRemoteAttachCommand safely quotes podman & native targets", () => {
    const podmanMachine: RemoteMachineRecord = makeMachine({
      backend: "podman",
      host: "100.64.0.9",
      port: 2200,
      user: "alice",
      identityFile: "/tmp/my key/id_ed25519",
    }).machine;

    const sshArgs = buildSshBaseArgs(podmanMachine);
    assert.equal(sshArgs[0], "-F");
    assert.equal(sshArgs[1], "/dev/null");
    assert.ok(sshArgs.includes("BatchMode=yes"));
    assert.ok(sshArgs.includes("-i"));
    assert.ok(sshArgs.includes("/tmp/my key/id_ed25519"));

    const podmanAttach = buildRemoteAttachCommand(podmanMachine, { containerName: "pi-peer-demo-worker" });
    assert.ok(podmanAttach.startsWith("ssh -F /dev/null "));
    assert.ok(podmanAttach.includes("'/tmp/my key/id_ed25519'"));
    assert.ok(podmanAttach.includes("podman exec -it 'pi-peer-demo-worker' bash"));

    const nativeMachine: RemoteMachineRecord = makeMachine({ backend: "native", host: "100.64.0.10", user: "bob" }).machine;
    const nativeAttach = buildRemoteAttachCommand(nativeMachine, { workspaceDir: "/srv/my'repo dir" });
    assert.ok(nativeAttach.startsWith("ssh -F /dev/null "));
    assert.ok(nativeAttach.includes("bob@100.64.0.10"));
    assert.ok(nativeAttach.includes("/srv/my'\\''repo dir") || nativeAttach.includes("my'\"'\"'repo") || nativeAttach.includes("'\\''"));
  });

  it("collectPlatformSafeConfigBundle includes safe config files (auth.json 0o600) and excludes .env, ~/.ssh, node_modules, and symlinks", () => {
    const tmp = makeTmpDir("pi-rm-bundle-");
    const homeDir = path.join(tmp, "home");
    const agentDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(path.join(agentDir, "skills", "good-skill"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "skills", "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(agentDir, "skills", ".ssh"), { recursive: true });
    fs.mkdirSync(path.join(homeDir, ".ssh"), { recursive: true });

    fs.writeFileSync(path.join(agentDir, "auth.json"), '{"provider":"ok"}\n');
    fs.writeFileSync(path.join(agentDir, "settings.json"), '{"theme":"dark"}\n');
    fs.writeFileSync(path.join(agentDir, "skills", "good-skill", "SKILL.md"), "# Good Skill\n");
    fs.writeFileSync(path.join(agentDir, "skills", "good-skill", ".env"), "SECRET=1\n");
    fs.writeFileSync(path.join(agentDir, "skills", "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(agentDir, "skills", ".ssh", "id_rsa"), "PRIVATE KEY\n");
    fs.writeFileSync(path.join(homeDir, ".ssh", "id_ed25519"), "PRIVATE KEY\n");
    fs.symlinkSync(path.join(agentDir, "settings.json"), path.join(agentDir, "skills", "good-skill", "link.md"));

    const manifest = collectPlatformSafeConfigBundle(agentDir, { homeDir });
    const rels = manifest.files.map((f) => f.relPath);
    const authEntry = manifest.files.find((f) => f.relPath === "auth.json");

    assert.ok(authEntry);
    assert.equal(authEntry.mode, 0o600);
    assert.ok(rels.includes("settings.json"));
    assert.ok(rels.includes("skills/good-skill/SKILL.md"));
    assert.ok(!rels.some((r) => r.includes(".env")));
    assert.ok(!rels.some((r) => r.includes(".ssh")));
    assert.ok(!rels.some((r) => r.includes("node_modules")));
    assert.ok(!rels.some((r) => r.includes("link.md")));
    assert.ok(manifest.excluded.some((e) => e.includes(".env")));
    assert.ok(manifest.excluded.some((e) => e.includes("node_modules")));
    assert.ok(manifest.excluded.some((e) => e.includes("symlink")));
  });

  it("isRemoteHubMode prevents spawning local daemons in daemon-manager", async () => {
    const tmp = makeTmpDir("pi-rm-hubmode-");
    const globalPath = path.join(tmp, "global-settings.json");
    setGlobalSettingsPath(globalPath);
    clearSettingsCache();

    assert.equal(isRemoteHubMode(tmp), false);
    assert.equal(updateSetting(tmp, "global", "pi_ws_remote_url", "ws://10.0.0.5:19192/ws/peer").ok, true);
    clearSettingsCache();
    assert.equal(isRemoteHubMode(tmp), true);

    const logs: string[] = [];
    let jitiCalled = false;
    spawnDaemon({
      serverScript: "pidash-server.ts",
      logFile: path.join(tmp, "pidash.log"),
      env: {},
      log: (m) => logs.push(m),
      remoteHubMode: isRemoteHubMode(tmp),
      resolveJiti: () => {
        jitiCalled = true;
        return "/nonexistent/jiti";
      },
    });
    assert.equal(jitiCalled, false);
    assert.ok(logs.some((l) => l.includes("remote_hub_mode")));

    let spawnCalled = false;
    const fakePi = {
      on() {},
      registerCommand() {},
      events: { on() {}, emit() {} },
    } as any;
    const client = createDaemonClient(fakePi, {
      name: "pidash",
      settingKey: "pidash_enable",
      statusKey: "9-pidash",
      port: 19190,
      isRemoteHubMode: () => isRemoteHubMode(tmp),
      spawn: () => {
        spawnCalled = true;
        return 19190;
      },
      getStartupTimeoutSeconds: () => 5,
      stopDaemon: async () => {},
      onOpen: () => {},
      onMessage: () => {},
      log: createLogger("test-daemon"),
    });
    await client.connect({ cwd: tmp });
    const startRes = await client.executeAction("start", { cwd: tmp });
    const statusRes = await client.executeAction("status", { cwd: tmp });
    assert.equal(spawnCalled, false);
    assert.equal(startRes.ok, false);
    assert.equal(startRes.disabled, true);
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.disabled, true);
  });

  it("resolveHubProbeUrlForRemote rejects loopback pi_ws_bind and accepts non-loopback bind", () => {
    const v4Loopback = resolveHubProbeUrlForRemote({ bind: "127.0.0.1", port: 19192 });
    assert.equal(v4Loopback.ok, false);
    if (!v4Loopback.ok) assert.match(v4Loopback.error, /loopback/i);

    const v6Loopback = resolveHubProbeUrlForRemote({ bind: "::1", port: 19192 });
    assert.equal(v6Loopback.ok, false);
    if (!v6Loopback.ok) assert.match(v6Loopback.error, /loopback/i);

    const lan = resolveHubProbeUrlForRemote({ bind: "100.64.0.2", port: 19192 });
    assert.equal(lan.ok, true);
    if (lan.ok) {
      assert.equal(lan.probeUrl, "http://100.64.0.2:19192/api/health");
      assert.equal(lan.wsPeerUrl, "ws://100.64.0.2:19192/ws/peer");
    }
  });
});
