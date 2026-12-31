import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as http from "node:http";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  isLocalHostClient,
  isLoopbackBindAddress,
  isValidDaemonHostHeader,
  isWildcardBindAddress,
  parseBindAddress,
  resolveLanIpv4,
  resolveReachableUrl,
} from "../../../extensions/shared/lan-host.js";
import {
  encodeQrCodewords,
  encodeQrMatrix,
  evalGfPoly,
  gfPow,
} from "../../../extensions/shared/qr-unicode.js";
import {
  clearSettingsCache,
} from "../../../extensions/orchestrator/project-settings.js";
import {
  isHeadlessChildSession,
  subscribeDaemonSettingsChanged,
} from "../../../extensions/shared/daemon-manager.js";
import {
  clearAllSlotTooltips,
} from "../../../extensions/orchestrator/status-bar.js";
import { disposeTooltips } from "../../../extensions/shared/tui-tooltip.js";
import {
  createDaemonServer,
  isAllowedBrowserOrigin,
} from "../../../scripts/daemon-shared.ts";
import { handlePidashBrowserMessage } from "../../../scripts/pidash-session-state.ts";

/** Waits until `done()` holds; after the limit the test's own assertions report what is missing. */
async function waitFor(done: () => unknown, limitMs = 5000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!done() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

describe("qr-unicode — zero-dep QR Code encoder (Versions 1–6, ECC Level L)", () => {
  const versionSamples: Array<{ version: number; size: number; payload: string }> = [
    { version: 1, size: 21, payload: "http://1.2.3.4:9" },          // 16 bytes -> V1 (max 17)
    { version: 2, size: 25, payload: "http://192.168.1.50:19190/" }, // 26 bytes -> V2 (max 32)
    { version: 3, size: 29, payload: "http://192.168.1.50:47145/?repo=pi-config" }, // 41 bytes -> V3 (max 53)
    { version: 4, size: 33, payload: "http://100.64.12.34:19190/?session=0123456789abcdef0123456789abcdef" }, // 67 bytes -> V4 (max 78)
    { version: 5, size: 37, payload: "http://example-lan.local:19190/?" + "a".repeat(60) }, // 92 bytes -> V5 (max 106)
    { version: 6, size: 41, payload: "http://example-lan.local:47145/?" + "b".repeat(100) }, // 132 bytes -> V6 (max 134, 2 blocks)
  ];

  for (const sample of versionSamples) {
    it(`encodes Version ${sample.version} (${sample.size}x${sample.size}) with valid RS GF(256) syndromes and structural patterns`, () => {
      const { spec, blocks, interleaved } = encodeQrCodewords(sample.payload);
      assert.equal(spec.version, sample.version);
      assert.equal(spec.size, sample.size);
      assert.equal(interleaved.length, spec.totalCodewords);
      assert.equal(blocks.length, sample.version === 6 ? 2 : 1);

      // Verify Reed-Solomon syndromes C(alpha^i) === 0 for every block and every EC root i = 0..ecLen-1
      for (const block of blocks) {
        const codeword = new Uint8Array(block.data.length + block.ec.length);
        codeword.set(block.data, 0);
        codeword.set(block.ec, block.data.length);
        for (let i = 0; i < block.ec.length; i++) {
          const syndrome = evalGfPoly(codeword, gfPow(i));
          assert.equal(syndrome, 0, `V${sample.version} block syndrome non-zero at alpha^${i}: ${syndrome}`);
        }
      }

      const matrix = encodeQrMatrix(sample.payload);
      assert.equal(matrix.version, sample.version);
      assert.equal(matrix.size, sample.size);
      assert.equal(matrix.modules.length, sample.size * sample.size);

      const at = (r: number, c: number) => matrix.modules[r * matrix.size + c];
      // Verify 3 finder pattern centers & corners
      for (const [top, left] of [[0, 0], [0, matrix.size - 7], [matrix.size - 7, 0]] as const) {
        assert.equal(at(top, left), 1);
        assert.equal(at(top + 3, left + 3), 1);
        assert.equal(at(top + 1, left + 1), 0);
      }
      // Verify always-dark module at (4*version + 9, 8)
      assert.equal(at(4 * sample.version + 9, 8), 1);
      // Verify timing pattern alternation on row 6 / col 6
      assert.equal(at(6, 8), 1);
      assert.equal(at(6, 9), 0);
      assert.equal(at(8, 6), 1);
      assert.equal(at(9, 6), 0);
    });
  }
});

describe("lan-host — bind address validation & reachable URL resolution", () => {
  it("validates IPv4, IPv6, bracketed IPv6, and wildcard binds while rejecting invalid input", () => {
    assert.equal(parseBindAddress("127.0.0.1"), "127.0.0.1");
    assert.equal(parseBindAddress(" 0.0.0.0 "), "0.0.0.0");
    assert.equal(parseBindAddress("::1"), "::1");
    assert.equal(parseBindAddress("[::1]"), "::1");
    assert.equal(parseBindAddress("::"), "::");
    assert.equal(parseBindAddress("[::]"), "::");
    assert.equal(parseBindAddress("100.64.12.34"), "100.64.12.34");
    assert.equal(parseBindAddress("fd00::42"), "fd00::42");

    assert.equal(parseBindAddress(""), null);
    assert.equal(parseBindAddress("   "), null);
    assert.equal(parseBindAddress("127.0.0.1\n0.0.0.0"), null);
    assert.equal(parseBindAddress("127.0.0.1 --evil"), null);
    assert.equal(parseBindAddress("not-an-ip"), null);
    assert.equal(parseBindAddress("[127.0.0.1]"), null);
    assert.equal(parseBindAddress("[::1"), null);
    assert.equal(parseBindAddress("fe80::1%eth0"), null);
  });

  it("resolves reachable URLs for wildcard, concrete non-loopback, and loopback binds", () => {
    const fakeIfaces = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
      eth0: [{ address: "100.64.55.7", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "100.64.55.7/24" }],
    };

    assert.equal(resolveLanIpv4(fakeIfaces), "100.64.55.7");
    assert.equal(isLoopbackBindAddress("127.0.0.1"), true);
    assert.equal(isLoopbackBindAddress("::1"), true);
    assert.equal(isWildcardBindAddress("0.0.0.0"), true);
    assert.equal(isWildcardBindAddress("::"), true);

    const wildcardRes = resolveReachableUrl({ bind: "0.0.0.0", port: 19190, interfaces: fakeIfaces });
    assert.equal(wildcardRes.url, "http://100.64.55.7:19190");
    assert.equal(wildcardRes.isLoopback, false);

    const concreteRes = resolveReachableUrl({ bind: "203.0.113.9", port: 19290, path: "/?branch=main", interfaces: fakeIfaces });
    assert.equal(concreteRes.url, "http://203.0.113.9:19290/?branch=main");
    assert.equal(concreteRes.isLoopback, false);

    const ipv6Res = resolveReachableUrl({ bind: "fd00::9", port: 47145, path: "/?repo=pi-config", interfaces: fakeIfaces });
    assert.equal(ipv6Res.url, "http://[fd00::9]:47145/?repo=pi-config");
    assert.equal(ipv6Res.isLoopback, false);

    const loopbackRes = resolveReachableUrl({ bind: "127.0.0.1", port: 19190, interfaces: fakeIfaces });
    assert.equal(loopbackRes.url, "http://127.0.0.1:19190");
    assert.equal(loopbackRes.isLoopback, true);

    const loopbackV6Res = resolveReachableUrl({ bind: "::1", port: 47145, interfaces: fakeIfaces });
    assert.equal(loopbackV6Res.url, "http://127.0.0.1:47145");
    assert.equal(loopbackV6Res.isLoopback, true);
  });
});

describe("the address setting, PiDash API, and daemon origin/loopback guards", () => {
  it("rejects DNS-rebinding domain Host/Origin headers while allowing IP literals on non-loopback binds", () => {
    assert.equal(isValidDaemonHostHeader("127.0.0.1:19190", "127.0.0.1"), true);
    assert.equal(isValidDaemonHostHeader("rebind.evil.com:19190", "127.0.0.1"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.1:19190", "127.0.0.1:19190", "127.0.0.1"), true);
    assert.equal(isAllowedBrowserOrigin("http://100.64.1.2:19190", "100.64.1.2:19190", "127.0.0.1"), false);

    assert.equal(isValidDaemonHostHeader("100.64.1.2:19190", "0.0.0.0"), true);
    assert.equal(isValidDaemonHostHeader("203.0.113.5:19290", "0.0.0.0"), true);
    assert.equal(isValidDaemonHostHeader("[fd00::1]:19190", "::"), true);
    assert.equal(isAllowedBrowserOrigin("http://100.64.1.2:19190", "100.64.1.2:19190", "0.0.0.0"), true);
    assert.equal(isAllowedBrowserOrigin("http://203.0.113.5:19290", "203.0.113.5:19290", "0.0.0.0"), true);
    assert.equal(isAllowedBrowserOrigin("http://[fd00::1]:19190", "[fd00::1]:19190", "::"), true);

    assert.equal(isValidDaemonHostHeader("rebind.evil.com:19190", "0.0.0.0"), false);
    assert.equal(isAllowedBrowserOrigin("http://rebind.evil.com:19190", "rebind.evil.com:19190", "0.0.0.0"), false);
    assert.equal(isAllowedBrowserOrigin("https://evil.example", "100.64.1.2:19190", "0.0.0.0"), false);
    assert.equal(isAllowedBrowserOrigin("http://localhost:3000", "10.20.30.198:19190", "0.0.0.0"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.1:8080", "10.20.30.198:19190", "0.0.0.0"), false);
  });

  it("allows 127.0.0.0/8 loopback browser origins when bound to alternate loopback addresses like 127.0.0.2 while rejecting non-loopback/malformed origins", () => {
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.2:19190", "127.0.0.2:19190", "127.0.0.2"), true);
    assert.equal(isAllowedBrowserOrigin("https://127.0.0.2:19190", "127.0.0.2:19190", "127.0.0.2"), true);
    assert.equal(isAllowedBrowserOrigin("http://127.255.255.254:19190", "127.255.255.254:19190", "127.255.255.254"), true);
    assert.equal(isAllowedBrowserOrigin("http://localhost:19190", "127.0.0.2:19190", "127.0.0.2"), true);
    assert.equal(isAllowedBrowserOrigin("http://[::1]:19190", "[::1]:19190", "::1"), true);

    assert.equal(isAllowedBrowserOrigin("http://evil.example:19190", "127.0.0.2:19190", "127.0.0.2"), false);
    assert.equal(isAllowedBrowserOrigin("http://192.168.1.5:19190", "127.0.0.2:19190", "127.0.0.2"), false);
    assert.equal(isAllowedBrowserOrigin("ws://127.0.0.2:19190", "127.0.0.2:19190", "127.0.0.2"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.2:19190/path", "127.0.0.2:19190", "127.0.0.2"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.1:19190", "127.0.0.2:19190", "127.0.0.2"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.2:99999", "127.0.0.2:19190", "127.0.0.2"), false);
  });

  it("permits local self-connects on concrete non-wildcard interface binds while blocking remote peers", () => {
    assert.equal(isLocalHostClient("127.0.0.1", "0.0.0.0"), true);
    assert.equal(isLocalHostClient("192.168.1.50", "192.168.1.50", "192.168.1.50"), true);
    assert.equal(isLocalHostClient("192.168.1.99", "192.168.1.50", "192.168.1.50"), false);
    assert.equal(isLocalHostClient("192.168.1.50", "0.0.0.0", "192.168.1.50"), false);
  });

  it("rejects settings-set browser mutations from non-loopback remote addresses", () => {
    const sent: string[] = [];
    const fakeWs = { send: (msg: string) => sent.push(msg) };
    const piSent: string[] = [];
    const piClients = new Map<string, any>([
      [
        "s1",
        {
          ws: { readyState: 1, send: (m: string) => piSent.push(m) },
          session: { sessionId: "s1", active: true, cwd: "/repo" },
        },
      ],
    ]);

    const okRemote = handlePidashBrowserMessage({
      ws: fakeWs,
      parsed: { type: "pidash-command", sessionId: "s1", command: "settings-set", scope: "global", key: "dco", value: true },
      piClients,
      watchedSessionId: "s1",
      remoteAddress: "100.64.1.9",
      onLog: () => {},
    });
    assert.equal(okRemote, false);
    assert.equal(piSent.length, 0);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes("restricted to localhost"));
  });

  it("permits Podman host.containers.internal /api/health probes when loopbackOnlyPiWs is false and rejects attacker domains", async () => {
    const tmpUi = fs.mkdtempSync(path.join(os.tmpdir(), "pi-daemon-podman-health-"));
    try {
      const daemon = createDaemonServer({
        port: 0,
        uiDir: tmpUi,
        uiName: "test-ui",
        log: () => {},
        listenAddress: "127.0.0.1",
        loopbackOnlyPiWs: false,
        onPiMessage: () => {},
        onPiClose: () => {},
      });
      await new Promise<void>((resolve) => {
        daemon.server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = daemon.server.address() as { port: number };
      const reqWithHost = (hostHeader: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            { hostname: "127.0.0.1", port: addr.port, path: "/api/health", headers: { Host: hostHeader } },
            (res) => {
              let data = "";
              res.on("data", (c) => { data += c; });
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
            },
          );
          req.on("error", reject);
          req.end();
        });

      const podmanRes = await reqWithHost(`host.containers.internal:${addr.port}`);
      assert.equal(podmanRes.status, 200);
      assert.equal(JSON.parse(podmanRes.body).status, "ok");

      const evilRes = await reqWithHost(`rebind.evil.com:${addr.port}`);
      assert.equal(evilRes.status, 403);

      await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
    } finally {
      fs.rmSync(tmpUi, { recursive: true, force: true });
    }
  });
});

describe("live auto-apply on settings-changed across pidash and statuspage", () => {
  const savedEnv = {
    PI_WS_BIND: process.env.PI_WS_BIND,
    PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
    PI_STATUSPAGE_PORT: process.env.PI_STATUSPAGE_PORT,
    PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
  };

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearSettingsCache();
    clearAllSlotTooltips();
    disposeTooltips();
  });

  function makeEventPi() {
    const handlers = new Map<string, Array<(data: unknown) => void>>();
    const lifecycle = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(name: string, fn: (...args: any[]) => any) {
        const list = lifecycle.get(name) ?? [];
        list.push(fn);
        lifecycle.set(name, list);
      },
      registerCommand() {},
      registerTool() {},
      events: {
        on(channel: string, fn: (data: unknown) => void) {
          const list = handlers.get(channel) ?? [];
          list.push(fn);
          handlers.set(channel, list);
          return () => {
            const arr = handlers.get(channel);
            if (!arr) return;
            const idx = arr.indexOf(fn);
            if (idx >= 0) arr.splice(idx, 1);
          };
        },
        emit(channel: string, data: unknown) {
          for (const fn of [...(handlers.get(channel) ?? [])]) {
            fn(data);
          }
        },
      },
    };
    const emitLifecycle = async (name: string, ...args: any[]) => {
      for (const fn of lifecycle.get(name) ?? []) {
        await fn(...args);
      }
    };
    return { pi: pi as any, emitLifecycle };
  }

  it("skips live daemon restarts inside headless/supervised/subagent child sessions", async () => {
    const { pi } = makeEventPi();
    let applied = 0;

    assert.equal(isHeadlessChildSession({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isHeadlessChildSession({ PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(isHeadlessChildSession({}), false);

    const unsubEnv = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pidash_port"]),
      () => { applied++; },
      {
        debounceMs: 0,
        getCtx: () => ({ hasUI: true, mode: "rpc" }),
        env: { PI_COMS_SUPERVISED_PEER: "1" },
      },
    );
    const unsubRpcCtx = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pidash_port"]),
      () => { applied++; },
      {
        debounceMs: 0,
        getCtx: () => ({ hasUI: false, mode: "rpc" }),
        env: {},
      },
    );

    pi.events.emit("pi-config:settings-changed", { key: "pidash_port", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pidash_port", cwd: "/tmp" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(applied, 0);
    unsubEnv();
    unsubRpcCtx();
  });

  it("coalesces rapid multi-key settings edits into one batch so no change is never dropped", async () => {
    const { pi } = makeEventPi();
    const batches: Array<string[]> = [];
    const unsub = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pi_ws_bind", "pi_ws_port", "pidash_port"]),
      ({ keys }) => {
        batches.push([...keys].sort());
      },
      {
        debounceMs: 15,
        getCtx: () => ({ hasUI: true, mode: "tui", ui: { custom: async () => undefined } }),
        env: {},
      },
    );

    pi.events.emit("orchestrator:settings-changed", { key: "pi_ws_bind", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pidash_port", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pi_ws_port", cwd: "/tmp" });
    await waitFor(() => batches.length > 0);

    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], ["pi_ws_bind", "pi_ws_port", "pidash_port"]);
    unsub();
  });
});
