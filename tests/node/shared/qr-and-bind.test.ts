import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as http from "node:http";
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";
import {
  getCapabilities,
  getPngDimensions,
  setCapabilities,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  DEFAULT_BIND_ADDRESS,
  isLocalHostClient,
  isLoopbackBindAddress,
  isValidDaemonHostHeader,
  isWildcardBindAddress,
  parseBindAddress,
  resolveLanIpv4,
  resolveLocalProbeHost,
  resolveReachableUrl,
} from "../../../extensions/shared/lan-host.js";
import {
  computeFormatBitsLevelL,
  encodeQrCodewords,
  encodeQrMatrix,
  evalGfPoly,
  gfPow,
  QR_MAX_UTF8_BYTES,
  renderQrPng,
  renderQrUnicodeLines,
} from "../../../extensions/shared/qr-unicode.js";
import {
  clearSettingsCache,
  parseSettingInput,
  SETTINGS_KEYS,
  validateSetting,
} from "../../../extensions/orchestrator/project-settings.js";
import { registerPidash } from "../../../extensions/pidash/pidash.js";
import { resolveDiscordDiffUrl } from "../../../extensions/pidash/discord-bot.js";
import { registerPidiff } from "../../../extensions/pidiff/pidiff.js";
import { buildStatuspageRepoUrl, registerStatuspage } from "../../../extensions/statuspage/statuspage.js";
import {
  isHeadlessChildSession,
  subscribeDaemonSettingsChanged,
} from "../../../extensions/shared/daemon-manager.js";
import {
  buildDaemonQrTooltip,
  clearAllSlotTooltips,
  createTwoLineFooterFactory,
  formatExtensionStatusLinesWithSpans,
  setSlotTooltip,
  SLOTS,
} from "../../../extensions/orchestrator/status-bar.js";
import { disposeTooltips, renderTooltipBox } from "../../../extensions/shared/tui-tooltip.js";
import {
  createDaemonServer,
  isAllowedBrowserOrigin,
  parseBindArgFromArgv,
} from "../../../scripts/daemon-shared.ts";
import { collectDaemons, collectSettings } from "../../../scripts/pidash-api.ts";
import { handlePidashBrowserMessage } from "../../../scripts/pidash-session-state.ts";
import type { Component, OverlayHandle, OverlayOptions, TUI, TuiInputListener, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const mockTheme = {
  fg: (_c: string, text: string) => text,
  bg: (_c: string, text: string) => text,
  bold: (text: string) => text,
  italic: (text: string) => text,
  underline: (text: string) => text,
  strikethrough: (text: string) => text,
} as unknown as Theme;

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

  it("produces exact ISO/IEC 18004 BCH(15,5) format bits for ECC Level L masks 0..7", () => {
    // Known ISO/IEC 18004 Annex C format info table for Level L (01):
    const expected = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976];
    for (let mask = 0; mask < 8; mask++) {
      assert.equal(computeFormatBitsLevelL(mask), expected[mask], `mask ${mask} format mismatch`);
    }
  });

  it("renders half-block Unicode ANSI lines with ISO 4-module quiet zone by default", () => {
    const lines = renderQrUnicodeLines("http://192.168.1.50:19190");
    assert.ok(lines && lines.length > 0);
    // Version 2 (25x25) + 4-module quiet zone on each side = 33x33 -> 17 half-block lines
    assert.equal(lines.length, 17);
    for (const line of lines) {
      assert.ok(line.startsWith("\x1b[30;47m"));
      assert.ok(line.endsWith("\x1b[0m"));
      const inner = line.slice("\x1b[30;47m".length, -"\x1b[0m".length);
      assert.match(inner, /^[▀▄█ ]+$/);
      assert.equal(inner.length, 33);
    }
  });

  it("rejects payloads exceeding Version 6 134-byte capacity", () => {
    const tooLong = "x".repeat(QR_MAX_UTF8_BYTES + 1);
    assert.equal(renderQrUnicodeLines(tooLong), null);
    assert.equal(renderQrPng(tooLong), null);
    assert.equal(renderQrPng(""), null);
    assert.throws(() => encodeQrMatrix(tooLong), RangeError);
  });

  it("renders a valid 8-bit grayscale PNG with exact IHDR dimensions and inflatable IDAT", () => {
    const url = "http://192.168.1.50:19190";
    const matrix = encodeQrMatrix(url);
    const png = renderQrPng(url, { quietZone: 2, moduleSize: 6 });
    assert.ok(png);

    const expectedPx = (matrix.size + 2 * 2) * 6;
    assert.equal(png.widthPx, expectedPx);
    assert.equal(png.heightPx, expectedPx);

    const buf = Buffer.from(png.base64, "base64");
    assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR");
    assert.equal(buf.readUInt32BE(16), expectedPx);
    assert.equal(buf.readUInt32BE(20), expectedPx);
    assert.deepEqual(getPngDimensions(png.base64), { widthPx: expectedPx, heightPx: expectedPx });

    // Locate IDAT chunk after signature (8) + IHDR chunk (4 len + 4 type + 13 data + 4 crc = 25)
    const idatOffset = 8 + 25;
    const idatLen = buf.readUInt32BE(idatOffset);
    assert.equal(buf.subarray(idatOffset + 4, idatOffset + 8).toString("ascii"), "IDAT");
    assert.ok(idatLen > 0);
    const inflated = inflateSync(buf.subarray(idatOffset + 8, idatOffset + 8 + idatLen));
    assert.equal(inflated.length, expectedPx * (1 + expectedPx));
    // First scanline is quiet zone -> filter byte 0 followed by white (0xff) pixels
    assert.equal(inflated[0], 0x00);
    assert.equal(inflated[1], 0xff);
  });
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

  it("falls back to 127.0.0.1 when wildcard bind has no non-loopback LAN interface", () => {
    const loopbackOnly = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    };
    const res = resolveReachableUrl({ bind: "0.0.0.0", port: 19190, interfaces: loopbackOnly });
    assert.equal(res.url, "http://127.0.0.1:19190");
    assert.equal(res.isLoopback, true);
  });

  it("preserves alternate IPv4 loopback bind such as 127.0.0.2 in resolveReachableUrl", () => {
    const res = resolveReachableUrl({ bind: "127.0.0.2", port: 47299, path: "/?repo=acme-app" });
    assert.equal(res.url, "http://127.0.0.2:47299/?repo=acme-app");
    assert.equal(res.host, "127.0.0.2");
    assert.equal(res.isLoopback, true);
  });

  it("buildStatuspageRepoUrl resolves wildcard bind to LAN IP matching resolveReachableUrl", () => {
    const fakeIfaces = {
      eth0: [{ address: "192.168.77.12", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.77.12/24" }],
    };
    assert.equal(
      buildStatuspageRepoUrl(47145, "pi-config", "0.0.0.0", fakeIfaces),
      "http://192.168.77.12:47145/?repo=pi-config",
    );
  });

  it("buildStatuspageRepoUrl preserves concrete IP bind verbatim", () => {
    assert.equal(
      buildStatuspageRepoUrl(47145, "pi-config", "192.168.88.9"),
      "http://192.168.88.9:47145/?repo=pi-config",
    );
  });

  it("buildStatuspageRepoUrl falls back to 127.0.0.1 when wildcard has no LAN interface", () => {
    const loopbackOnly = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    };
    assert.equal(
      buildStatuspageRepoUrl(47145, "pi-config", "0.0.0.0", loopbackOnly),
      "http://127.0.0.1:47145/?repo=pi-config",
    );
  });

  it("resolveDiscordDiffUrl returns LAN IP URL when pidiff_bind is 0.0.0.0", () => {
    const fakeIfaces = {
      eth0: [{ address: "192.168.50.8", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.50.8/24" }],
    };
    const res = resolveDiscordDiffUrl(19290, { bind: "0.0.0.0", interfaces: fakeIfaces });
    assert.equal(res?.url, "http://192.168.50.8:19290");
    assert.equal(res?.isLoopback, false);
  });

  it("resolveDiscordDiffUrl returns concrete IP URL when pidiff_bind is a concrete IP", () => {
    const res = resolveDiscordDiffUrl(19290, { bind: "192.168.99.4" });
    assert.equal(res?.url, "http://192.168.99.4:19290");
    assert.equal(res?.isLoopback, false);
  });

  it("resolveDiscordDiffUrl marks loopback bind as loopback", () => {
    const res = resolveDiscordDiffUrl(19290, { bind: "127.0.0.1" });
    assert.equal(res?.url, "http://127.0.0.1:19290");
    assert.equal(res?.isLoopback, true);
  });

  it("resolveDiscordDiffUrl falls back to 127.0.0.1 when wildcard has no LAN interface", () => {
    const loopbackOnly = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    };
    const res = resolveDiscordDiffUrl(19290, { bind: "0.0.0.0", interfaces: loopbackOnly });
    assert.equal(res?.url, "http://127.0.0.1:19290");
    assert.equal(res?.isLoopback, true);
  });

  it("resolveDiscordDiffUrl honors PI_PIDIFF_HOST over loopback pidiff_bind", () => {
    const res = resolveDiscordDiffUrl(19290, {
      bind: "127.0.0.1",
      env: { PI_PIDIFF_HOST: "192.168.50.9" },
    });
    assert.equal(res?.url, "http://192.168.50.9:19290");
    assert.equal(res?.isLoopback, false);
  });

  it("resolveDiscordDiffUrl honors non-IP PI_PIDIFF_HOST hostname", () => {
    const res = resolveDiscordDiffUrl(19290, {
      bind: "127.0.0.1",
      env: { PI_PIDIFF_HOST: "workstation.local" },
    });
    assert.equal(res?.url, "http://workstation.local:19290");
    assert.equal(res?.isLoopback, false);
  });
});

describe("per-service *_bind settings, PiDash API, and daemon origin/loopback guards", () => {
  it("declares pidash_bind, pidiff_bind, and statuspage_bind as global_only with default 127.0.0.1", () => {
    for (const [key, env, group] of [
      ["pidash_bind", "PI_PIDASH_BIND", "Dashboard"],
      ["pidiff_bind", "PI_PIDIFF_BIND", "Pidiff"],
      ["statuspage_bind", "PI_STATUSPAGE_BIND", "Dashboard"],
    ] as const) {
      const def = SETTINGS_KEYS[key];
      assert.ok(def, `missing ${key} in settings-keys.json`);
      assert.equal(def.default, DEFAULT_BIND_ADDRESS);
      assert.equal(def.env, env);
      assert.equal(def.global_only, true);
      assert.equal(def.group, group);

      assert.deepEqual(validateSetting(key, "0.0.0.0"), { ok: true, value: "0.0.0.0" });
      assert.deepEqual(parseSettingInput(key, " [::1] "), { ok: true, value: "::1" });
      assert.equal(validateSetting(key, "bad host").ok, false);
      assert.equal(validateSetting(key, "").ok, false);
    }
  });

  it("exposes bind on /api/daemons and *_bind keys on /api/settings", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bind-api-"));
    try {
      const settings = collectSettings(tmp, null, null);
      const keys = new Set(settings.settings.map((s) => s.key));
      assert.ok(keys.has("pidash_bind"));
      assert.ok(keys.has("pidiff_bind"));
      assert.ok(keys.has("statuspage_bind"));

      const daemons = await collectDaemons(
        {
          getPort: () => 19190,
          getBind: () => "0.0.0.0",
          getPiClients: () => new Map(),
          getBrowserCount: () => 0,
          getAsyncAgents: () => [],
          probeLocalHttp: async () => null,
          homeDir: tmp,
        },
        tmp,
      );
      assert.equal(daemons.pidash.bind, "0.0.0.0");
      assert.equal(daemons.pidiff.bind, "127.0.0.1");
      assert.equal(daemons.statuspage.bind, "127.0.0.1");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves LAN daemon URLs on /api/daemons when daemons are bound to 0.0.0.0", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bind-api-lan-"));
    const fakeIfaces = {
      eth0: [{ address: "192.168.44.5", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.44.5/24" }],
    };
    try {
      fs.mkdirSync(path.join(tmp, ".pi", "run"), { recursive: true });
      fs.writeFileSync(path.join(tmp, ".pi", "run", "pidiff.port"), "19290", "utf8");
      fs.writeFileSync(path.join(tmp, ".pi", "run", "pidiff.pid"), "2222", "utf8");
      fs.writeFileSync(
        path.join(tmp, ".pi", "statuspage-server.lock"),
        JSON.stringify({ pid: 3333, port: 47145, bind: "0.0.0.0", hub: true }),
        "utf8",
      );
      const daemons = await collectDaemons(
        {
          getPort: () => 19190,
          getBind: () => "0.0.0.0",
          getPiClients: () => new Map(),
          getBrowserCount: () => 0,
          getAsyncAgents: () => [],
          interfaces: fakeIfaces,
          probeLocalHttp: async (port, urlPath) => {
            if (port === 19290 && urlPath === "/api/health") {
              return { ok: true, status: 200, body: { status: "ok", bind: "0.0.0.0" } };
            }
            if (port === 47145 && urlPath === "/api/health") {
              return { ok: true, status: 200, body: { status: "ok", service: "statuspage", port: 47145, bind: "0.0.0.0", pid: 3333, hub: true, repos: 1 } };
            }
            return null;
          },
          homeDir: tmp,
        },
        tmp,
      );
      assert.equal(daemons.lanHost, "192.168.44.5");
      assert.equal(daemons.pidash.url, "http://192.168.44.5:19190");
      assert.equal(daemons.pidiff.url, "http://192.168.44.5:19290");
      assert.equal(daemons.statuspage.url, "http://192.168.44.5:47145");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back to 127.0.0.1 URLs on /api/daemons when 0.0.0.0 has no LAN interface", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bind-api-nolan-"));
    const loopbackOnly = {
      lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    };
    try {
      const daemons = await collectDaemons(
        {
          getPort: () => 19190,
          getBind: () => "0.0.0.0",
          getPiClients: () => new Map(),
          getBrowserCount: () => 0,
          getAsyncAgents: () => [],
          interfaces: loopbackOnly,
          probeLocalHttp: async () => null,
          homeDir: tmp,
        },
        tmp,
      );
      assert.equal(daemons.lanHost, null);
      assert.equal(daemons.pidash.url, "http://127.0.0.1:19190");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses --bind CLI flags and env fallback with default 127.0.0.1", () => {
    assert.equal(parseBindArgFromArgv(["node", "srv.ts"], undefined), "127.0.0.1");
    assert.equal(parseBindArgFromArgv(["node", "srv.ts"], "0.0.0.0"), "0.0.0.0");
    assert.equal(parseBindArgFromArgv(["node", "srv.ts", "--bind", "::"], "0.0.0.0"), "::");
    assert.equal(parseBindArgFromArgv(["node", "srv.ts", "--bind=100.64.1.2"], undefined), "100.64.1.2");
  });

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
    assert.equal(isAllowedBrowserOrigin("http://localhost:3000", "192.168.10.198:19190", "0.0.0.0"), false);
    assert.equal(isAllowedBrowserOrigin("http://127.0.0.1:8080", "192.168.10.198:19190", "0.0.0.0"), false);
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

  it("resolves expanded IPv6 wildcard/loopback, alternate IPv4 loopback, and concrete network binds via resolveLocalProbeHost", () => {
    assert.equal(resolveLocalProbeHost("0.0.0.0"), "127.0.0.1");
    assert.equal(resolveLocalProbeHost("127.0.0.1"), "127.0.0.1");
    assert.equal(resolveLocalProbeHost("127.0.0.2"), "127.0.0.2");
    assert.equal(resolveLocalProbeHost("::"), "::1");
    assert.equal(resolveLocalProbeHost("0:0:0:0:0:0:0:0"), "::1");
    assert.equal(resolveLocalProbeHost("::1"), "::1");
    assert.equal(resolveLocalProbeHost("0:0:0:0:0:0:0:1"), "::1");
    assert.equal(resolveLocalProbeHost("192.168.1.50"), "192.168.1.50");
    assert.equal(resolveLocalProbeHost("fd00::5"), "fd00::5");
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

  it("reports live bind in createDaemonServer /api/health", async () => {
    const tmpUi = fs.mkdtempSync(path.join(os.tmpdir(), "pi-daemon-bind-ui-"));
    try {
      const daemon = createDaemonServer({
        port: 0,
        uiDir: tmpUi,
        uiName: "test-ui",
        log: () => {},
        listenAddress: "127.0.0.1",
        loopbackOnlyPiWs: true,
        onPiMessage: () => {},
        onPiClose: () => {},
      });
      await new Promise<void>((resolve) => {
        daemon.server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = daemon.server.address() as { port: number };
      const body = await new Promise<string>((resolve, reject) => {
        http.get(`http://127.0.0.1:${addr.port}/api/health`, (res) => {
          let data = "";
          res.on("data", (c) => { data += c; });
          res.on("end", () => resolve(data));
        }).on("error", reject);
      });
      const parsed = JSON.parse(body);
      assert.equal(parsed.status, "ok");
      assert.equal(parsed.bind, "127.0.0.1");
      await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
    } finally {
      fs.rmSync(tmpUi, { recursive: true, force: true });
    }
  });
});

describe("footer QR code tooltips on pidash, pidiff, and status slots", () => {
  afterEach(() => {
    clearAllSlotTooltips();
    disposeTooltips();
  });

  it("shows QR tooltips on 9-pidash, 8-diff, and 9b-statuspage while excluding coms/tasks", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      const fakeIfaces = {
        eth0: [{ address: "192.168.10.20", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.10.20/24" }],
      };

      const statuses = new Map<string, string>([
        ["8-diff", "pi-diff"],
        ["9-pidash", "pi-dash"],
        [SLOTS.statuspage, "status"],
        ["coms", "📡 2 peers"],
      ]);
      const { spans } = formatExtensionStatusLinesWithSpans(statuses, 120, "...");
      const diffSpan = spans.find((s) => s.key === "8-diff")!;
      const dashSpan = spans.find((s) => s.key === "9-pidash")!;
      const statusSpan = spans.find((s) => s.key === SLOTS.statuspage)!;
      const comsSpan = spans.find((s) => s.key === "coms")!;

      setSlotTooltip("pidiff", () =>
        buildDaemonQrTooltip({ service: "pi-diff", settingKey: "pidiff_bind", port: 19290, bind: "127.0.0.1", interfaces: fakeIfaces }),
      );
      setSlotTooltip("pidash", () =>
        buildDaemonQrTooltip({ service: "pi-dash", settingKey: "pidash_bind", port: 19190, bind: "0.0.0.0", interfaces: fakeIfaces }),
      );
      setSlotTooltip("status", () =>
        buildDaemonQrTooltip({ service: "status", settingKey: "statuspage_bind", port: 47145, bind: "100.64.2.3", path: "/?repo=pi-config", interfaces: fakeIfaces }),
      );
      setSlotTooltip("coms" as any, () => ({ title: "NO", lines: ["NO"] }));

      const overlays: Array<{ component: Component; options?: OverlayOptions; hidden: boolean }> = [];
      const listeners = new Set<TuiInputListener>();
      const fakeTui = {
        terminal: { columns: 120, rows: 40 },
        inputListeners: listeners,
        requestRender() {},
        addInputListener(fn: TuiInputListener) {
          listeners.add(fn);
          return () => { listeners.delete(fn); };
        },
        removeInputListener(fn: TuiInputListener) {
          listeners.delete(fn);
        },
        showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
          const rec = { component, options, hidden: false };
          overlays.push(rec);
          return {
            hide() { rec.hidden = true; },
            setHidden(h: boolean) { rec.hidden = h; },
            isHidden() { return rec.hidden; },
            focus() {},
            unfocus() {},
            isFocused() { return false; },
            getBounds() { return undefined; },
          };
        },
      } as unknown as TUI;

      const footerData = {
        getGitBranch: () => "feat/1614",
        getExtensionStatuses: () => statuses,
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      };
      const footer = createTwoLineFooterFactory({}, { hasUI: true, mode: "tui", cwd: "/repo" })(
        fakeTui,
        mockTheme,
        footerData as any,
      );
      footer.render(120);

      const activeText = () => {
        const active = overlays.filter((o) => !o.hidden);
        return active.length ? active[active.length - 1].component.render(120).join("\n") : "";
      };
      const moveAt = (x: number, y: number): TuiMouseEvent => ({
        type: "move",
        button: "none",
        x,
        y,
        screenX: x,
        screenY: 36 + y,
        width: 120,
        height: 3,
        shift: false,
        alt: false,
        ctrl: false,
      });

      // Hover 8-diff (loopback bind -> encodes http://127.0.0.1:19290 with compact quietZone: 1, QR-only, no URL/footerHint)
      const expectedDiffQr = renderQrUnicodeLines("http://127.0.0.1:19290", { quietZone: 1, ansi: true })!;
      footer.handleMouse?.(moveAt(diffSpan.startCol + 1, 2 + diffSpan.lineIndex));
      const diffText = activeText();
      assert.ok(diffText.includes("pi-diff QR"));
      assert.ok(diffText.includes(expectedDiffQr[0]));
      assert.ok(!diffText.includes("http://127.0.0.1:19290"));
      assert.ok(!diffText.includes("pidiff_bind"));

      // Hover 9-pidash (0.0.0.0 -> resolves LAN IP 192.168.10.20 and renders compact QR-only)
      const expectedDashQr = renderQrUnicodeLines("http://192.168.10.20:19190", { quietZone: 1, ansi: true })!;
      footer.handleMouse?.(moveAt(dashSpan.startCol + 1, 2 + dashSpan.lineIndex));
      const dashText = activeText();
      assert.ok(dashText.includes("pi-dash QR"));
      assert.ok(dashText.includes(expectedDashQr[0]));
      assert.ok(!dashText.includes("http://192.168.10.20:19190"));
      assert.ok(!dashText.includes("pidash_bind"));

      // Hover 9b-statuspage (concrete bind IP + repo query path -> compact QR-only)
      const expectedStatusQr = renderQrUnicodeLines("http://100.64.2.3:47145/?repo=pi-config", { quietZone: 1, ansi: true })!;
      footer.handleMouse?.(moveAt(statusSpan.startCol + 1, 2 + statusSpan.lineIndex));
      const statusText = activeText();
      assert.ok(statusText.includes("status QR"));
      assert.ok(statusText.includes(expectedStatusQr[0]));
      assert.ok(!statusText.includes("http://100.64.2.3:47145/?repo=pi-config"));

      // Hover coms -> strictly excluded, dismisses previous hover tooltip
      const comsRes = footer.handleMouse?.(moveAt(comsSpan.startCol + 1, 2 + comsSpan.lineIndex));
      assert.equal(comsRes, undefined);
      assert.equal(overlays.filter((o) => !o.hidden).length, 0);

      footer.dispose();
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("uses compact quietZone: 1 with QR-only lines and no footerHint when QR fits", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      const fakeIfaces = {
        eth0: [{ address: "192.168.10.20", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.10.20/24" }],
      };
      const url = "http://192.168.10.20:19190";
      const expectedQr = renderQrUnicodeLines(url, { quietZone: 1, ansi: true })!;
      const fullQuietQr = renderQrUnicodeLines(url, { quietZone: 4, ansi: true })!;

      const tip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: 40,
        termCols: 120,
      });

      assert.deepEqual(tip.lines, expectedQr);
      assert.equal(tip.footerHint, undefined);
      assert.equal(tip.maxLines, expectedQr.length);
      assert.ok(!tip.lines.join("\n").includes(url), "QR-only tooltip must not include URL text");
      assert.ok(visibleWidth(tip.lines[0]) < visibleWidth(fullQuietQr[0]), "quietZone: 1 must be narrower than quietZone: 4");
      assert.ok(tip.lines.length < fullQuietQr.length, "quietZone: 1 must be shorter than quietZone: 4");
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("sizes maxWidth tightly around the compact QR code instead of stretching to 78", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      const fakeIfaces = {
        eth0: [{ address: "192.168.10.20", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.10.20/24" }],
      };
      const url = "http://192.168.10.20:19190";
      const expectedQr = renderQrUnicodeLines(url, { quietZone: 1, ansi: true })!;
      const qrRowWidth = visibleWidth(expectedQr[0]);

      const tip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: 40,
        termCols: 120,
      });

      const expectedMaxWidth = Math.min(78, Math.max(qrRowWidth + 4, visibleWidth(tip.title) + 6));
      assert.equal(tip.maxWidth, expectedMaxWidth);
      assert.ok(tip.maxWidth! < 78, `expected tight maxWidth < 78, got ${tip.maxWidth}`);

      const box = renderTooltipBox(tip, { maxWidth: tip.maxWidth!, maxLines: tip.maxLines!, theme: mockTheme });
      assert.equal(box.width, expectedMaxWidth);
      assert.equal(box.height, expectedQr.length + 2);
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("attaches compact 16x8 inline PNG QR image when terminal supports inline images, even on smaller terminals", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    try {
      const fakeIfaces = {
        eth0: [{ address: "192.168.10.20", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.10.20/24" }],
      };
      // Small terminal (26x12) where 16x8 inline image fits even though 31x16 Unicode QR does not
      const tip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: 12,
        termCols: 26,
      });

      assert.ok(tip.image);
      assert.equal(tip.image.maxWidthCells, 12);
      assert.equal(tip.image.maxHeightCells, 6);
      const box = renderTooltipBox(tip, { maxWidth: tip.maxWidth!, maxLines: tip.maxLines!, theme: mockTheme });
      assert.equal(box.width, 16);
      assert.equal(box.height, 8);
      assert.ok(box.imageId !== undefined);
      assert.ok(box.lines[1].includes("\x1b_G"));

      // Tiny terminal (14x7) too small even for 16x8 image falls back to URL notice without image
      const tinyTip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: 7,
        termCols: 14,
      });
      assert.equal(tinyTip.image, undefined);
      assert.ok(tinyTip.lines.join("\n").includes("Terminal too small for QR:"));
      assert.ok(tinyTip.maxWidth! < 78, `expected tight fallback maxWidth < 78, got ${tinyTip.maxWidth}`);
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("falls back to URL notice when text-only terminal height is within 3 rows of Unicode QR height", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      const url = "http://192.168.10.20:19190";
      const fakeIfaces = {
        eth0: [{ address: "192.168.10.20", netmask: "255.255.255.0", family: "IPv4" as const, mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.10.20/24" }],
      };
      const expectedQr = renderQrUnicodeLines(url, { quietZone: 1, ansi: true })!;
      // Controller reserves up to 4 rows (top/bottom border + pinned footer + margin); +3 must fall back
      const tightTip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: expectedQr.length + 3,
        termCols: 120,
      });
      const tightJoined = tightTip.lines.join("\n");
      assert.ok(!tightJoined.includes("\x1b[30;47m"), "must not emit a QR matrix that click-pin would truncate");
      assert.ok(tightJoined.includes("Terminal too small for QR:"));
      assert.ok(tightJoined.includes(url));
      assert.ok(tightTip.maxWidth! < 78, `expected tight fallback maxWidth < 78, got ${tightTip.maxWidth}`);

      // Exactly qrLines.length + 4 rows fits safely in both unpinned and click-pinned views
      const exactFitTip = buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "0.0.0.0",
        interfaces: fakeIfaces,
        termRows: expectedQr.length + 4,
        termCols: 120,
      });
      assert.deepEqual(exactFitTip.lines, expectedQr);
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("omits partial QR code on short or narrow terminals rather than displaying an unscannable wrapped/truncated matrix", () => {
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      const longPath = "/?repo=" + "a".repeat(90);
      const shortTip = buildDaemonQrTooltip({
        service: "status",
        settingKey: "statuspage_bind",
        port: 47145,
        bind: "100.64.2.3",
        path: longPath,
        termRows: 20,
        termCols: 100,
      });
      const shortJoined = shortTip.lines.join("\n");
      assert.ok(!shortJoined.includes("\x1b[30;47m"), "must not render a truncated partial QR matrix on short terminals");
      assert.ok(shortJoined.includes("Terminal too small"));
      assert.ok(shortJoined.includes(`http://100.64.2.3:47145${longPath}`));
      assert.equal(shortTip.maxWidth, 78);
      assert.equal(shortTip.footerHint, undefined);

      const narrowTip = buildDaemonQrTooltip({
        service: "status",
        settingKey: "statuspage_bind",
        port: 47145,
        bind: "100.64.2.3",
        path: longPath,
        termRows: 45,
        termCols: 46,
      });
      const narrowJoined = narrowTip.lines.join("\n");
      assert.ok(!narrowJoined.includes("\x1b[30;47m"), "must not render a wrapped QR matrix on narrow terminals");
      assert.ok(narrowJoined.includes("Terminal too small"));
      assert.ok(narrowJoined.includes(`http://100.64.2.3:47145${longPath}`));
      assert.equal(narrowTip.maxWidth, 78);
      assert.equal(narrowTip.footerHint, undefined);
    } finally {
      setCapabilities(savedCaps);
    }
  });
});

describe("live auto-apply on settings-changed across pidash, pidiff, and statuspage", () => {
  const savedEnv = {
    PI_PIDASH_BIND: process.env.PI_PIDASH_BIND,
    PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
    PI_PIDASH_ENABLE: process.env.PI_PIDASH_ENABLE,
    PI_WS_BIND: process.env.PI_WS_BIND,
    PI_PIDIFF_BIND: process.env.PI_PIDIFF_BIND,
    PI_PIDIFF_ENABLE: process.env.PI_PIDIFF_ENABLE,
    PI_STATUSPAGE_BIND: process.env.PI_STATUSPAGE_BIND,
    PI_STATUSPAGE_PORT: process.env.PI_STATUSPAGE_PORT,
    PI_STATUSPAGE_ENABLE: process.env.PI_STATUSPAGE_ENABLE,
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

  function makeTuiCtx(cwd: string) {
    const notifications: Array<{ msg: string; level?: string }> = [];
    const statuses = new Map<string, string | undefined>();
    return {
      ctx: {
        cwd,
        hasUI: true,
        mode: "tui",
        model: null,
        sessionManager: {
          getSessionFile: () => "",
          getSessionName: () => undefined,
        },
        ui: {
          theme: mockTheme,
          custom: async () => undefined,
          notify(msg: string, level?: string) {
            notifications.push({ msg, level });
          },
          setStatus(key: string, val: string | undefined) {
            statuses.set(key, val);
          },
        },
      },
      notifications,
      statuses,
    };
  }

  function makeFakeWs() {
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const ws = {
      readyState: 1,
      on(ev: string, fn: (...args: any[]) => void) {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
      send() {},
      ping() {},
      close() {
        ws.readyState = 3;
      },
      triggerOpen() {
        for (const fn of listeners.get("open") ?? []) fn();
      },
    };
    return ws;
  }

  it("restarts pidash live on pi-config:settings-changed (pidash_bind) and stops/starts on pidash_enable", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-pidash-"));
    try {
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, notifications } = makeTuiCtx(tmp);
      const spawns: Array<{ port: number; bind: string }> = [];
      let stops = 0;

      process.env.PI_PIDASH_BIND = "127.0.0.1";
      process.env.PI_PIDASH_PORT = "19490";
      clearSettingsCache();

      registerPidash(pi, {
        spawnDaemonFn: (port, bind) => spawns.push({ port, bind }),
        stopDaemonFn: () => { stops++; },
        probeHealthFn: async () => true,
        waitReadyFn: async () => true,
        createWebSocketFn: () => {
          const ws = makeFakeWs();
          queueMicrotask(() => ws.triggerOpen());
          return ws;
        },
        settingsDebounceMs: 0,
        restartWaitMs: 0,
        reconnectPollIntervalMs: 60_000,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);

      // Update pidash_bind dynamically and emit pi-config:settings-changed
      process.env.PI_PIDASH_BIND = "0.0.0.0";
      clearSettingsCache();
      pi.events.emit("pi-config:settings-changed", { key: "pidash_bind", cwd: tmp });
      await waitFor(() => notifications.some((n) => n.msg.includes("pidash rebound to")));

      assert.equal(stops, 1);
      assert.equal(spawns.length, 1);
      assert.deepEqual(spawns[0], { port: 19490, bind: "0.0.0.0" });
      assert.ok(notifications.some((n) => n.msg.includes("pidash rebound to 0.0.0.0:19490")));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 19490 }).url;
      assert.ok(
        ctx.ui && notifications.some((n) => n.msg.includes(expectedUrl)),
        "pidash rebound notification includes reachable LAN URL matching QR code",
      );

      // Disable live via orchestrator:settings-changed
      process.env.PI_PIDASH_ENABLE = "false";
      clearSettingsCache();
      pi.events.emit("orchestrator:settings-changed", { key: "pidash_enable", cwd: tmp });
      await waitFor(() => stops === 2);
      assert.equal(stops, 2);

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("restarts pidiff live on pi-config:settings-changed (pi_ws_bind)", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-pidiff-"));
    try {
      // Initialize a real git repo so isGitRepo(tmp) returns true
      execFileSync("git", ["init", "-q"], { cwd: tmp, env: isolatedGitEnv() });
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, notifications } = makeTuiCtx(tmp);
      const spawns: Array<{ port: number; cwd: string; bind?: string }> = [];
      let stops = 0;

      process.env.PI_WS_BIND = "127.0.0.1";
      clearSettingsCache();

      registerPidiff(pi, {
        resolveSpawnPortFn: async () => 19555,
        spawnServerFn: (port, cwd, bind) => spawns.push({ port, cwd, bind }),
        stopDaemonFn: () => { stops++; },
        probeHealthFn: async () => true,
        waitReadyFn: async () => true,
        createWebSocketFn: () => {
          const ws = makeFakeWs();
          queueMicrotask(() => ws.triggerOpen());
          return ws;
        },
        settingsDebounceMs: 0,
        restartWaitMs: 0,
        reconnectPollIntervalMs: 60_000,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);

      process.env.PI_WS_BIND = "0.0.0.0";
      clearSettingsCache();
      pi.events.emit("pi-config:settings-changed", { key: "pi_ws_bind", cwd: tmp });
      await waitFor(() => notifications.some((n) => n.msg.includes("pidiff rebound to")));

      assert.equal(stops, 1);
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].port, 19555);
      assert.equal(spawns[0].bind, "0.0.0.0");
      assert.ok(notifications.some((n) => n.msg.includes("pidiff rebound to 0.0.0.0:19555")));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 19555 }).url;
      assert.ok(
        notifications.some((n) => n.msg.includes(expectedUrl)),
        "pidiff rebound notification includes reachable LAN URL matching QR code",
      );

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("restarts statuspage live on pi-config:settings-changed (statuspage_bind & statuspage_port)", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-sp-"));
    try {
      const lockfilePath = path.join(tmp, "statuspage-server.lock");
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, notifications } = makeTuiCtx(tmp);
      const spawns: Array<{ port: number; bind?: string }> = [];
      let running = true;
      let stoppedPids: number[] = [];

      process.env.PI_STATUSPAGE_BIND = "127.0.0.1";
      process.env.PI_STATUSPAGE_PORT = "47222";
      clearSettingsCache();

      registerStatuspage(pi, {
        lockfilePath,
        probeHealthFn: async (port) =>
          running ? { ok: true, status: "ok", port, bind: process.env.PI_STATUSPAGE_BIND, pid: 4321, hub: true, repos: 1 } : null,
        spawnServerFn: (port, _root, _lock, bind) => {
          spawns.push({ port, bind });
          running = true;
        },
        stopPidFn: (pid) => {
          stoppedPids.push(pid);
          running = false;
          return true;
        },
        registerRepoFn: async () => ({ ok: true, slug: "demo" }),
        waitReadyFn: async () => true,
        resolveRepoRootFn: () => tmp,
        sleepFn: async () => {},
        settingsDebounceMs: 0,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 20));

      process.env.PI_STATUSPAGE_BIND = "0.0.0.0";
      process.env.PI_STATUSPAGE_PORT = "47333";
      clearSettingsCache();
      pi.events.emit("pi-config:settings-changed", { key: "statuspage_bind", cwd: tmp });
      await waitFor(() => notifications.some((n) => n.msg.includes("statuspage rebound to")));

      assert.deepEqual(stoppedPids, [4321]);
      assert.equal(spawns.length, 1);
      assert.deepEqual(spawns[0], { port: 47333, bind: "0.0.0.0" });
      assert.ok(notifications.some((n) => n.msg.includes("statuspage rebound to 0.0.0.0:47333")));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 47333 }).url;
      assert.ok(
        notifications.some((n) => n.msg.includes(expectedUrl)),
        "statuspage rebound notification includes reachable LAN URL matching QR code",
      );

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders pidash OSC-8 status-bar hyperlink matching QR code URL when pidash_bind is 0.0.0.0", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-osc8-pidash-"));
    try {
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, statuses } = makeTuiCtx(tmp);
      process.env.PI_PIDASH_BIND = "0.0.0.0";
      process.env.PI_PIDASH_PORT = "19491";
      clearSettingsCache();

      registerPidash(pi, {
        probeHealthFn: async () => true,
        waitReadyFn: async () => true,
        createWebSocketFn: () => {
          const ws = makeFakeWs();
          queueMicrotask(() => ws.triggerOpen());
          return ws;
        },
        reconnectPollIntervalMs: 60_000,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);
      await waitFor(() => statuses.get("9-pidash")?.includes(":19491"));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 19491 }).url;
      const qrTip = buildDaemonQrTooltip({ service: "pi-dash", settingKey: "pidash_bind", port: 19491, bind: "0.0.0.0" });
      assert.deepEqual(qrTip.lines, renderQrUnicodeLines(expectedUrl, { quietZone: 1, ansi: true }));
      assert.equal(qrTip.image?.base64, renderQrPng(expectedUrl, { quietZone: 2, moduleSize: 6 })?.base64);
      assert.ok((statuses.get("9-pidash") ?? "").includes(expectedUrl));

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders pidiff OSC-8 status-bar hyperlink matching QR code URL when pi_ws_bind is 0.0.0.0", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-osc8-pidiff-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: tmp, env: isolatedGitEnv() });
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, statuses } = makeTuiCtx(tmp);
      process.env.PI_WS_BIND = "0.0.0.0";
      clearSettingsCache();

      registerPidiff(pi, {
        resolveSpawnPortFn: async () => 19556,
        spawnServerFn: () => {},
        probeHealthFn: async () => true,
        waitReadyFn: async () => true,
        createWebSocketFn: () => {
          const ws = makeFakeWs();
          queueMicrotask(() => ws.triggerOpen());
          return ws;
        },
        reconnectPollIntervalMs: 60_000,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);
      await waitFor(() => statuses.get("8-diff")?.includes(":19556"));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 19556 }).url;
      const qrTip = buildDaemonQrTooltip({ service: "pi-diff", settingKey: "pidiff_bind", port: 19556, bind: "0.0.0.0" });
      assert.deepEqual(qrTip.lines, renderQrUnicodeLines(expectedUrl, { quietZone: 1, ansi: true }));
      assert.equal(qrTip.image?.base64, renderQrPng(expectedUrl, { quietZone: 2, moduleSize: 6 })?.base64);
      assert.ok((statuses.get("8-diff") ?? "").includes(expectedUrl));

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders statuspage OSC-8 status-bar hyperlink matching QR code URL when statuspage_bind is 0.0.0.0", async () => {
    delete process.env.PI_COMS_SUPERVISED_PEER;
    delete process.env.PI_SUBAGENT_CHILD;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-osc8-sp-"));
    try {
      const lockfilePath = path.join(tmp, "statuspage-server.lock");
      const { pi, emitLifecycle } = makeEventPi();
      const { ctx, statuses } = makeTuiCtx(tmp);
      process.env.PI_STATUSPAGE_BIND = "0.0.0.0";
      process.env.PI_STATUSPAGE_PORT = "47334";
      clearSettingsCache();

      registerStatuspage(pi, {
        lockfilePath,
        tempRoots: [],
        probeHealthFn: async (port) => ({
          ok: true,
          status: "ok",
          port,
          bind: "0.0.0.0",
          pid: 4321,
          hub: true,
          repos: 1,
        }),
        registerRepoFn: async () => ({ ok: true, slug: "demo" }),
        resolveRepoRootFn: () => tmp,
        waitReadyFn: async () => true,
      });

      await emitLifecycle("session_start", { reason: "startup" }, ctx);
      await waitFor(() => statuses.get(SLOTS.statuspage)?.includes(":47334"));

      const expectedUrl = resolveReachableUrl({ bind: "0.0.0.0", port: 47334, path: "/?repo=demo" }).url;
      const qrTip = buildDaemonQrTooltip({
        service: "status",
        settingKey: "statuspage_bind",
        port: 47334,
        bind: "0.0.0.0",
        path: "/?repo=demo",
      });
      assert.deepEqual(qrTip.lines, renderQrUnicodeLines(expectedUrl, { quietZone: 1, ansi: true }));
      assert.equal(qrTip.image?.base64, renderQrPng(expectedUrl, { quietZone: 2, moduleSize: 6 })?.base64);
      assert.ok((statuses.get(SLOTS.statuspage) ?? "").includes(expectedUrl));

      await emitLifecycle("session_shutdown", {});
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("skips live daemon restarts inside headless/supervised/subagent child sessions", async () => {
    const { pi } = makeEventPi();
    let applied = 0;

    assert.equal(isHeadlessChildSession({ PI_SUBAGENT_CHILD: "1" }), true);
    assert.equal(isHeadlessChildSession({ PI_COMS_SUPERVISED_PEER: "1" }), true);
    assert.equal(isHeadlessChildSession({}), false);

    const unsubEnv = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pidash_bind"]),
      () => { applied++; },
      {
        debounceMs: 0,
        getCtx: () => ({ hasUI: true, mode: "rpc" }),
        env: { PI_COMS_SUPERVISED_PEER: "1" },
      },
    );
    const unsubRpcCtx = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pidash_bind"]),
      () => { applied++; },
      {
        debounceMs: 0,
        getCtx: () => ({ hasUI: false, mode: "rpc" }),
        env: {},
      },
    );

    pi.events.emit("pi-config:settings-changed", { key: "pidash_bind", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pidash_bind", cwd: "/tmp" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(applied, 0);
    unsubEnv();
    unsubRpcCtx();
  });

  it("coalesces rapid multi-key settings edits into one batch so bind/port/enable changes are never dropped", async () => {
    const { pi } = makeEventPi();
    const batches: Array<string[]> = [];
    const unsub = subscribeDaemonSettingsChanged(
      pi,
      new Set(["pidash_bind", "pidash_port", "pidash_enable"]),
      ({ keys }) => {
        batches.push([...keys].sort());
      },
      {
        debounceMs: 15,
        getCtx: () => ({ hasUI: true, mode: "tui", ui: { custom: async () => undefined } }),
        env: {},
      },
    );

    pi.events.emit("orchestrator:settings-changed", { key: "pidash_bind", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pidash_port", cwd: "/tmp" });
    pi.events.emit("orchestrator:settings-changed", { key: "pidash_enable", cwd: "/tmp" });
    await waitFor(() => batches.length > 0);

    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], ["pidash_bind", "pidash_enable", "pidash_port"]);
    unsub();
  });
});

describe("cross-extension Symbol.for singleton sharing (isolated module graphs)", () => {
  afterEach(() => {
    clearAllSlotTooltips();
    disposeTooltips();
    clearSettingsCache();
  });

  it("shares footer slotTooltipProviders and qrTooltipCache across isolated status-bar module instances", async () => {
    const statusBarUrl = pathToFileURL(path.resolve("extensions/orchestrator/status-bar.ts")).href;
    const modPidash = await import(`${statusBarUrl}?jiti=pidash-ext`);
    const modOrchestrator = await import(`${statusBarUrl}?jiti=orchestrator-ext`);

    assert.equal(modPidash.FOOTER_SLOT_TOOLTIPS_SYMBOL, Symbol.for("pi-config:footer-slot-tooltips"));
    assert.equal(modOrchestrator.FOOTER_SLOT_TOOLTIPS_SYMBOL, Symbol.for("pi-config:footer-slot-tooltips"));

    modPidash.setSlotTooltip("pidash", () =>
      modPidash.buildDaemonQrTooltip({
        service: "pi-dash",
        settingKey: "pidash_bind",
        port: 19190,
        bind: "127.0.0.1",
      }),
    );

    const statuses = new Map<string, string>([["9-pidash", "pi-dash"]]);
    const { spans } = modOrchestrator.formatExtensionStatusLinesWithSpans(statuses, 120, "...");
    const dashSpan = spans.find((s: { key: string }) => s.key === "9-pidash");
    assert.ok(dashSpan);

    const overlays: Array<{ component: Component; hidden: boolean }> = [];
    const fakeTui = {
      terminal: { columns: 120, rows: 40 },
      inputListeners: new Set(),
      requestRender() {},
      addInputListener() { return () => {}; },
      removeInputListener() {},
      showOverlay(component: Component): OverlayHandle {
        const rec = { component, hidden: false };
        overlays.push(rec);
        return {
          hide() { rec.hidden = true; },
          setHidden(h: boolean) { rec.hidden = h; },
          isHidden() { return rec.hidden; },
          focus() {},
          unfocus() {},
          isFocused() { return false; },
          getBounds() { return undefined; },
        };
      },
    } as unknown as TUI;

    const footer = modOrchestrator.createTwoLineFooterFactory({}, { hasUI: true, mode: "tui", cwd: "/repo" })(
      fakeTui,
      mockTheme,
      {
        getGitBranch: () => "main",
        getExtensionStatuses: () => statuses,
        getAvailableProviderCount: () => 1,
        onBranchChange: () => () => {},
      } as any,
    );
    const savedCaps = getCapabilities();
    setCapabilities({ images: null, trueColor: true, hyperlinks: false });
    try {
      footer.render(120);
      footer.handleMouse?.({
        type: "move",
        button: "none",
        x: dashSpan.startCol + 1,
        y: 2 + dashSpan.lineIndex,
        screenX: dashSpan.startCol + 1,
        screenY: 38,
        width: 120,
        height: 3,
        shift: false,
        alt: false,
        ctrl: false,
      });

      const active = overlays.filter((o) => !o.hidden);
      assert.equal(active.length, 1);
      const rendered = active[0].component.render(120).join("\n");
      assert.ok(rendered.includes("pi-dash QR"));
      assert.ok(rendered.includes("\x1b[30;47m"));
      assert.ok(!rendered.includes("http://127.0.0.1:19190"));
      footer.dispose();
    } finally {
      setCapabilities(savedCaps);
    }
  });

  it("shares settings layerCache across isolated project-settings module instances and clears it in subscribeDaemonSettingsChanged", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cross-mod-settings-"));
    const globalFile = path.join(tmp, "global-settings.json");
    const savedBindEnv = process.env.PI_STATUSPAGE_BIND;
    delete process.env.PI_STATUSPAGE_BIND;
    const settingsUrl = pathToFileURL(path.resolve("extensions/orchestrator/project-settings.ts")).href;
    const modOrchestrator = await import(`${settingsUrl}?jiti=orch-settings`);
    const modStatuspage = await import(`${settingsUrl}?jiti=sp-settings`);

    try {
      assert.equal(modOrchestrator.SETTINGS_LAYER_CACHE_SYMBOL, Symbol.for("pi-config:settings-layer-cache"));
      fs.writeFileSync(globalFile, JSON.stringify({ statuspage_bind: "127.0.0.1" }), "utf8");
      modOrchestrator.setGlobalSettingsPath(globalFile);
      modStatuspage.setGlobalSettingsPath(globalFile);

      // Populate cache in statuspage's isolated module instance
      assert.equal(modStatuspage.getSetting(tmp, "statuspage_bind"), "127.0.0.1");

      // Overwrite file on disk and clear cache ONLY via orchestrator's isolated module instance
      fs.writeFileSync(globalFile, JSON.stringify({ statuspage_bind: "127.0.0.2" }), "utf8");
      modOrchestrator.clearSettingsCache();

      // statuspage's isolated module instance must immediately see 127.0.0.2 (no 30s stale cache!)
      assert.equal(modStatuspage.getSetting(tmp, "statuspage_bind"), "127.0.0.2");

      // Now populate cache again, mutate disk WITHOUT calling clearSettingsCache, and verify subscribeDaemonSettingsChanged clears it
      fs.writeFileSync(globalFile, JSON.stringify({ statuspage_bind: "0.0.0.0" }), "utf8");
      const listeners = new Map<string, Array<(data: unknown) => void>>();
      const fakePi = {
        events: {
          on(ch: string, fn: (d: unknown) => void) {
            const arr = listeners.get(ch) ?? [];
            arr.push(fn);
            listeners.set(ch, arr);
            return () => {};
          },
          emit(ch: string, d: unknown) {
            for (const fn of listeners.get(ch) ?? []) fn(d);
          },
        },
      } as any;

      let observedBind = "";
      const unsub = subscribeDaemonSettingsChanged(
        fakePi,
        new Set(["statuspage_bind"]),
        () => {
          observedBind = String(modStatuspage.getSetting(tmp, "statuspage_bind"));
        },
        {
          debounceMs: 0,
          getCtx: () => ({ hasUI: true, mode: "tui", ui: { custom: async () => undefined } }),
          env: {},
        },
      );
      fakePi.events.emit("orchestrator:settings-changed", { key: "statuspage_bind", cwd: tmp });
      await waitFor(() => observedBind === "0.0.0.0");
      assert.equal(observedBind, "0.0.0.0");
      unsub();
    } finally {
      modOrchestrator.setGlobalSettingsPath(null);
      modStatuspage.setGlobalSettingsPath(null);
      if (savedBindEnv === undefined) delete process.env.PI_STATUSPAGE_BIND;
      else process.env.PI_STATUSPAGE_BIND = savedBindEnv;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("shares TuiTooltipController and hoverPreviewSeq across isolated tui-tooltip module instances", async () => {
    const tooltipUrl = pathToFileURL(path.resolve("extensions/shared/tui-tooltip.ts")).href;
    const modFooter = await import(`${tooltipUrl}?jiti=footer-tooltip`);
    const modPitasks = await import(`${tooltipUrl}?jiti=pitasks-tooltip`);

    assert.equal(modFooter.TUI_TOOLTIP_CONTROLLER_SYMBOL, Symbol.for("pi-config:tui-tooltip-controller"));
    assert.strictEqual(modFooter.getTooltipController(), modPitasks.getTooltipController());

    const overlays: Array<{ component: Component; hidden: boolean }> = [];
    const fakeTui = {
      terminal: { columns: 100, rows: 30 },
      inputListeners: new Set(),
      requestRender() {},
      addInputListener() { return () => {}; },
      removeInputListener() {},
      showOverlay(component: Component): OverlayHandle {
        const rec = { component, hidden: false };
        overlays.push(rec);
        return {
          hide() { rec.hidden = true; },
          setHidden(h: boolean) { rec.hidden = h; },
          isHidden() { return rec.hidden; },
          focus() {},
          unfocus() {},
          isFocused() { return false; },
          getBounds() { return undefined; },
        };
      },
    } as unknown as TUI;

    // Attach TUI in footer's isolated module graph; hover a wrapped card from pitasks's isolated module graph
    const detach = modFooter.attachTooltipTui(fakeTui, mockTheme);
    const wrapped = modPitasks.wrapHoverPreview(new Text("TaskList collapsed", 0, 0), {
      expanded: false,
      getPreview: () => ({ title: "TaskList", lines: ["#1 Cross-extension hover works"] }),
    });
    const res = wrapped.handleMouse?.({
      type: "move",
      button: "none",
      x: 2,
      y: 0,
      screenX: 5,
      screenY: 12,
      width: 40,
      height: 1,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(res?.handled, true);
    const active = overlays.filter((o) => !o.hidden);
    assert.equal(active.length, 1);
    assert.ok(active[0].component.render(100).join("\n").includes("#1 Cross-extension hover works"));
    detach();
  });
});
