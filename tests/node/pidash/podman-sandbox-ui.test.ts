import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { WebSocketServer } from "ws";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { isLocalDaemonHost, registerPidash, resolvePidashHost } from "../../../extensions/pidash/pidash.ts";
import { resolvePidiffHost, resolvePidiffPortOverride } from "../../../extensions/pidiff/pidiff.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { isLoopbackAddress, registerPidashSession, type PiClient } from "../../../scripts/pidash-session-state.ts";
import fs from "node:fs";
import os from "node:os";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let InfoBar: any;
let ComsPanel: any;
let SessionSidebar: any;

before(async () => {
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true },
    appType: "custom",
  });
  ({ InfoBar } = await vite.ssrLoadModule("/src/components/InfoBar.tsx"));
  ({ ComsPanel } = await vite.ssrLoadModule("/src/components/ComsPanel.tsx"));
  ({ SessionSidebar } = await vite.ssrLoadModule("/src/components/SessionSidebar.tsx"));
});

after(() => vite.close());

const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
for (const key of ["H", "A", "T"]) {
  Object.defineProperty(rootInternals, key, {
    configurable: true,
    get: () => pidashInternals[key],
    set: (value) => { pidashInternals[key] = value; },
  });
}

const mounted: Root[] = [];
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
});

describe("Native daemon host resolution", () => {
  it("defaults resolvePidashHost to 127.0.0.1", () => {
    assert.equal(resolvePidashHost({}), "127.0.0.1");
  });

  it("honors PI_PIDASH_HOST override", () => {
    assert.equal(resolvePidashHost({ PI_PIDASH_HOST: "host.containers.internal" }), "host.containers.internal");
  });

  it("treats localhost as a local loopback host for PiDash auto-spawn", () => {
    assert.equal(isLocalDaemonHost("localhost"), true);
    assert.equal(isLocalDaemonHost("127.0.0.1"), true);
    assert.equal(isLocalDaemonHost("::1"), true);
  });

  it("treats alternate 127.0.0.0/8 IPv4 loopback addresses as local for PiDash auto-spawn", () => {
    assert.equal(isLocalDaemonHost("127.0.0.2"), true);
    assert.equal(isLocalDaemonHost("127.255.255.254"), true);
    assert.equal(isLocalDaemonHost("127.256.0.1"), false);
    assert.equal(isLocalDaemonHost("192.168.1.10"), false);
  });

  it("disables PiDash auto-spawn for host.containers.internal", () => {
    assert.equal(isLocalDaemonHost("host.containers.internal"), false);
  });

  it("defaults resolvePidiffHost to 127.0.0.1", () => {
    assert.equal(resolvePidiffHost({}), "127.0.0.1");
  });

  it("honors PI_PIDIFF_HOST override", () => {
    assert.equal(resolvePidiffHost({ PI_PIDIFF_HOST: "host.containers.internal" }), "host.containers.internal");
  });

  it("parses valid PI_PIDIFF_PORT override", () => {
    assert.equal(resolvePidiffPortOverride({ PI_PIDIFF_PORT: "19290" }), 19290);
    assert.equal(resolvePidiffPortOverride({ PI_PIDIFF_PORT: "0" }), null);
    assert.equal(resolvePidiffPortOverride({}), null);
  });

  it("defaults scripts/pidiff-server.ts to host loopback 127.0.0.1 and keeps /ws/pi strictly local-only", () => {
    const src = fs.readFileSync(path.resolve("scripts", "pidiff-server.ts"), "utf8");
    assert.match(src, /parseBindArgFromArgv\(process\.argv,\s*process\.env\.PI_PIDIFF_BIND,\s*"127\.0\.0\.1"\)/);
    assert.match(src, /loopbackOnlyPiWs:\s*true/);
    assert.doesNotMatch(src, /PI_PIDIFF_LISTEN_HOST/);
    assert.doesNotMatch(src, /PI_PIDIFF_AUTH_TOKEN/);
    assert.equal(isLoopbackAddress("192.168.1.50"), false);
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
  });
});

describe("Standalone daemon zero-TUI runtime import boundary", () => {
  function collectTransitiveRuntimeImports(entryFile: string): string[] {
    const visited = new Set<string>();
    const externalPackages = new Set<string>();
    const queue = [path.resolve(entryFile)];

    // Match runtime `import ... from "..."` and `export ... from "..."` (skipping `import type` / `export type`).
    const specRe = /^\s*(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+["']([^"']+)["']/gm;

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (!fs.existsSync(current)) continue;
      const src = fs.readFileSync(current, "utf8");
      for (const match of src.matchAll(specRe)) {
        const spec = match[1];
        if (!spec) continue;
        if (spec.startsWith("node:")) continue;
        if (!spec.startsWith(".")) {
          externalPackages.add(spec);
          continue;
        }
        const dir = path.dirname(current);
        const base = path.resolve(dir, spec);
        const candidates = [
          base,
          base.replace(/\.js$/, ".ts"),
          base.replace(/\.js$/, ".mjs"),
          `${base}.ts`,
          `${base}.mjs`,
        ];
        const resolved = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
        if (resolved) queue.push(resolved);
      }
    }
    return [...externalPackages].sort();
  }

  it("keeps scripts/pidash-server.ts free of transitive @earendil-works/pi-tui runtime imports", () => {
    const externals = collectTransitiveRuntimeImports("scripts/pidash-server.ts");
    assert.equal(externals.some((pkg) => pkg.startsWith("@earendil-works/pi-tui")), false, `unexpected pi-tui import: ${externals.join(", ")}`);
    assert.equal(externals.some((pkg) => pkg.startsWith("@earendil-works/pi-coding-agent")), false, `unexpected pi-coding-agent import: ${externals.join(", ")}`);
  });

  it("keeps extensions/coms/coms-registry.ts free of transitive @earendil-works/pi-tui runtime imports", () => {
    const externals = collectTransitiveRuntimeImports("extensions/coms/coms-registry.ts");
    assert.equal(externals.some((pkg) => pkg.startsWith("@earendil-works/pi-tui")), false, `unexpected pi-tui import: ${externals.join(", ")}`);
    assert.equal(externals.some((pkg) => pkg.startsWith("@earendil-works/pi-coding-agent")), false, `unexpected pi-coding-agent import: ${externals.join(", ")}`);
  });
});

describe("PiDash session container metadata", () => {
  async function runRegisterPidashProbe(envOverrides: { host: string; containerName?: string }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-reg-env-"));
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
      PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
      PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
    };

    let healthHostHeader = "";
    let wsHostHeader = "";
    const server: Server = createServer((req, res) => {
      if (req.url === "/api/health") {
        healthHostHeader = String(req.headers.host || "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      if (req.url === "/ws/pi") {
        wsHostHeader = String(req.headers.host || "");
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      } else {
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");

    const registerPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for register frame")), 4000);
      timer.unref();
      wss.on("connection", (ws) => {
        ws.on("message", (raw) => {
          const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
          if (parsed.type === "register") {
            clearTimeout(timer);
            resolve(parsed);
          }
        });
      });
    });

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const pi = {
      events: new EventEmitter(),
      on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      getFlag: () => undefined,
    } as unknown as ExtensionAPI;

    try {
      setGlobalSettingsPath(path.join(tmpDir, "global.json"));
      clearSettingsCache();
      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      process.env.PI_PIDASH_HOST = envOverrides.host;
      process.env.PI_PIDASH_PORT = String(addr.port);
      if (envOverrides.containerName) process.env.PI_COMS_CONTAINER_NAME = envOverrides.containerName;
      else delete process.env.PI_COMS_CONTAINER_NAME;

      registerPidash(pi, {
        fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
        fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
      });

      const ctx = {
        mode: "rpc",
        hasUI: false,
        cwd: tmpDir,
        model: null,
        sessionManager: { getEntries: () => [], getSessionFile: () => "" },
      };
      for (const h of handlers.get("session_start") ?? []) h({ reason: "startup" }, ctx);

      const frame = await registerPromise;
      for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
      return { healthHostHeader, wsHostHeader, frame };
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setGlobalSettingsPath(null);
      clearSettingsCache();
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it("preserves containerName in registerPidashSession", () => {
    const sessions = new Map<string, PiClient>();
    const client = registerPidashSession(
      sessions,
      { send() {} },
      {
        type: "register",
        sessionId: "sess-ctr",
        pid: 42,
        cwd: "/tmp/work",
        container: true,
        containerName: "pi-peer-demo-worker",
      },
      () => {},
    );
    assert.equal(client.session.container, true);
    assert.equal(client.session.containerName, "pi-peer-demo-worker");
  });

  it("forwards PI_PIDASH_HOST on HTTP health probe via registerPidash", async () => {
    const { healthHostHeader } = await runRegisterPidashProbe({ host: "localhost" });
    assert.ok(healthHostHeader.startsWith("localhost:"), `expected localhost host header, got ${healthHostHeader}`);
  });

  it("forwards PI_PIDASH_HOST on WebSocket upgrade via registerPidash", async () => {
    const { wsHostHeader } = await runRegisterPidashProbe({ host: "localhost" });
    assert.ok(wsHostHeader.startsWith("localhost:"), `expected localhost ws host header, got ${wsHostHeader}`);
  });

  it("forwards PI_COMS_CONTAINER_NAME in register payload via registerPidash", async () => {
    const { frame } = await runRegisterPidashProbe({ host: "127.0.0.1", containerName: "pi-peer-reg-test-12345678" });
    assert.equal(frame.container, true);
    assert.equal(frame.containerName, "pi-peer-reg-test-12345678");
  });
});

describe("PiDash container badges", () => {
  it("renders containerName badge in InfoBar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const sess: SessionInfo = {
      sessionId: "s1",
      pid: 100,
      cwd: "/tmp/work",
      branch: "main",
      model: "test-model",
      startedAt: "2026-11-28T00:00:00.000Z",
      lastActivity: 0,
      active: true,
      container: true,
      containerName: "pi-peer-demo-worker",
    };
    await act(async () => {
      root.render(createElement(InfoBar, {
        session: sess,
        model: sess.model,
        tokens: null,
        send: () => {},
        onMessage: () => () => {},
        activePanel: null,
        onOpenPanel: () => {},
        onCompact: () => {},
      }));
    });
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-container-badge");
    assert.ok(badge, "expected container badge in InfoBar");
    assert.match(badge.textContent, /pi-peer-demo-worker/);
  });

  it("renders container badge for containerized peers in ComsPanel", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((data: any) => void) | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as any;
    try {
      await act(async () => {
        root.render(createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (data: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }));
      });
      await act(async () => {
        handler?.({
          type: "coms-peers",
          self: { name: "main", project: "demo" },
          peers: [
            {
              name: "worker",
              purpose: "sandboxed",
              model: "m",
              busy: false,
              queueDepth: 0,
              contextUsedPct: 15,
              container: "pi-peer-demo-worker",
            },
          ],
        });
      });
      const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "coms-peer-container-badge");
      assert.ok(badge, "expected container badge in ComsPanel");
      assert.match(badge.textContent, /🐳 pi-peer-demo-worker/);
      assert.match(badge.getAttribute("title") ?? "", /^Podman sandbox: pi-peer-demo-worker/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders host icon badge for native host peers in ComsPanel", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((data: any) => void) | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as any;
    try {
      await act(async () => {
        root.render(createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (data: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }));
      });
      await act(async () => {
        handler?.({
          type: "coms-peers",
          self: { name: "main", project: "demo" },
          peers: [
            {
              name: "native-worker",
              purpose: "host peer",
              model: "m",
              busy: false,
              queueDepth: 0,
              contextUsedPct: 10,
            },
          ],
        });
      });
      const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "coms-peer-host-badge");
      assert.ok(badge, "expected host runtime badge in ComsPanel");
      assert.equal(badge.textContent.trim(), "💻");
      assert.equal(badge.getAttribute("title"), "Host process");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders whale badge with Podman sandbox title for containerized peer in SessionSidebar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const podPeer: SessionInfo = {
      sessionId: "s-pod",
      pid: 201,
      cwd: "/tmp/work",
      branch: "main",
      model: "test-model",
      startedAt: "2026-11-28T00:00:00.000Z",
      lastActivity: 0,
      active: true,
      supervisedPeer: true,
      comsName: "pod-peer",
      comsProject: "demo",
      container: true,
      containerName: "pi-peer-demo-pod-peer",
    };
    await act(async () => {
      root.render(createElement(SessionSidebar, {
        sessions: [podPeer],
        activeSessionId: "s-pod",
        connected: true,
        onSelect: () => {},
        collapsed: false,
        onToggle: () => {},
      }));
    });
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge");
    assert.ok(badge, "expected sandbox runtime badge in SessionSidebar");
    assert.equal(badge.textContent.trim(), "🐳");
    assert.equal(badge.getAttribute("title"), "Podman sandbox: pi-peer-demo-pod-peer");
  });

  it("renders host badge with Host process title for native supervised peer in SessionSidebar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const hostPeer: SessionInfo = {
      sessionId: "s-host-peer",
      pid: 202,
      cwd: "/tmp/work",
      branch: "main",
      model: "test-model",
      startedAt: "2026-11-28T00:00:00.000Z",
      lastActivity: 0,
      active: true,
      supervisedPeer: true,
      comsName: "host-peer",
      comsProject: "demo",
    };
    await act(async () => {
      root.render(createElement(SessionSidebar, {
        sessions: [hostPeer],
        activeSessionId: "s-host-peer",
        connected: true,
        onSelect: () => {},
        collapsed: false,
        onToggle: () => {},
      }));
    });
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge");
    assert.ok(badge, "expected host runtime badge in SessionSidebar");
    assert.equal(badge.textContent.trim(), "💻");
    assert.equal(badge.getAttribute("title"), "Host process");
  });

  it("omits host runtime badge for regular non-peer host session in SessionSidebar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const regularSession: SessionInfo = {
      sessionId: "s-main",
      pid: 203,
      cwd: "/tmp/work",
      branch: "main",
      model: "test-model",
      startedAt: "2026-11-28T00:00:00.000Z",
      lastActivity: 0,
      active: true,
    };
    await act(async () => {
      root.render(createElement(SessionSidebar, {
        sessions: [regularSession],
        activeSessionId: "s-main",
        connected: true,
        onSelect: () => {},
        collapsed: false,
        onToggle: () => {},
      }));
    });
    const badge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge");
    assert.equal(badge, undefined);
  });
});

describe("PiDash extension reconnect over PI_PIDASH_BRIDGE_SOCK (#1633)", () => {
  it("routes registerPidash through 127.0.0.1:$PI_PIDASH_PORT, skips auto-spawn, and reconnects after host rebind", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-bridge-ext-"));
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
      PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
      PI_PIDASH_BRIDGE_SOCK: process.env.PI_PIDASH_BRIDGE_SOCK,
      PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
    };

    const { startHostPidashBridge } = await import("../../../scripts/podman-peer-image.mjs");
    const net = await import("node:net");

    const startTarget = async (host: string, label: string) => {
      const server: Server = createServer((req, res) => {
        if (req.url === "/api/health") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", label }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      const wss = new WebSocketServer({ noServer: true });
      server.on("upgrade", (req, socket, head) => {
        if (req.url === "/ws/pi") {
          wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
        } else {
          socket.destroy();
        }
      });
      await new Promise<void>((resolve) => server.listen(0, host, resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      return {
        server,
        wss,
        port: addr.port,
        waitRegister: () =>
          new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`timed out waiting for register on ${label}`)), 4000);
            timer.unref();
            wss.once("connection", (ws) => {
              ws.on("message", (raw) => {
                const parsed = JSON.parse(raw.toString()) as Record<string, unknown>;
                if (parsed.type === "register") {
                  clearTimeout(timer);
                  resolve(parsed);
                }
              });
            });
          }),
        close: async () => {
          for (const c of wss.clients) {
            try { c.close(); } catch {}
          }
          await new Promise<void>((r) => wss.close(() => r()));
          await new Promise<void>((r) => server.close(() => r()));
        },
      };
    };

    const target1 = await startTarget("127.0.0.1", "host-1");
    let target2Host = "127.0.0.2";
    try {
      const probe = net.createServer();
      await new Promise<void>((res, rej) => {
        probe.once("error", rej);
        probe.listen(0, "127.0.0.2", () => probe.close(() => res()));
      });
    } catch {
      target2Host = "127.0.0.1";
    }
    const target2 = await startTarget(target2Host, "host-2");

    const hostSettingsPath = path.join(tmpDir, "host-settings.json");
    fs.writeFileSync(hostSettingsPath, JSON.stringify({ pidash_bind: "127.0.0.1", pidash_port: target1.port }));

    const bridge = await startHostPidashBridge(target1.port, {
      globalSettingsPath: hostSettingsPath,
      env: {},
    });
    const containerProxy = net.createServer((localSock) => {
      const uds = net.connect(bridge.socketPath);
      const done = () => {
        if (!localSock.destroyed) localSock.destroy();
        if (!uds.destroyed) uds.destroy();
      };
      localSock.on("error", done);
      uds.on("error", done);
      localSock.on("close", done);
      uds.on("close", done);
      localSock.pipe(uds);
      uds.pipe(localSock);
    });
    await new Promise<void>((r) => containerProxy.listen(0, "127.0.0.1", r));
    const proxyAddr = containerProxy.address();
    assert.ok(proxyAddr && typeof proxyAddr !== "string");

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const pi = {
      events: new EventEmitter(),
      on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      getFlag: () => undefined,
    } as unknown as ExtensionAPI;

    let spawnCalls = 0;
    try {
      // Container's local settings disagree on port/bind — PI_PIDASH_BRIDGE_SOCK must pin to 127.0.0.1:$PI_PIDASH_PORT.
      const containerGlobalSettings = path.join(tmpDir, "container-global.json");
      fs.writeFileSync(containerGlobalSettings, JSON.stringify({ pidash_bind: "192.0.2.99", pidash_port: 19999 }));
      setGlobalSettingsPath(containerGlobalSettings);
      clearSettingsCache();

      delete process.env.PI_SUBAGENT_CHILD;
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      process.env.PI_PIDASH_HOST = "127.0.0.1";
      process.env.PI_PIDASH_PORT = String(proxyAddr.port);
      process.env.PI_PIDASH_BRIDGE_SOCK = bridge.socketPath;
      process.env.PI_COMS_CONTAINER_NAME = "pi-peer-demo-bridge-12345678";

      registerPidash(pi, {
        reconnectPollIntervalMs: 100,
        spawnDaemonFn: () => { spawnCalls++; },
        fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
        fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
      });

      const reg1Promise = target1.waitRegister();
      const ctx = {
        mode: "rpc",
        hasUI: false,
        cwd: tmpDir,
        model: null,
        sessionManager: { getEntries: () => [], getSessionFile: () => "" },
      };
      for (const h of handlers.get("session_start") ?? []) h({ reason: "startup" }, ctx);

      const reg1 = await reg1Promise;
      assert.equal(reg1.containerName, "pi-peer-demo-bridge-12345678");
      assert.equal(spawnCalls, 0);

      // Rebind host PiDash to target2 (different bind & port) and close target1 — extension reconnects via bridge!
      const reg2Promise = target2.waitRegister();
      fs.writeFileSync(hostSettingsPath, JSON.stringify({ pidash_bind: target2Host, pidash_port: target2.port }));
      await target1.close();

      // Trigger immediate reconnect via tool_result (same mechanism as live peer turn)
      for (const h of handlers.get("tool_result") ?? []) h({}, ctx);
      const reg2 = await reg2Promise;
      assert.equal(reg2.containerName, "pi-peer-demo-bridge-12345678");
      assert.equal(spawnCalls, 0);

      for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setGlobalSettingsPath(null);
      clearSettingsCache();
      await new Promise<void>((r) => containerProxy.close(() => r()));
      bridge.close();
      await target1.close().catch(() => {});
      await target2.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never auto-spawns a local pidash daemon in TUI mode when PI_PIDASH_BRIDGE_SOCK is set", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-bridge-nospawn-"));
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
      PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
      PI_PIDASH_BRIDGE_SOCK: process.env.PI_PIDASH_BRIDGE_SOCK,
    };
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
    const pi = {
      events: new EventEmitter(),
      on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
      },
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      getFlag: () => undefined,
    } as unknown as ExtensionAPI;

    let spawnCalls = 0;
    try {
      setGlobalSettingsPath(path.join(tmpDir, "global.json"));
      clearSettingsCache();
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_COMS_SUPERVISED_PEER;
      process.env.PI_PIDASH_HOST = "127.0.0.1";
      process.env.PI_PIDASH_PORT = "19190";
      process.env.PI_PIDASH_BRIDGE_SOCK = "/opt/pidash-bridge/bridge.sock";

      registerPidash(pi, {
        probeHealthFn: async () => false,
        spawnDaemonFn: () => { spawnCalls++; },
        fetchGitStatus: async () => ({ branch: "main", dirty: false, changes: 0 }),
        fetchWorktreeSummary: async () => ({ worktreeCount: 0, worktreeDirtyCount: 0, inLinkedWorktree: false }),
      });

      const ctx = {
        mode: "tui",
        hasUI: true,
        cwd: tmpDir,
        model: null,
        ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c: string, s: string) => s } },
        sessionManager: { getEntries: () => [], getSessionFile: () => "" },
      };
      for (const h of handlers.get("session_start") ?? []) h({ reason: "startup" }, ctx);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(spawnCalls, 0);
      for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      setGlobalSettingsPath(null);
      clearSettingsCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
