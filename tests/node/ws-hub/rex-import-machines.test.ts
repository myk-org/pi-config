/**
 * Single-behavior unit and integration tests for Issue #2007:
 * Native remote-only Rex host discovery, `machines.discover_rex`, `machines.import_rex`,
 * `machines.add` duplicate-on-add guard, ownership preservation, `PI_TEST_ISOLATED=1` fail-closed,
 * TUI `/coms-machines` auto-import / manual `R`, and PiDash `/api/machines` + browser auth parity.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_REX_IMPORT_MAX_PEERS,
  MAX_REMOTE_MAX_PEERS,
  mergeRemoteMachineUpdate,
  mintRemoteMachineToken,
  normalizeRexImportMaxPeersOptions,
  resolveRexImportMaxPeers,
  type RemoteMachineRecord,
} from "../../../extensions/shared/remote-machines.ts";
import {
  annotateDiscoveredRexHosts,
  clearRexHostsCache,
  discoverRemoteRexHosts,
  findMatchingRexRemoteHost,
  isLocalOrNonRemoteRexEndpoint,
  isPiConfigManagedRexHost,
  parseRemoteRexEndpoint,
  removeRexHostEntry,
  resolveRexServerTarget,
  type RexRunner,
} from "../../../extensions/shared/rex-remote.ts";
import {
  buildSettingsRpcSessionBinding,
  buildSettingsRpcTargetBinding,
  mintSettingsRpcAuth,
} from "../../../extensions/orchestrator/settings-authority.ts";
import {
  clearSettingsCache,
  setGlobalSettingsPath,
} from "../../../extensions/orchestrator/project-settings.ts";
import { createMachinesHandler } from "../../../scripts/ws-hub/machines-handler.ts";
import type { WsHubRpcContext } from "../../../scripts/ws-hub/hub.ts";
import { openComsMachinesOverlay, type ComsMachinesOverlayDeps } from "../../../extensions/coms/coms-machines-ui.ts";
import { triggerSettingsRexAutoImport } from "../../../extensions/orchestrator/settings-tui.ts";
import { collectMachines, type PidashApiDeps } from "../../../scripts/pidash-api.ts";
import { authorizeBrowserMachinesAction } from "../../../scripts/pidash-server.ts";
import { testPidashBrowserProof, testTuiSettingsProof } from "../helpers/settings-auth.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, type FakeCustomFactory, type FakeOverlayComponent } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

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

async function driveSingleMachinesOverlay(
  deps: ComsMachinesOverlayDeps,
  driver: (comp: FakeOverlayComponent, renderText: (width?: number) => string) => Promise<void>,
): Promise<{ customCalls: number; inputCalls: number }> {
  let customCalls = 0;
  let inputCalls = 0;

  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    customCalls += 1;
    return new Promise<T>((resolve, reject) => {
      let doneCalled = false;
      const done = (val: T) => {
        doneCalled = true;
        resolve(val);
      };
      Promise.resolve(factory(fakeTui({ rows: 36 }), fakeTheme(), fakeKeybindings(), done))
        .then(async (comp) => {
          const renderText = (width = 160) => stripAnsi(comp.render(width).join("\n"));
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
          inputCalls += 1;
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

  return { customCalls, inputCalls };
}

const SECRET = Buffer.from("issue-2007-test-secret-0123456789abcdef", "utf8");
const tmpDirs: string[] = [];

afterEach(() => {
  setGlobalSettingsPath(null);
  clearSettingsCache();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfiguredMachine(overrides: Partial<RemoteMachineRecord> = {}): RemoteMachineRecord {
  const { tokenHash } = mintRemoteMachineToken();
  return {
    alias: "existing-box",
    host: "10.0.0.10",
    port: 22,
    user: "alice",
    backend: "podman",
    maxPeers: 4,
    enabled: true,
    tokenHash,
    createdAt: "2026-12-21T00:00:00.000Z",
    ...overrides,
  };
}

function makeRpcCtx(overrides: Partial<WsHubRpcContext> = {}): {
  ctx: WsHubRpcContext;
  broadcasts: Array<{ domain: string; event: string; payload: unknown }>;
} {
  const broadcasts: Array<{ domain: string; event: string; payload: unknown }> = [];
  const ctx: WsHubRpcContext = {
    callerRole: "peer",
    callerSessionId: "sess-tui-2007",
    remoteCaller: false,
    isLoopback: true,
    broadcastEvent: (ev: any) => {
      broadcasts.push({ domain: ev.domain, event: ev.event, payload: ev.payload });
    },
    ...overrides,
  } as WsHubRpcContext;
  return { ctx, broadcasts };
}

function makeTuiAuth(action: string, sessionId = "sess-tui-2007"): string {
  return mintSettingsRpcAuth(testTuiSettingsProof("test-2007"), {
    action,
    binding: buildSettingsRpcSessionBinding(sessionId),
    secret: SECRET,
  });
}

function makeBrowserAuth(action: string, target: string): string {
  return mintSettingsRpcAuth(testPidashBrowserProof("test-2007-browser"), {
    action,
    binding: buildSettingsRpcTargetBinding("machines", "global", target),
    secret: SECRET,
  });
}

describe("Rex remote-only host discovery (#2007)", () => {
  it("parses ssh://, user@host:port, bare host, and IPv6 remote endpoints", () => {
    const ssh = parseRemoteRexEndpoint("ssh://alice@studio.tail1234.ts.net:2222", "fallback");
    assert.deepEqual(ssh, {
      raw: "ssh://alice@studio.tail1234.ts.net:2222",
      host: "studio.tail1234.ts.net",
      port: 2222,
      user: "alice",
      hasExplicitUser: true,
      hasExplicitPort: true,
    });

    const userHost = parseRemoteRexEndpoint("bob@192.168.10.44", "fallback");
    assert.deepEqual(userHost, {
      raw: "bob@192.168.10.44",
      host: "192.168.10.44",
      port: 22,
      user: "bob",
      hasExplicitUser: true,
      hasExplicitPort: false,
    });

    const bare = parseRemoteRexEndpoint("gpu-box.tailnet.ts.net", "devuser");
    assert.deepEqual(bare, {
      raw: "gpu-box.tailnet.ts.net",
      host: "gpu-box.tailnet.ts.net",
      port: 22,
      user: "devuser",
      hasExplicitUser: false,
      hasExplicitPort: false,
    });

    const ipv6 = parseRemoteRexEndpoint("ssh://ops@[fd7a:115c:a1e0::12]:2200", "devuser");
    assert.deepEqual(ipv6, {
      raw: "ssh://ops@[fd7a:115c:a1e0::12]:2200",
      host: "fd7a:115c:a1e0::12",
      port: 2200,
      user: "ops",
      hasExplicitUser: true,
      hasExplicitPort: true,
    });
  });

  it("strictly excludes unix sockets, named pipes, and loopback or unspecified addresses", () => {
    const blocked = [
      "unix:///tmp/rex.sock",
      "unix:/run/rex/server.sock",
      "/tmp/rex.sock",
      "~/.local/state/rex/run/server.sock",
      "\\\\.\\pipe\\rex-server",
      "//./pipe/rex-server",
      "pipe://rex",
      "localhost",
      "localhost:2222",
      "ssh://alice@localhost",
      "foo.localhost",
      "127.0.0.1",
      "127.0.1.1:22",
      "ssh://alice@127.0.0.1:2222",
      "::1",
      "[::1]:22",
      "0.0.0.0",
      "::",
      "::ffff:127.0.0.1",
    ];
    for (const ep of blocked) {
      assert.equal(isLocalOrNonRemoteRexEndpoint(ep), true, `expected ${ep} to be rejected as non-remote`);
    }
  });

  it("discovers remote-only Rex hosts via rex hosts list --json across home and this_machine and filters local host_id", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list" && args[2] === "--json") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hosts: [
              {
                id: "host:local-self",
                label: "this-box",
                endpoints: ["192.168.1.50"],
                host_id: "local-host-uuid-999",
                from: "home",
              },
              {
                id: "host:sock-only",
                label: "sock-box",
                endpoints: ["unix:///tmp/rex.sock", "127.0.0.1:7297"],
                from: "this_machine",
              },
              {
                id: "host:studio-1",
                label: "Studio",
                endpoints: ["ssh://alice@studio.tail1234.ts.net:2222"],
                host_id: "remote-host-uuid-1",
                source: "init.lua:4",
                added_from: "workstation",
                from: "home",
              },
              {
                id: "host:gpu-2",
                label: "gpu-node",
                endpoints: ["192.168.10.44"],
                host_id: "remote-host-uuid-2",
                from: "this_machine",
              },
            ],
          }),
        };
      }
      if (args[0] === "api" && args[1] === "call" && args[2] === "server.status") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({ host_id: "local-host-uuid-999" }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await discoverRemoteRexHosts({ runRex, fallbackUser: "devuser" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedFallback, false);
    assert.equal(res.localHostId, "local-host-uuid-999");
    assert.equal(res.hosts.length, 2);
    assert.deepEqual(
      res.hosts.map((h) => ({
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        from: h.from,
        source: h.source,
        piConfigManaged: h.piConfigManaged,
      })),
      [
        {
          label: "Studio",
          alias: "studio",
          host: "studio.tail1234.ts.net",
          port: 2222,
          user: "alice",
          from: "home",
          source: "init.lua:4",
          piConfigManaged: false,
        },
        {
          label: "gpu-node",
          alias: "gpu-node",
          host: "192.168.10.44",
          port: 22,
          user: "devuser",
          from: "this_machine",
          source: null,
          piConfigManaged: false,
        },
      ],
    );
    assert.deepEqual(calls[0], ["hosts", "list", "--json"]);
  });

  it("unwraps Rex 1.1.0 rex hosts list --json wrapper entries", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list" && args[2] === "--json") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            home: {
              label: "",
              endpoint: "unix:///run/user/18812/rex/server.sock",
              this_machine: true,
              reached: true,
            },
            hosts: [
              {
                host: {
                  id: "host:01a29aa9-04f3-7b99-bd03-b37a89a9533c",
                  label: "e2e-fedora-vm",
                  endpoints: ["ssh://pi-e2e@192.168.122.65"],
                  added_from: "myakove-thinkpadp1gen7.raanaii.csb",
                  updated_at: "2026-12-21T22:11:37.847039226Z",
                },
                from: "home",
                held: false,
              },
              {
                host: {
                  id: "host:01a29aa9-04f3-7b99-bd03-b37a89a9533d",
                  label: "mediaserver-pi-config",
                  endpoints: ["192.168.10.44:2222"],
                  added_from: "mediaserver.local",
                  updated_at: "2026-12-21T22:15:00.000000000Z",
                },
                from: "this_machine",
                held: true,
              },
              {
                host: {
                  id: "host:01a29aa9-04f3-7b99-bd03-b37a89a9533e",
                  label: "local-sock-only",
                  endpoints: ["unix:///run/user/18812/rex/server.sock", "127.0.0.1:22"],
                  added_from: "myakove-thinkpadp1gen7.raanaii.csb",
                  updated_at: "2026-12-21T22:16:00.000000000Z",
                },
                from: "home",
                held: false,
              },
            ],
            warnings: [],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await discoverRemoteRexHosts({ runRex, fallbackUser: "devuser" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedFallback, false);
    assert.deepEqual(calls, [["hosts", "list", "--json"]]);
    assert.deepEqual(
      res.hosts.map((h) => ({
        id: h.id,
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        hasExplicitUser: h.hasExplicitUser,
        endpoints: h.endpoints,
        addedFrom: h.addedFrom,
        from: h.from,
      })),
      [
        {
          id: "host:01a29aa9-04f3-7b99-bd03-b37a89a9533c",
          label: "e2e-fedora-vm",
          alias: "e2e-fedora-vm",
          host: "192.168.122.65",
          port: 22,
          user: "pi-e2e",
          hasExplicitUser: true,
          endpoints: ["ssh://pi-e2e@192.168.122.65"],
          addedFrom: "myakove-thinkpadp1gen7.raanaii.csb",
          from: "home",
        },
        {
          id: "host:01a29aa9-04f3-7b99-bd03-b37a89a9533d",
          label: "mediaserver-pi-config",
          alias: "mediaserver-pi-config",
          host: "192.168.10.44",
          port: 2222,
          user: "devuser",
          hasExplicitUser: false,
          endpoints: ["192.168.10.44:2222"],
          addedFrom: "mediaserver.local",
          from: "this_machine",
        },
      ],
    );
  });

  it("extracts localHostId from home section marked this_machine: true", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list" && args[2] === "--json") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            home: {
              label: "",
              endpoint: "unix:///run/user/18812/rex/server.sock",
              this_machine: true,
              reached: true,
              host_id: "host-local-99",
            },
            hosts: [
              {
                host: {
                  id: "host:local-self",
                  label: "this-workstation",
                  endpoints: ["ssh://alice@192.168.122.10"],
                  host_id: "host-local-99",
                },
                from: "home",
                held: false,
              },
              {
                host: {
                  id: "host:remote-1",
                  label: "remote-worker",
                  endpoints: ["ssh://alice@192.168.122.65:2222"],
                  host_id: "host-remote-1",
                },
                from: "home",
                held: false,
              },
            ],
            warnings: [],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await discoverRemoteRexHosts({ runRex, fallbackUser: "devuser" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedFallback, false);
    assert.equal(res.localHostId, "host-local-99");
    assert.deepEqual(calls, [["hosts", "list", "--json"]]);
    assert.deepEqual(
      res.hosts.map((h) => ({
        id: h.id,
        hostId: h.hostId,
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        from: h.from,
      })),
      [
        {
          id: "host:remote-1",
          hostId: "host-remote-1",
          label: "remote-worker",
          alias: "remote-worker",
          host: "192.168.122.65",
          port: 2222,
          user: "alice",
          from: "home",
        },
      ],
    );
  });

  it("falls back to flat rex api call hosts.list entries", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list") {
        return { exitCode: 2, stdout: "", stderr: "unknown flag: --json" };
      }
      if (args[0] === "api" && args[1] === "call" && args[2] === "hosts.list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hash: "flat-hash",
            hosts: [
              { label: "flat-remote", endpoints: ["ssh://ops@192.168.122.70"] },
              { label: "flat-local", endpoints: ["unix:///tmp/rex.sock"] },
            ],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const res = await discoverRemoteRexHosts({ runRex, fallbackUser: "devuser" });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedFallback, true);
    assert.deepEqual(calls, [
      ["hosts", "list", "--json"],
      ["api", "call", "hosts.list"],
    ]);
    assert.deepEqual(
      res.hosts.map((h) => ({
        id: h.id,
        label: h.label,
        alias: h.alias,
        host: h.host,
        port: h.port,
        user: h.user,
        hasExplicitUser: h.hasExplicitUser,
        endpoints: h.endpoints,
        addedFrom: h.addedFrom,
        from: h.from,
      })),
      [
        {
          id: null,
          label: "flat-remote",
          alias: "flat-remote",
          host: "192.168.122.70",
          port: 22,
          user: "ops",
          hasExplicitUser: true,
          endpoints: ["ssh://ops@192.168.122.70"],
          addedFrom: null,
          from: null,
        },
      ],
    );
  });

  it("falls back to rex api call hosts.list when rex hosts list --json is unsupported", async () => {
    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list") {
        return { exitCode: 2, stdout: "", stderr: "unknown flag: --json" };
      }
      if (args[0] === "api" && args[1] === "call" && args[2] === "hosts.list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hash: "abc",
            hosts: [
              { id: "host:1", label: "mediaserver", endpoints: ["ssh://ops@10.0.0.44:22"] },
              { id: "host:2", label: "loopback", endpoints: ["localhost:22"] },
            ],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const res = await discoverRemoteRexHosts({ runRex, localHostId: null });
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.usedFallback, true);
    assert.equal(res.hosts.length, 1);
    assert.equal(res.hosts[0]!.label, "mediaserver");
    assert.deepEqual(calls, [
      ["hosts", "list", "--json"],
      ["api", "call", "hosts.list"],
    ]);
  });

  it("fails closed under PI_TEST_ISOLATED=1 when no runRex runner is injected", async () => {
    const res = await discoverRemoteRexHosts({
      env: { ...process.env, PI_TEST_ISOLATED: "1" },
    });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.isolated, true);
    assert.match(res.error, /PI_TEST_ISOLATED=1/);
  });

  it("deduplicates discovered hosts by alias, endpoint, host+port, Rex id, and host_id", () => {
    const configured: RemoteMachineRecord[] = [
      makeConfiguredMachine({ alias: "by-alias", host: "10.0.0.1", port: 22, user: "u1" }),
      makeConfiguredMachine({ alias: "by-ep", host: "10.0.0.2", port: 2222, user: "u2" }),
      makeConfiguredMachine({ alias: "by-id", host: "10.0.0.3", port: 22, user: "u3", rexId: "host:uuid-3" }),
      makeConfiguredMachine({ alias: "by-hid", host: "10.0.0.4", port: 22, user: "u4", rexHostId: "hid-4" }),
    ];

    const annotated = annotateDiscoveredRexHosts(
      [
        {
          label: "BY-ALIAS",
          alias: "by-alias",
          id: null,
          hostId: null,
          host: "10.9.9.1",
          port: 22,
          user: "other",
          hasExplicitUser: true,
          endpoints: ["ssh://other@10.9.9.1"],
          source: null,
          managedBy: null,
          addedFrom: null,
          from: "home",
          piConfigManaged: false,
        },
        {
          label: "diff-name-same-ep",
          alias: "diff-name-same-ep",
          id: null,
          hostId: null,
          host: "10.0.0.2",
          port: 2222,
          user: "different-user",
          hasExplicitUser: false,
          endpoints: ["10.0.0.2:2222"],
          source: null,
          managedBy: null,
          addedFrom: null,
          from: "home",
          piConfigManaged: false,
        },
        {
          label: "renamed-rex-id",
          alias: "renamed-rex-id",
          id: "host:uuid-3",
          hostId: null,
          host: "10.9.9.3",
          port: 22,
          user: "u3",
          hasExplicitUser: true,
          endpoints: ["ssh://u3@10.9.9.3"],
          source: null,
          managedBy: null,
          addedFrom: null,
          from: "home",
          piConfigManaged: false,
        },
        {
          label: "renamed-host-id",
          alias: "renamed-host-id",
          id: null,
          hostId: "HID-4",
          host: "10.9.9.4",
          port: 22,
          user: "u4",
          hasExplicitUser: true,
          endpoints: ["ssh://u4@10.9.9.4"],
          source: null,
          managedBy: null,
          addedFrom: null,
          from: "home",
          piConfigManaged: false,
        },
        {
          label: "fresh-remote",
          alias: "fresh-remote",
          id: "host:uuid-5",
          hostId: "hid-5",
          host: "10.0.0.55",
          port: 22,
          user: "ops",
          hasExplicitUser: true,
          endpoints: ["ssh://ops@10.0.0.55"],
          source: "init.lua:9",
          managedBy: null,
          addedFrom: null,
          from: "home",
          piConfigManaged: false,
        },
      ],
      configured,
    );

    assert.equal(annotated[0]!.alreadyConfigured, true);
    assert.equal(annotated[0]!.matchedAlias, "by-alias");
    assert.equal(annotated[1]!.alreadyConfigured, true);
    assert.equal(annotated[1]!.matchedAlias, "by-ep");
    assert.equal(annotated[2]!.alreadyConfigured, true);
    assert.equal(annotated[2]!.matchedAlias, "by-id");
    assert.equal(annotated[3]!.alreadyConfigured, true);
    assert.equal(annotated[3]!.matchedAlias, "by-hid");
    assert.equal(annotated[4]!.alreadyConfigured, false);
    assert.equal(annotated[4]!.importable, true);
    assert.equal(annotated[4]!.reason, null);
  });

  it("routes imported user-owned Rex hosts natively via rex -S <label> even with bare host endpoints", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "api" && args[1] === "call" && args[2] === "hosts.list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hash: "h1",
            hosts: [{ id: "host:u1", label: "Studio", endpoints: ["studio.tail1234.ts.net"] }],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    clearRexHostsCache({ runRex });
    const target = await resolveRexServerTarget(
      { alias: "studio", host: "studio.tail1234.ts.net", port: 22, user: "alice" },
      { runRex, refresh: true },
    );
    assert.equal(target, "Studio");
  });

  it("uses persisted rexLabel for cleaned-up labels and falls back to sshTarget when edited or unverified", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "api" && args[1] === "call" && args[2] === "hosts.list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hash: "h3",
            hosts: [{ id: "host:hs1", label: "Home Server", endpoints: ["ssh://alice@10.0.0.50:22"] }],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    clearRexHostsCache({ runRex });

    const matched = await resolveRexServerTarget(
      { alias: "home-server", rexLabel: "Home Server", host: "10.0.0.50", port: 22, user: "alice" },
      { runRex, refresh: true },
    );
    assert.equal(matched, "Home Server");

    // After editing host in machines.update, must NOT route to stale Rex label; falls back to sshTarget
    const edited = await resolveRexServerTarget(
      { alias: "home-server", rexLabel: "Home Server", host: "10.0.0.99", port: 22, user: "alice" },
      { runRex, refresh: true },
    );
    assert.equal(edited, "ssh://alice@10.0.0.99");
  });

  it("fails closed when candidate entries carry host_id and server.status fails so local host cannot enter remote pool", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            { id: "host:self", label: "this-box", endpoints: ["192.168.1.50"], host_id: "local-uuid-1" },
          ]),
        };
      }
      if (args[2] === "server.status") {
        return { exitCode: 1, stdout: "", stderr: "server unavailable" };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };

    const res = await discoverRemoteRexHosts({ runRex });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /server\.status/i);
  });

  it("marks orphaned pi-config-managed Rex hosts non-importable and skips them in findMatchingRexRemoteHost", () => {
    const orphan = {
      label: "orphan-box",
      alias: "orphan-box",
      id: "host:o1",
      hostId: null,
      host: "10.0.0.77",
      port: 22,
      user: "ops",
      hasExplicitUser: true,
      endpoints: ["ssh://ops@10.0.0.77"],
      source: null,
      managedBy: "pi-config",
      addedFrom: "pi-config",
      from: "home",
      piConfigManaged: true,
    };
    const annotated = annotateDiscoveredRexHosts([orphan], []);
    assert.equal(annotated[0]!.importable, false);
    assert.equal(annotated[0]!.reason, "pi_config_managed");
    assert.equal(
      findMatchingRexRemoteHost({ alias: "orphan-box", host: "10.0.0.77", port: 22, user: "ops" }, [orphan]),
      null,
    );
  });

  it("preserves user-owned Rex hosts in removeRexHostEntry via isPiConfigManagedRexHost guard", async () => {
    assert.equal(isPiConfigManagedRexHost({ managed_by: "pi-config" }), true);
    assert.equal(isPiConfigManagedRexHost({ managed_by: "pi-config", source: "init.lua:4" }), false);
    assert.equal(isPiConfigManagedRexHost({}), false);

    const calls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      calls.push([...args]);
      if (args[2] === "hosts.list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hash: "h2",
            hosts: [{ id: "host:user-1", label: "studio", endpoints: ["studio.tail1234.ts.net"] }],
          }),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "should not call hosts.remove" };
    };
    const res = await removeRexHostEntry("studio", { runRex });
    assert.equal(res.ok, true);
    assert.equal(res.removed, false);
    assert.equal(calls.some((c) => c.includes("hosts.remove")), false);
  });
});

describe("pi-ws-server machines.discover_rex, machines.import_rex, and machines.add guard (#2007)", () => {
  it("imports discovered remote Rex hosts as enabled: false with sha256 tokenHash, zero hosts.put, and broadcasts machines.changed", async () => {
    const rexCalls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      rexCalls.push([...args]);
      if (args[0] === "hosts" && args[1] === "list" && args[2] === "--json") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            hosts: [
              {
                id: "host:studio-1",
                label: "Studio",
                endpoints: ["ssh://alice@studio.tail1234.ts.net:2222"],
                host_id: "hid-studio",
                from: "home",
              },
              {
                id: "host:local-1",
                label: "local-sock",
                endpoints: ["unix:///tmp/rex.sock"],
                from: "this_machine",
              },
            ],
          }),
        };
      }
      if (args[2] === "server.status") {
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ host_id: "hid-local" }) };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    let stored: RemoteMachineRecord[] = [makeConfiguredMachine({ alias: "existing-box", host: "10.0.0.10", port: 22, user: "alice" })];
    const tmpDismissed = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rex-dismissed-")), "dismissed.json");
    tmpDirs.push(path.dirname(tmpDismissed));
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
      rexDismissedPath: tmpDismissed,
    });

    const { ctx, broadcasts } = makeRpcCtx();
    const discRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "1",
      domain: "machines",
      method: "machines.discover_rex",
      params: {},
    })) as any;
    assert.equal(discRes.ok, true);
    assert.equal(discRes.importableCount, 1);
    assert.equal(discRes.hosts[0].label, "Studio");
    assert.equal(discRes.hosts[0].importable, true);

    const impRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "2",
      domain: "machines",
      method: "machines.import_rex",
      params: { _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;

    assert.equal(impRes.ok, true);
    assert.equal(impRes.imported.length, 1);
    assert.equal(impRes.imported[0].alias, "studio");
    assert.equal(impRes.imported[0].enabled, false);
    assert.equal(impRes.imported[0].backend, "podman");
    assert.equal(impRes.imported[0].maxPeers, DEFAULT_REX_IMPORT_MAX_PEERS);
    assert.equal(impRes.imported[0].rexImported, true);
    assert.equal("tokenHash" in impRes.imported[0], false);

    const persisted = stored.find((m) => m.alias === "studio")!;
    assert.ok(persisted);
    assert.equal(persisted.enabled, false);
    assert.match(persisted.tokenHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(persisted.rexId, "host:studio-1");
    assert.equal(persisted.rexHostId, "hid-studio");
    assert.equal(persisted.rexImported, true);

    // Zero hosts.put back into Rex!
    assert.equal(rexCalls.some((c) => c.includes("hosts.put")), false);

    // Broadcasted machines.changed with poolCapacity
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0]!.event, "machines.changed");
    assert.ok((broadcasts[0]!.payload as any).poolCapacity);

    // Second import is a clean deduplicated no-op
    const secondRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "3",
      domain: "machines",
      method: "machines.import_rex",
      params: { _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.imported.length, 0);
    assert.equal(secondRes.skipped.length, 1);
    assert.equal(secondRes.skipped[0].matchedAlias, "studio");
  });

  it("never deletes user-owned Rex hosts on machines.remove", async () => {
    const rexCalls: string[][] = [];
    const runRex: RexRunner = async (_bin, args) => {
      rexCalls.push([...args]);
      return { exitCode: 0, stdout: JSON.stringify({ hosts: [] }), stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [
      makeConfiguredMachine({ alias: "studio", rexImported: true, rexId: "host:studio-1", enabled: false }),
    ];
    const tmpDismissed = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rex-dismissed-rm-")), "dismissed.json");
    tmpDirs.push(path.dirname(tmpDismissed));
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
      rexDismissedPath: tmpDismissed,
    });

    const { ctx } = makeRpcCtx();
    const remRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "rem-1",
      domain: "machines",
      method: "machines.remove",
      params: { alias: "studio", _settingsAuth: makeTuiAuth("machines.remove") },
    })) as any;
    assert.equal(remRes.ok, true);
    assert.equal(stored.length, 0);
    assert.equal(rexCalls.some((c) => c.includes("hosts.remove")), false);
  });

  it("remembers removed rexImported machines during auto import and allows manual re-import", async () => {
    const tmpDismissed = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rex-dismissed-cycle-")), "dismissed.json");
    tmpDirs.push(path.dirname(tmpDismissed));
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            { id: "host:studio-9", label: "Studio", endpoints: ["ssh://alice@10.0.0.55:22"] },
          ]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
      rexDismissedPath: tmpDismissed,
    });

    const { ctx } = makeRpcCtx();
    const first = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "imp-1",
      domain: "machines",
      method: "machines.import_rex",
      params: { auto: true, _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;
    assert.equal(first.imported.length, 1);
    assert.equal(stored[0]!.rexLabel, "Studio");

    await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "rm-1",
      domain: "machines",
      method: "machines.remove",
      params: { alias: "studio", _settingsAuth: makeTuiAuth("machines.remove") },
    });
    assert.equal(stored.length, 0);

    // Subsequent auto-import skips the dismissed Rex host
    const autoAgain = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "imp-auto-2",
      domain: "machines",
      method: "machines.import_rex",
      params: { auto: true, _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;
    assert.equal(autoAgain.imported.length, 0);
    assert.equal(autoAgain.skipped[0]?.reason, "dismissed");

    // Explicit manual import clears dismissal and re-imports it
    const manual = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "imp-manual",
      domain: "machines",
      method: "machines.import_rex",
      params: { _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;
    assert.equal(manual.imported.length, 1);
    assert.equal(stored.length, 1);
  });

  it("fails closed on machines.add when Rex discovery fails during an outage and preserves concurrent edits", async () => {
    let stored: RemoteMachineRecord[] = [];
    const failHandler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      discoverRexHostsFn: async () => ({
        ok: false,
        hosts: [],
        command: "rex hosts list --json",
        exitCode: 1,
        stderr: "connection refused",
        error: "Rex server unreachable",
      }),
    });
    const { ctx } = makeRpcCtx();
    await assert.rejects(
      async () =>
        await failHandler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "add-outage",
          domain: "machines",
          method: "machines.add",
          params: {
            alias: "new-box",
            host: "10.0.0.70",
            port: 22,
            user: "ops",
            backend: "podman",
            _settingsAuth: makeTuiAuth("machines.add"),
          },
        }),
      (err: any) => err.code === "rex_unavailable" && /Rex host discovery failed/i.test(err.message),
    );
    assert.equal(stored.length, 0);

    // Verify concurrent machine added during Rex discovery is preserved (no read-await-write overwrite)
    const raceHandler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      provisionMachineFn: async () => ({
        ok: true,
        remoteSettingsPath: "~/.pi/pi-config-settings.json",
        hubWsUrl: "ws://10.0.0.1:19192",
      }),
      loadHubToken: () => "pihub_tok",
      ensureHubToken: () => "pihub_tok",
      getHubBind: () => "10.0.0.1",
      settingsAuthSecret: SECRET,
      rexHostRegistrySync: false,
      discoverRexHostsFn: async () => {
        stored = [...stored, makeConfiguredMachine({ alias: "concurrent-peer", host: "10.0.0.71" })];
        return { ok: true, hosts: [], command: "rex hosts list --json", usedFallback: false, localHostId: null };
      },
    });
    const raceRes = (await raceHandler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "add-race",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "new-box",
        host: "10.0.0.70",
        port: 22,
        user: "ops",
        backend: "podman",
        _settingsAuth: makeTuiAuth("machines.add"),
      },
    })) as any;
    assert.equal(raceRes.ok, true);
    assert.deepEqual(
      stored.map((m) => m.alias).sort(),
      ["concurrent-peer", "new-box"],
    );
  });

  it("allows authorized PiDash browser relay callers to run machines.import_rex", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([{ id: "host:b1", label: "build-node", endpoints: ["ssh://ci@10.0.1.9:22"] }]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
    });

    const { ctx } = makeRpcCtx({
      callerRole: "client",
      callerSessionId: undefined,
      remoteCaller: false,
      isLoopback: true,
    });
    const res = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "imp-browser",
      domain: "machines",
      method: "machines.import_rex",
      params: { _settingsAuth: makeBrowserAuth("machines.import_rex", "import_rex") },
    })) as any;
    assert.equal(res.ok, true);
    assert.equal(res.imported.length, 1);
    assert.equal(res.imported[0].alias, "build-node");
    assert.equal(res.imported[0].enabled, false);
  });

  it("rejects machines.add when the machine already exists in Rex by case-insensitive label", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            { id: "host:s1", label: "Studio", endpoints: ["ssh://alice@studio.tail1234.ts.net:2222"] },
          ]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
    });

    const { ctx } = makeRpcCtx();
    await assert.rejects(
      async () =>
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "add-dup-label",
          domain: "machines",
          method: "machines.add",
          params: {
            alias: "studio",
            host: "10.99.0.1",
            port: 22,
            user: "other",
            backend: "podman",
            _settingsAuth: makeTuiAuth("machines.add"),
          },
        }),
      (err: any) => {
        assert.equal(err.code, "conflict");
        assert.match(err.message, /already exists in Rex/i);
        assert.match(err.message, /Studio/);
        assert.match(err.message, /alice@studio\.tail1234\.ts\.net:2222/);
        assert.match(err.message, /use or enable the existing/i);
        return true;
      },
    );
    assert.equal(stored.length, 0);
  });

  it("rejects machines.add when the machine already exists in Rex by normalized endpoint even with a different alias", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            { id: "host:s2", label: "mediaserver", endpoints: ["ssh://myakove@192.168.10.44:22"] },
          ]),
        };
      }
      return { exitCode: 1, stdout: "", stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
    });

    const { ctx } = makeRpcCtx();
    await assert.rejects(
      async () =>
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "add-dup-ep",
          domain: "machines",
          method: "machines.add",
          params: {
            alias: "custom-alias",
            host: "192.168.10.44",
            port: 22,
            user: "myakove",
            backend: "podman",
            _settingsAuth: makeTuiAuth("machines.add"),
          },
        }),
      (err: any) => {
        assert.equal(err.code, "conflict");
        assert.match(err.message, /already exists in Rex/i);
        assert.match(err.message, /mediaserver/);
        assert.match(err.message, /myakove@192\.168\.10\.44:22/);
        return true;
      },
    );
    assert.equal(stored.length, 0);
  });

  it("allows machines.add for a genuinely new remote machine not present in Rex", async () => {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            { id: "host:s2", label: "mediaserver", endpoints: ["ssh://myakove@192.168.10.44:22"] },
          ]),
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ hosts: [] }), stderr: "" };
    };
    let stored: RemoteMachineRecord[] = [];
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      provisionMachineFn: async () => ({
        ok: true,
        remoteSettingsPath: "~/.pi/pi-config-settings.json",
        hubWsUrl: "ws://10.0.0.1:19192",
      }),
      loadHubToken: () => "pihub_test_token",
      ensureHubToken: () => "pihub_test_token",
      getHubBind: () => "10.0.0.1",
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
    });

    const { ctx } = makeRpcCtx();
    const res = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "add-new",
      domain: "machines",
      method: "machines.add",
      params: {
        alias: "brand-new",
        host: "10.0.0.88",
        port: 22,
        user: "ops",
        backend: "podman",
        _settingsAuth: makeTuiAuth("machines.add"),
      },
    })) as any;
    assert.equal(res.ok, true);
    assert.equal(res.machine.alias, "brand-new");
    assert.equal(stored.length, 1);
  });

  it("fails closed on machines.discover_rex under PI_TEST_ISOLATED=1 without injected runRex", async () => {
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => [],
      settingsAuthSecret: SECRET,
      rexDeps: { env: { ...process.env, PI_TEST_ISOLATED: "1" } },
    });

    const { ctx } = makeRpcCtx();
    const res = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "disc-iso",
      domain: "machines",
      method: "machines.discover_rex",
      params: {},
    })) as any;
    assert.equal(res.ok, false);
    assert.equal(res.isolated, true);
    assert.deepEqual(res.hosts, []);
  });

  it("findMatchingRexRemoteHost matches both by case-insensitive label and normalized endpoint", () => {
    const discovered = [
      {
        label: "Studio",
        alias: "studio",
        id: "host:1",
        hostId: null,
        host: "10.0.0.5",
        port: 2222,
        user: "alice",
        hasExplicitUser: true,
        endpoints: ["ssh://alice@10.0.0.5:2222"],
        source: null,
        managedBy: null,
        addedFrom: null,
        from: "home",
        piConfigManaged: false,
      },
    ];
    assert.equal(
      findMatchingRexRemoteHost({ alias: "studio", host: "10.0.0.99", port: 22, user: "bob" }, discovered)?.matchedBy,
      "label",
    );
    assert.equal(
      findMatchingRexRemoteHost({ alias: "other", host: "10.0.0.5", port: 2222, user: "alice" }, discovered)?.matchedBy,
      "endpoint",
    );
    assert.equal(
      findMatchingRexRemoteHost({ alias: "other", host: "10.0.0.99", port: 22, user: "bob" }, discovered),
      null,
    );
  });
});

describe("TUI /coms-machines auto-import, manual R, and duplicate-on-add notice (#2007)", () => {
  it("auto-imports remote Rex hosts on open and shows disabled notice, plus supports manual R re-scan", async () => {
    const importCalls: Array<{ auto?: boolean }> = [];
    let initialRendered = "";
    let afterManualR = "";

    const deps: ComsMachinesOverlayDeps = {
      listMachines: () => [],
      addMachine: async () => ({ ok: false, error: "unused" }),
      probeMachine: async () => ({
        ok: true,
        alias: "studio",
        backend: "podman",
        rexOk: true,
        backendOk: true,
        reverseHubOk: true,
        hubProbeUrl: "http://10.0.0.1:19192/api/health",
        versions: {},
        errors: [],
        latencyMs: 5,
      }),
      setMachineEnabled: async () => ({ ok: false, error: "unused" }),
      rotateMachineToken: async () => ({ ok: false, error: "unused" }),
      removeMachine: async () => ({ ok: false, error: "unused" }),
      importFromRex: async (opts) => {
        importCalls.push({ auto: opts?.auto });
        if (importCalls.length === 1) {
          return {
            ok: true,
            imported: [
              {
                alias: "studio",
                host: "10.0.0.5",
                port: 22,
                user: "alice",
                backend: "podman",
                maxPeers: 2,
                enabled: false,
                hasToken: true,
                createdAt: "2026-12-21T00:00:00.000Z",
                rexImported: true,
              },
            ],
            skipped: [],
          };
        }
        return {
          ok: true,
          imported: [],
          skipped: [{ label: "Studio", alias: "studio", matchedAlias: "studio", reason: "already_configured" }],
        };
      },
    };

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(deps, async (comp, renderText) => {
      initialRendered = renderText(200);
      comp.handleInput?.("R");
      await flushAsync();
      afterManualR = renderText(200);
      comp.handleInput?.("\x1b");
    });

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.deepEqual(importCalls, [{ auto: true }, { auto: false }]);
    assert.match(initialRendered, /Imported 1 remote Rex machine \(disabled\) — press 'e' to enable/);
    assert.match(afterManualR, /No new remote Rex machines to import \(1 already configured\)/);
  });

  it("surfaces full duplicate-on-add Rex error message cleanly when adding an existing Rex machine", async () => {
    const duplicateError =
      'Remote machine already exists in Rex (endpoint "alice@studio.tail1234.ts.net:2222" — Rex host "Studio" at alice@studio.tail1234.ts.net:2222). Use or enable the existing imported Rex machine in Remote Machines (/coms-machines or PiDash Machines) instead of adding a duplicate.';
    let afterSubmit = "";

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      {
        listMachines: () => [],
        addMachine: async () => ({ ok: false, error: duplicateError }),
        probeMachine: async () => ({
          ok: true,
          alias: "a",
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl: "",
          versions: {},
          errors: [],
          latencyMs: 0,
        }),
        setMachineEnabled: async () => ({ ok: false, error: "" }),
        rotateMachineToken: async () => ({ ok: false, error: "" }),
        removeMachine: async () => ({ ok: false, error: "" }),
      },
      async (comp, renderText) => {
        comp.handleInput?.("a");
        assert.match(renderText(), /Add remote machine/);

        // Alias
        comp.handleInput?.("\r");
        sendKeys(comp, "my-dup");
        comp.handleInput?.("\r");
        // Host
        comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        sendKeys(comp, "studio.tail1234.ts.net");
        comp.handleInput?.("\r");
        // Port
        comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "2222");
        comp.handleInput?.("\r");
        // User
        comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "alice");
        comp.handleInput?.("\r");
        // Max Peers -> commit via Ctrl+S
        comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "4");
        comp.handleInput?.("\x13");
        await flushAsync();

        afterSubmit = renderText(320);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.match(afterSubmit, /Remote machines \(Rex\)/);
    assert.match(afterSubmit, /already exists in Rex/);
    assert.match(afterSubmit, /Studio/);
    assert.match(afterSubmit, /alice@studio\.tail1234\.ts\.net:2222/);
  });

  it("opens overlay promptly when auto-import exceeds autoImportTimeoutMs", async () => {
    const started = Date.now();
    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      {
        listMachines: () => [],
        addMachine: async () => ({ ok: false, error: "" }),
        probeMachine: async () => ({
          ok: true,
          alias: "a",
          backend: "podman",
          rexOk: true,
          backendOk: true,
          reverseHubOk: true,
          hubProbeUrl: "",
          versions: {},
          errors: [],
          latencyMs: 0,
        }),
        setMachineEnabled: async () => ({ ok: false, error: "" }),
        rotateMachineToken: async () => ({ ok: false, error: "" }),
        removeMachine: async () => ({ ok: false, error: "" }),
        autoImportTimeoutMs: 40,
        importFromRex: () => new Promise(() => {}),
      },
      async (comp, renderText) => {
        assert.match(renderText(), /Remote machines \(Rex\)/);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.ok(Date.now() - started < 1000, "overlay should not stall waiting for slow auto-import");
  });

  it("triggers best-effort machines.import_rex on /pi-config-settings open when remote_machines_enabled is true", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settings-tui-rex-auto-"));
    tmpDirs.push(tmp);
    const settingsPath = path.join(tmp, "pi-config-settings.json");
    fs.writeFileSync(settingsPath, JSON.stringify({ remote_machines_enabled: true }), "utf8");
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();

    const rpcCalls: Array<{ domain: string; method: string; params: any }> = [];
    let importedCount = 0;
    const count = await triggerSettingsRexAutoImport({
      cwd: tmp,
      authProof: testTuiSettingsProof("settings-tui-test"),
      getWsHubClient: () => ({
        isConnected: () => true,
        getSessionId: () => "sess-settings-2007",
        rpc: async (domain: string, method: string, params: any) => {
          rpcCalls.push({ domain, method, params });
          return {
            ok: true,
            imported: [{ alias: "studio", enabled: false }],
          } as any;
        },
      }),
      onImported: (n) => {
        importedCount = n;
      },
    });

    assert.equal(count, 1);
    assert.equal(importedCount, 1);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0]!.domain, "machines");
    assert.equal(rpcCalls[0]!.method, "import_rex");
    assert.equal(rpcCalls[0]!.params.auto, true);
    assert.equal(typeof rpcCalls[0]!.params._settingsAuth, "string");

    // Disabled remote_machines_enabled skips RPC cleanly
    fs.writeFileSync(settingsPath, JSON.stringify({ remote_machines_enabled: false }), "utf8");
    clearSettingsCache();
    const skippedCount = await triggerSettingsRexAutoImport({
      cwd: tmp,
      authProof: testTuiSettingsProof("settings-tui-test"),
      getWsHubClient: () => ({
        isConnected: () => true,
        getSessionId: () => "sess-settings-2007",
        rpc: async () => {
          throw new Error("should not call rpc when disabled");
        },
      }),
    });
    assert.equal(skippedCount, 0);
  });
});

describe("PiDash /api/machines & browser action auth parity (#2007)", () => {
  it("exposes rexImportSupported and non-secret rexDiscovery on collectMachines with remote-caller redaction", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-rex-api-"));
    tmpDirs.push(tmp);
    const settingsPath = path.join(tmp, "pi-config-settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        remote_machines_enabled: true,
        pi_ws_hub_token: "pihub_super_secret",
        remote_machines: [
          makeConfiguredMachine({
            alias: "studio",
            host: "10.0.0.5",
            port: 22,
            user: "alice",
            enabled: false,
            rexId: "host:studio-1",
            rexHostId: "hid-studio-1",
            rexImported: true,
          }),
        ],
      }),
      "utf8",
    );
    setGlobalSettingsPath(settingsPath);
    clearSettingsCache();

    const deps: PidashApiDeps = {
      getPort: () => 19190,
      getBind: () => "0.0.0.0",
      getPiClients: () => new Map(),
      getBrowserCount: () => 0,
      getAsyncAgents: () => [],
      getRexDiscovery: () => ({
        ok: true,
        importableCount: 1,
        hosts: [
          {
            label: "gpu-box",
            alias: "gpu-box",
            host: "10.0.0.20",
            port: 22,
            user: "ops",
            endpoints: ["ssh://ops@10.0.0.20"],
            source: "init.lua:10",
            managedBy: null,
            addedFrom: "workstation",
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
        ],
        error: "local-diagnostic",
      }),
    };

    const localSnap = collectMachines(deps, tmp, { remoteCaller: false });
    assert.equal(localSnap.rexImportSupported, true);
    assert.equal(localSnap.hubToken, "pihub_super_secret");
    assert.equal(localSnap.rexDiscovery?.importableCount, 1);
    assert.equal(localSnap.rexDiscovery?.hosts[0]?.source, "init.lua:10");
    assert.equal(localSnap.machines[0]?.rexImported, true);
    assert.equal(localSnap.machines[0]?.rexId, "host:studio-1");

    const remoteSnap = collectMachines(deps, tmp, { remoteCaller: true });
    assert.equal(remoteSnap.rexImportSupported, true);
    assert.equal(remoteSnap.hubToken, undefined);
    assert.equal(remoteSnap.rexDiscovery?.importableCount, 1);
    assert.equal(remoteSnap.rexDiscovery?.hosts[0]?.label, "gpu-box");
    assert.equal(remoteSnap.rexDiscovery?.hosts[0]?.source, null);
    assert.deepEqual(remoteSnap.rexDiscovery?.hosts[0]?.endpoints, []);
    assert.equal(remoteSnap.rexDiscovery?.error, undefined);
    assert.equal(remoteSnap.machines[0]?.rexImported, true);
    assert.equal(remoteSnap.machines[0]?.rexId, undefined);
  });

  it("authorizes import_rex, add, and discover_rex honoring pidash_bind without localhost-only restrictions", () => {
    const allowedRemote = authorizeBrowserMachinesAction({
      rpcMethod: "import_rex",
      params: {},
      remoteAddress: "192.168.10.25",
      listenAddress: "0.0.0.0",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: true },
    });
    assert.equal(allowedRemote.ok, true);

    const allowedAdd = authorizeBrowserMachinesAction({
      rpcMethod: "add",
      params: { alias: "gpu-box" },
      remoteAddress: "192.168.10.25",
      listenAddress: "0.0.0.0",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: true },
    });
    assert.equal(allowedAdd.ok, true);

    const blockedNoSession = authorizeBrowserMachinesAction({
      rpcMethod: "import_rex",
      params: {},
      remoteAddress: "127.0.0.1",
      listenAddress: "127.0.0.1",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: false },
    });
    assert.equal(blockedNoSession.ok, false);

    const blockedBindMismatch = authorizeBrowserMachinesAction({
      rpcMethod: "discover_rex",
      params: {},
      remoteAddress: "192.168.10.25",
      listenAddress: "127.0.0.1",
      uiAuth: { hasValidOrigin: true, hasValidUiSession: true },
    });
    assert.equal(blockedBindMismatch.ok, false);
  });
});

describe("Rex import maxPeers & per-host maxPeersByAlias (#2027)", () => {
  function makeStubOverlayDeps(
    overrides: Partial<ComsMachinesOverlayDeps> = {},
  ): ComsMachinesOverlayDeps {
    return {
      listMachines: () => [],
      addMachine: async () => ({ ok: false, error: "" }),
      probeMachine: async () => ({
        ok: true,
        alias: "a",
        backend: "podman",
        rexOk: true,
        backendOk: true,
        reverseHubOk: true,
        hubProbeUrl: "",
        versions: {},
        errors: [],
        latencyMs: 0,
      }),
      setMachineEnabled: async () => ({ ok: false, error: "" }),
      rotateMachineToken: async () => ({ ok: false, error: "" }),
      removeMachine: async () => ({ ok: false, error: "" }),
      ...overrides,
    };
  }

  function makeRexImportHandler(hosts: Array<Record<string, unknown>>) {
    const runRex: RexRunner = async (_bin, args) => {
      if (args[0] === "hosts" && args[1] === "list") {
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ hosts }) };
      }
      if (args[2] === "server.status") {
        return { exitCode: 0, stderr: "", stdout: JSON.stringify({ host_id: "hid-local" }) };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    let stored: RemoteMachineRecord[] = [];
    const tmpDismissed = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rex-maxpeers-")), "dismissed.json");
    tmpDirs.push(path.dirname(tmpDismissed));
    const handler = createMachinesHandler({
      isEnabled: () => true,
      loadMachines: () => stored,
      saveMachines: (next) => {
        stored = next;
        return { ok: true };
      },
      settingsAuthSecret: SECRET,
      rexDeps: { runRex },
      rexHostRegistrySync: true,
      rexDismissedPath: tmpDismissed,
    });
    return { handler, getStored: () => stored };
  }

  it("resolves case-insensitive alias or label matches from maxPeersByAlias", () => {
    const parsed = normalizeRexImportMaxPeersOptions({
      maxPeers: 5,
      maxPeersByAlias: { MediaServer: 8, "GPU Box": 3 },
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(
      resolveRexImportMaxPeers({ alias: "mediaserver", label: "MediaServer" }, parsed.value),
      { maxPeers: 8, explicit: true },
    );
    assert.deepEqual(
      resolveRexImportMaxPeers({ alias: "gpu-box", label: "GPU Box" }, parsed.value),
      { maxPeers: 3, explicit: true },
    );
  });

  it("falls back to scalar maxPeers when a host is absent from maxPeersByAlias", () => {
    const parsed = normalizeRexImportMaxPeersOptions({
      maxPeers: 5,
      maxPeersByAlias: { MediaServer: 8 },
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(
      resolveRexImportMaxPeers({ alias: "other", label: "Other" }, parsed.value),
      { maxPeers: 5, explicit: true },
    );
  });

  it("falls back to DEFAULT_REX_IMPORT_MAX_PEERS with explicit=false when omitted", () => {
    const defaultsOnly = normalizeRexImportMaxPeersOptions({});
    assert.equal(defaultsOnly.ok, true);
    if (!defaultsOnly.ok) return;
    assert.deepEqual(
      resolveRexImportMaxPeers({ alias: "other", label: "Other" }, defaultsOnly.value),
      { maxPeers: DEFAULT_REX_IMPORT_MAX_PEERS, explicit: false },
    );
  });

  it("rejects out-of-range or non-integer scalar maxPeers", () => {
    for (const bad of [0, -1, MAX_REMOTE_MAX_PEERS + 1, 2.5, "4", null]) {
      const res = normalizeRexImportMaxPeersOptions({ maxPeers: bad });
      assert.equal(res.ok, false, `expected invalid scalar maxPeers ${String(bad)} to fail`);
    }
  });

  it("rejects malformed, out-of-range, or conflicting maxPeersByAlias maps", () => {
    for (const badMap of [
      null,
      [],
      "studio:4",
      { "": 4 },
      { studio: 0 },
      { studio: MAX_REMOTE_MAX_PEERS + 1 },
      { studio: 1.5 },
      { Studio: 4, studio: 6 },
    ]) {
      const res = normalizeRexImportMaxPeersOptions({ maxPeersByAlias: badMap });
      assert.equal(res.ok, false, `expected invalid maxPeersByAlias ${JSON.stringify(badMap)} to fail`);
    }
  });

  it("preserves Rex identity metadata when mergeRemoteMachineUpdate edits a Rex-imported record", () => {
    const existing = makeConfiguredMachine({
      alias: "mediaserver",
      maxPeers: 2,
      enabled: false,
      rexId: "host:media-1",
      rexHostId: "hid-media",
      rexLabel: "MediaServer",
      rexImported: true,
    });
    const updated = mergeRemoteMachineUpdate(existing, { maxPeers: 8, enabled: true });
    assert.equal(updated.ok, true);
    if (!updated.ok) return;
    assert.equal(updated.value.maxPeers, 8);
    assert.equal(updated.value.enabled, true);
    assert.equal(updated.value.rexId, "host:media-1");
    assert.equal(updated.value.rexHostId, "hid-media");
    assert.equal(updated.value.rexLabel, "MediaServer");
    assert.equal(updated.value.rexImported, true);
    assert.equal(updated.value.maxPeersConfirmed, true);
  });

  it("applies per-host maxPeersByAlias overrides in machines.import_rex", async () => {
    const { handler } = makeRexImportHandler([
      {
        id: "host:media-1",
        label: "MediaServer",
        endpoints: ["ssh://alice@192.168.10.44:22"],
        host_id: "hid-media",
        from: "home",
      },
      {
        id: "host:gpu-2",
        label: "GPU Node",
        endpoints: ["ssh://bob@192.168.10.45:2222"],
        host_id: "hid-gpu",
        from: "home",
      },
      {
        id: "host:dev-3",
        label: "DevBox",
        endpoints: ["ssh://carol@192.168.10.46:22"],
        host_id: "hid-dev",
        from: "home",
      },
    ]);

    const { ctx } = makeRpcCtx();
    const impRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "2027-1",
      domain: "machines",
      method: "machines.import_rex",
      params: {
        maxPeers: 4,
        maxPeersByAlias: {
          MEDIASERVER: 10,
          "gpu node": 6,
        },
        _settingsAuth: makeTuiAuth("machines.import_rex"),
      },
    })) as any;

    assert.equal(impRes.ok, true);
    assert.equal(impRes.imported.length, 3);
    const byAlias = new Map<string, any>(impRes.imported.map((m: any) => [m.alias, m]));
    assert.equal(byAlias.get("mediaserver")?.maxPeers, 10);
    assert.equal(byAlias.get("mediaserver")?.maxPeersConfirmed, true);
    assert.equal(byAlias.get("gpu-node")?.maxPeers, 6);
    assert.equal(byAlias.get("gpu-node")?.maxPeersConfirmed, true);
    assert.equal(byAlias.get("devbox")?.maxPeers, 4);
    assert.equal(byAlias.get("devbox")?.maxPeersConfirmed, true);
  });

  it("rejects out-of-range maxPeersByAlias values in machines.import_rex", async () => {
    const { handler } = makeRexImportHandler([
      {
        id: "host:media-1",
        label: "MediaServer",
        endpoints: ["ssh://alice@192.168.10.44:22"],
        host_id: "hid-media",
        from: "home",
      },
    ]);
    const { ctx } = makeRpcCtx();
    await assert.rejects(
      async () => {
        await handler.onRpc!(ctx, {
          type: "rpc.request",
          msgId: "2027-2",
          domain: "machines",
          method: "machines.import_rex",
          params: {
            maxPeersByAlias: { mediaserver: 0 },
            _settingsAuth: makeTuiAuth("machines.import_rex"),
          },
        });
      },
      /maxPeersByAlias\["mediaserver"\] must be an integer between 1 and 128/,
    );
  });

  it("leaves maxPeersConfirmed unset on auto:true machines.import_rex", async () => {
    const { handler } = makeRexImportHandler([
      {
        id: "host:auto-1",
        label: "AutoBox",
        endpoints: ["ssh://alice@10.0.0.50:22"],
        host_id: "hid-auto",
        from: "home",
      },
    ]);
    const { ctx } = makeRpcCtx();
    const autoRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "auto-1",
      domain: "machines",
      method: "machines.import_rex",
      params: { auto: true, _settingsAuth: makeTuiAuth("machines.import_rex") },
    })) as any;
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.imported[0]?.maxPeers, DEFAULT_REX_IMPORT_MAX_PEERS);
    assert.equal(autoRes.imported[0]?.maxPeersConfirmed, undefined);
  });

  it("sets maxPeersConfirmed on machines.update for a rexImported machine", async () => {
    const { handler, getStored } = makeRexImportHandler([
      {
        id: "host:auto-1",
        label: "AutoBox",
        endpoints: ["ssh://alice@10.0.0.50:22"],
        host_id: "hid-auto",
        from: "home",
      },
    ]);
    const { ctx } = makeRpcCtx();
    await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "auto-seed",
      domain: "machines",
      method: "machines.import_rex",
      params: { auto: true, _settingsAuth: makeTuiAuth("machines.import_rex") },
    });

    const updRes = (await handler.onRpc!(ctx, {
      type: "rpc.request",
      msgId: "upd-1",
      domain: "machines",
      method: "machines.update",
      params: {
        alias: "autobox",
        maxPeers: 8,
        enabled: true,
        _settingsAuth: makeTuiAuth("machines.update"),
      },
    })) as any;
    assert.equal(updRes.ok, true);
    assert.equal(updRes.machine.maxPeers, 8);
    assert.equal(updRes.machine.enabled, true);
    assert.equal(updRes.machine.maxPeersConfirmed, true);
    assert.equal(getStored()[0]?.maxPeersConfirmed, true);
    assert.equal(getStored()[0]?.rexId, "host:auto-1");
    assert.equal(getStored()[0]?.rexImported, true);
  });

  it("TUI /coms-machines manual R forwards per-host maxPeersByAlias from in-overlay form", async () => {
    const importCalls: any[] = [];
    let formText = "";

    const deps = makeStubOverlayDeps({
      discoverRexHosts: async () => ({
        ok: true,
        importableCount: 2,
        hosts: [
          {
            label: "Studio",
            alias: "studio",
            host: "10.0.0.5",
            port: 22,
            user: "alice",
            importable: true,
            alreadyConfigured: false,
            matchedAlias: null,
            reason: null,
          },
          {
            label: "GPU Node",
            alias: "gpu-node",
            host: "10.0.0.6",
            port: 2222,
            user: "bob",
            importable: true,
            alreadyConfigured: false,
            matchedAlias: null,
            reason: null,
          },
          {
            label: "Existing",
            alias: "existing",
            host: "10.0.0.10",
            port: 22,
            user: "alice",
            importable: false,
            alreadyConfigured: true,
            matchedAlias: "existing",
            reason: "already_configured",
          },
        ],
      }),
      importFromRex: async (opts) => {
        importCalls.push(opts);
        if (opts?.auto) return { ok: true, imported: [], skipped: [] };
        return {
          ok: true,
          imported: [
            {
              alias: "studio",
              host: "10.0.0.5",
              port: 22,
              user: "alice",
              backend: "podman",
              maxPeers: 2,
              enabled: false,
              hasToken: true,
              createdAt: "2026-12-22T00:00:00.000Z",
              rexImported: true,
              maxPeersConfirmed: true,
            },
            {
              alias: "gpu-node",
              host: "10.0.0.6",
              port: 2222,
              user: "bob",
              backend: "podman",
              maxPeers: 6,
              enabled: false,
              hasToken: true,
              createdAt: "2026-12-22T00:00:00.000Z",
              rexImported: true,
              maxPeersConfirmed: true,
            },
          ],
          skipped: [],
        };
      },
    });

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(deps, async (comp, renderText) => {
      comp.handleInput?.("R");
      await flushAsync();

      formText = renderText();
      // Keep Studio at default 2, move to GPU Node, edit to 6, and Ctrl+S to import.
      comp.handleInput?.("\x1b[B");
      comp.handleInput?.("\r");
      comp.handleInput?.("\x15");
      sendKeys(comp, "6");
      comp.handleInput?.("\x13");
      await flushAsync();

      comp.handleInput?.("\x1b");
    });

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.match(formText, /Import Rex hosts/);
    assert.match(formText, /Studio/);
    assert.match(formText, /GPU Node/);
    assert.doesNotMatch(formText, /Existing/);
    assert.deepEqual(importCalls, [
      { auto: true },
      {
        auto: false,
        aliases: ["Studio", "GPU Node"],
        maxPeersByAlias: { studio: 2, "gpu-node": 6 },
      },
    ]);
  });

  it("TUI /coms-machines manual R cancels cleanly on Esc", async () => {
    const importCalls: any[] = [];
    let afterCancel = "";

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        discoverRexHosts: async () => ({
          ok: true,
          importableCount: 1,
          hosts: [
            {
              label: "Studio",
              alias: "studio",
              host: "10.0.0.5",
              port: 22,
              user: "alice",
              importable: true,
              alreadyConfigured: false,
              matchedAlias: null,
              reason: null,
            },
          ],
        }),
        importFromRex: async (opts) => {
          importCalls.push(opts);
          return { ok: true, imported: [], skipped: [] };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("R");
        await flushAsync();
        assert.match(renderText(), /Import Rex hosts/);

        comp.handleInput?.("\x1b");
        afterCancel = renderText();
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.deepEqual(importCalls, [{ auto: true }]);
    assert.match(afterCancel, /Rex import cancelled\./);
  });

  it("TUI /coms-machines manual R validates invalid maxPeers inline without discarding earlier host answers", async () => {
    const importCalls: any[] = [];
    let invalidRender = "";

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        discoverRexHosts: async () => ({
          ok: true,
          importableCount: 2,
          hosts: [
            {
              label: "Studio",
              alias: "studio",
              host: "10.0.0.5",
              port: 22,
              user: "alice",
              importable: true,
              alreadyConfigured: false,
              matchedAlias: null,
              reason: null,
            },
            {
              label: "GPU Node",
              alias: "gpu-node",
              host: "10.0.0.6",
              port: 2222,
              user: "bob",
              importable: true,
              alreadyConfigured: false,
              matchedAlias: null,
              reason: null,
            },
          ],
        }),
        importFromRex: async (opts) => {
          importCalls.push(opts);
          return { ok: true, imported: [], skipped: [] };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("R");
        await flushAsync();
        assert.match(renderText(), /Import Rex hosts/);

        // Set Studio to 5
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "5");
        comp.handleInput?.("\r");
        // Set GPU Node to invalid 999 and attempt Ctrl+S
        comp.handleInput?.("\x1b[B");
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "999");
        comp.handleInput?.("\x13");

        invalidRender = renderText();
        assert.equal(importCalls.length, 1, "manual import must not run while validation fails");

        // GPU Node remains focused as first invalid field — correct 999 -> 4 and Ctrl+S
        comp.handleInput?.("\r");
        comp.handleInput?.("\x15");
        sendKeys(comp, "4");
        comp.handleInput?.("\x13");
        await flushAsync();

        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.match(invalidRender, /Import Rex hosts/);
    assert.match(invalidRender, /⚠.*Maximum: 128/);
    assert.match(invalidRender, /Studio[\s\S]*5/);
    assert.deepEqual(importCalls, [
      { auto: true },
      {
        auto: false,
        aliases: ["Studio", "GPU Node"],
        maxPeersByAlias: { studio: 5, "gpu-node": 4 },
      },
    ]);
  });

  it("TUI /coms-machines manual R distinguishes already-configured from other skipped hosts", async () => {
    let rendered = "";

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        discoverRexHosts: async () => ({
          ok: true,
          importableCount: 0,
          hosts: [
            {
              label: "Configured",
              alias: "configured",
              host: "10.0.0.5",
              port: 22,
              user: "alice",
              importable: false,
              alreadyConfigured: true,
              matchedAlias: "configured",
              reason: "already_configured",
            },
            {
              label: "Unsupported",
              alias: "unsupported",
              host: "10.0.0.6",
              port: 22,
              user: "bob",
              importable: false,
              alreadyConfigured: false,
              matchedAlias: null,
              reason: "invalid_alias",
            },
          ],
        }),
        importFromRex: async () => ({ ok: true, imported: [], skipped: [] }),
      }),
      async (comp, renderText) => {
        comp.handleInput?.("R");
        await flushAsync();
        rendered = renderText(200);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.match(rendered, /No new remote Rex machines to import \(1 already configured, 1 skipped\)\./);
  });

  it("TUI /coms-machines cancels first enable of unconfirmed rexImported host on Esc", async () => {
    const updates: any[] = [];
    const toggles: any[] = [];
    let afterCancel = "";
    const unconfirmedMachine: any = {
      alias: "mediaserver",
      host: "192.168.10.44",
      port: 22,
      user: "alice",
      backend: "podman",
      maxPeers: 2,
      enabled: false,
      hasToken: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      rexImported: true,
      activePeers: 0,
    };

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        listMachines: () => [unconfirmedMachine],
        updateMachine: async (input) => {
          updates.push(input);
          return { ok: true, machine: { ...unconfirmedMachine, enabled: true } };
        },
        setMachineEnabled: async (alias, enabled) => {
          toggles.push({ alias, enabled });
          return { ok: true, machine: { ...unconfirmedMachine, enabled }, disconnectedPeers: 0 };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("e");
        assert.match(renderText(), /Enable "mediaserver" — max peers/);

        comp.handleInput?.("\x1b");
        afterCancel = renderText();
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.equal(updates.length, 0);
    assert.equal(toggles.length, 0);
    assert.match(afterCancel, /Enable cancelled/);
  });

  it("TUI /coms-machines shows inline validation error for out-of-range maxPeers on first enable", async () => {
    const updates: any[] = [];
    let invalidRender = "";
    const unconfirmedMachine: any = {
      alias: "mediaserver",
      host: "192.168.10.44",
      port: 22,
      user: "alice",
      backend: "podman",
      maxPeers: 2,
      enabled: false,
      hasToken: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      rexImported: true,
      activePeers: 0,
    };

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        listMachines: () => [unconfirmedMachine],
        updateMachine: async (input) => {
          updates.push(input);
          return { ok: true, machine: { ...unconfirmedMachine, enabled: true } };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("e");
        assert.match(renderText(), /Enable "mediaserver" — max peers/);

        sendKeys(comp, "999");
        comp.handleInput?.("\r");
        invalidRender = renderText();

        comp.handleInput?.("\x1b");
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.equal(updates.length, 0, "updateMachine must not be called for invalid maxPeers");
    assert.match(invalidRender, /Enable "mediaserver" — max peers/);
    assert.match(invalidRender, /⚠.*integer between 1 and 128/);
  });

  it("TUI /coms-machines enables unconfirmed rexImported host with submitted maxPeers", async () => {
    const updates: any[] = [];
    let afterEnable = "";
    let currentMachine: any = {
      alias: "mediaserver",
      host: "192.168.10.44",
      port: 22,
      user: "alice",
      backend: "podman",
      maxPeers: 2,
      enabled: false,
      hasToken: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      rexImported: true,
      activePeers: 0,
    };

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        listMachines: () => [currentMachine],
        updateMachine: async (input) => {
          updates.push(input);
          currentMachine = {
            ...currentMachine,
            maxPeers: input.maxPeers ?? currentMachine.maxPeers,
            enabled: input.enabled ?? true,
            maxPeersConfirmed: true,
          };
          return { ok: true, machine: currentMachine };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("e");
        assert.match(renderText(), /Enable "mediaserver" — max peers/);

        sendKeys(comp, "8");
        comp.handleInput?.("\r");
        await flushAsync();

        afterEnable = renderText(200);
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.deepEqual(updates, [{ alias: "mediaserver", maxPeers: 8, enabled: true }]);
    assert.match(afterEnable, /enabled \(maxPeers=8\)/);
  });

  it("TUI /coms-machines skips maxPeers prompt when enabling already-confirmed rexImported host", async () => {
    const toggles: Array<{ alias: string; enabled: boolean }> = [];
    let afterToggle = "";
    let currentMachine: any = {
      alias: "confirmed-box",
      host: "192.168.10.44",
      port: 22,
      user: "alice",
      backend: "podman",
      maxPeers: 6,
      enabled: false,
      hasToken: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      rexImported: true,
      maxPeersConfirmed: true,
      activePeers: 0,
    };

    const { customCalls, inputCalls } = await driveSingleMachinesOverlay(
      makeStubOverlayDeps({
        listMachines: () => [currentMachine],
        setMachineEnabled: async (alias, enabled) => {
          toggles.push({ alias, enabled });
          currentMachine = { ...currentMachine, alias, enabled };
          return {
            ok: true,
            machine: currentMachine,
            disconnectedPeers: 0,
          };
        },
      }),
      async (comp, renderText) => {
        comp.handleInput?.("e");
        await flushAsync();
        afterToggle = renderText();
        comp.handleInput?.("\x1b");
      },
    );

    assert.equal(customCalls, 1);
    assert.equal(inputCalls, 0);
    assert.deepEqual(toggles, [{ alias: "confirmed-box", enabled: true }]);
    assert.doesNotMatch(afterToggle, /Enable "confirmed-box" — max peers/);
    assert.match(afterToggle, /Machine "confirmed-box" enabled/);
  });
});
