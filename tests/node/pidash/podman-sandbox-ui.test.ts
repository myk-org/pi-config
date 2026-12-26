import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { builtinModules } from "node:module";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import ts from "typescript";
import { WebSocketServer } from "ws";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { isLocalDaemonHost, registerPidash, resolvePidashHost } from "../../../extensions/pidash/pidash.ts";
import { resolvePidiffHost, resolvePidiffPortOverride } from "../../../extensions/pidiff/pidiff.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { registerPidashSession, type PiClient } from "../../../scripts/pidash-session-state.ts";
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
    server: { middlewareMode: true, hmr: false },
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
  it("resolves PiDash host, loopback auto-spawn eligibility, and PiDiff host/port overrides", () => {
    assert.equal(resolvePidashHost({}), "127.0.0.1");
    assert.equal(resolvePidashHost({ PI_PIDASH_HOST: "host.containers.internal" }), "host.containers.internal");
    assert.equal(isLocalDaemonHost("localhost"), true);
    assert.equal(isLocalDaemonHost("127.0.0.1"), true);
    assert.equal(isLocalDaemonHost("::1"), true);
    assert.equal(isLocalDaemonHost("127.0.0.2"), true);
    assert.equal(isLocalDaemonHost("127.255.255.254"), true);
    assert.equal(isLocalDaemonHost("127.256.0.1"), false);
    assert.equal(isLocalDaemonHost("192.168.1.10"), false);
    assert.equal(isLocalDaemonHost("host.containers.internal"), false);

    assert.equal(resolvePidiffHost({}), "127.0.0.1");
    assert.equal(resolvePidiffHost({ PI_PIDIFF_HOST: "host.containers.internal" }), "host.containers.internal");
    assert.equal(resolvePidiffPortOverride({ PI_PIDIFF_PORT: "19290" }), 19290);
    assert.equal(resolvePidiffPortOverride({ PI_PIDIFF_PORT: "0" }), null);
    assert.equal(resolvePidiffPortOverride({}), null);
  });
});

describe("Standalone daemon zero-TUI runtime import boundary", () => {
  function collectTransitiveRuntimeImports(entryFile: string): string[] {
    const visited = new Set<string>();
    const externalPackages = new Set<string>();
    const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
    const queue = [path.resolve(entryFile)];

    while (queue.length > 0) {
      const current = queue.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);
      if (!fs.existsSync(current)) continue;
      const sf = ts.createSourceFile(current, fs.readFileSync(current, "utf8"), ts.ScriptTarget.Latest, true);
      const specs: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const c = node.importClause;
          const allTypeOnly =
            c?.isTypeOnly ||
            (c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length > 0 && c.namedBindings.elements.every((e) => e.isTypeOnly));
          if (!allTypeOnly) specs.push(node.moduleSpecifier.text);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          const allTypeOnly =
            node.isTypeOnly ||
            (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0 && node.exportClause.elements.every((e) => e.isTypeOnly));
          if (!allTypeOnly) specs.push(node.moduleSpecifier.text);
        } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
          if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) {
            specs.push(node.arguments[0].text);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);

      for (const spec of specs) {
        if (spec.startsWith("node:") || builtins.has(spec)) continue;
        if (!spec.startsWith(".")) {
          externalPackages.add(spec);
          continue;
        }
        const base = path.resolve(path.dirname(current), spec);
        const candidates = [
          base,
          base.replace(/\.js$/, ".ts"),
          base.replace(/\.js$/, ".mjs"),
          `${base}.ts`,
          `${base}.js`,
          `${base}.mjs`,
          path.join(base, "index.ts"),
        ];
        const resolved = candidates.find((c) => fs.existsSync(c) && fs.statSync(c).isFile());
        if (resolved) queue.push(resolved);
      }
    }
    return [...externalPackages].sort();
  }

  it("keeps standalone daemon entrypoints and coms-registry free of disallowed transitive runtime imports", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const entry of [
      "scripts/pidash-server.ts",
      "scripts/pidiff-server.ts",
      "scripts/pidiff-git-diff.ts",
      "extensions/coms/coms-registry.ts",
    ]) {
      const externals = collectTransitiveRuntimeImports(entry);
      assert.equal(externals.some((pkgName) => pkgName.startsWith("@earendil-works/")), false, `${entry}: unexpected @earendil-works import: ${externals.join(", ")}`);
      if (entry === "scripts/pidash-server.ts") {
        assert.equal(externals.includes("typebox"), false, `${entry}: unexpected typebox import`);
        for (const ext of externals) {
          const pkgName = ext.startsWith("@") ? ext.split("/").slice(0, 2).join("/") : ext.split("/")[0];
          assert.ok(pkg.dependencies?.[pkgName], `${entry}: ${pkgName} missing from package.json dependencies`);
        }
      }
    }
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
      if (req.url === "/ws/peer") {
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
          const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
          const parsed =
            outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object"
              ? (outer.payload as Record<string, unknown>)
              : outer;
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

  it("forwards PI_PIDASH_HOST and PI_COMS_CONTAINER_NAME across health probe, WS upgrade, and register payload", async () => {
    const { healthHostHeader, wsHostHeader, frame } = await runRegisterPidashProbe({
      host: "localhost",
      containerName: "pi-peer-reg-test-12345678",
    });
    assert.ok(healthHostHeader.startsWith("localhost:"), `expected localhost host header, got ${healthHostHeader}`);
    assert.ok(wsHostHeader.startsWith("localhost:"), `expected localhost ws host header, got ${wsHostHeader}`);
    assert.equal(frame.container, true);
    assert.equal(frame.containerName, "pi-peer-reg-test-12345678");
  });
});

describe("PiDash container badges", () => {
  it("renders container badge in InfoBar and distinguishes containerized vs native host peers in ComsPanel", async () => {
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
    const infoBadge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "pidash-container-badge");
    assert.ok(infoBadge);
    assert.match(infoBadge.textContent, /pi-peer-demo-worker/);

    let handler: ((data: any) => void) | null = null;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as any;
    try {
      await act(async () => {
        root.render(createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (data: any) => void) => { handler = fn; return () => {}; },
          notify: () => {},
          sessions: [],
        }));
      });
      await act(async () => {
        handler?.({
          type: "coms-peers",
          self: { name: "main", project: "demo" },
          peers: [
            { name: "worker", purpose: "sandboxed", model: "m", busy: false, queueDepth: 0, contextUsedPct: 15, container: "pi-peer-demo-worker" },
            { name: "native-worker", purpose: "host peer", model: "m", busy: false, queueDepth: 0, contextUsedPct: 10 },
          ],
        });
      });
      const ctrBadge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "coms-peer-container-badge");
      assert.ok(ctrBadge && /🐳 pi-peer-demo-worker/.test(ctrBadge.textContent));
      const hostBadge = elements(container, "span").find((el) => el.getAttribute("data-testid") === "coms-peer-host-badge");
      assert.ok(hostBadge && hostBadge.textContent.trim() === "💻");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("renders sandbox/host badges for supervised peers and omits them for regular sessions in SessionSidebar", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const base = { cwd: "/tmp/work", branch: "main", model: "test-model", startedAt: "2026-11-28T00:00:00.000Z", lastActivity: 0, active: true };
    await act(async () => {
      root.render(createElement(SessionSidebar, {
        sessions: [
          { ...base, sessionId: "s-pod", pid: 201, supervisedPeer: true, comsName: "pod-peer", comsProject: "demo", container: true, containerName: "pi-peer-demo-pod-peer" },
          { ...base, sessionId: "s-host", pid: 202, supervisedPeer: true, comsName: "host-peer", comsProject: "demo" },
          { ...base, sessionId: "s-main", pid: 203 },
        ],
        activeSessionId: "s-main",
        connected: true,
        onSelect: () => {},
        collapsed: false,
        onToggle: () => {},
      }));
    });
    const badges = elements(container, "span").filter((el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge");
    assert.equal(badges.length, 2);
    assert.ok(badges.some((b) => b.textContent.trim() === "🐳" && b.getAttribute("title") === "Podman sandbox: pi-peer-demo-pod-peer"));
    assert.ok(badges.some((b) => b.textContent.trim() === "💻" && b.getAttribute("title") === "Host process"));
  });
});

describe("PiDash extension reconnect over pi-ws-server /ws/peer (#1893)", () => {
  async function startMockWsPeerServer(port: number, label: string) {
    const server: Server = createServer((req, res) => {
      if (req.url === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", service: "pi-ws-server", label }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      if (req.url === "/ws/peer") {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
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
              const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
              const parsed =
                outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object"
                  ? (outer.payload as Record<string, unknown>)
                  : outer;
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
  }

  function createSupervisedPiHarness(tmpDir: string, hubPort: number) {
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
      PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
      PI_PIDASH_BRIDGE_SOCK: process.env.PI_PIDASH_BRIDGE_SOCK,
      PI_WS_HOST: process.env.PI_WS_HOST,
      PI_WS_PORT: process.env.PI_WS_PORT,
      PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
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

    const containerGlobalSettings = path.join(tmpDir, "container-global.json");
    fs.writeFileSync(containerGlobalSettings, JSON.stringify({ pi_ws_bind: "192.0.2.99", pidash_port: 19999 }));
    setGlobalSettingsPath(containerGlobalSettings);
    clearSettingsCache();

    delete process.env.PI_SUBAGENT_CHILD;
    process.env.PI_COMS_SUPERVISED_PEER = "1";
    process.env.PI_WS_HOST = "127.0.0.1";
    process.env.PI_WS_PORT = String(hubPort);
    process.env.PI_COMS_CONTAINER_NAME = "pi-peer-demo-bridge-12345678";

    let spawnCalls = 0;
    registerPidash(pi, {
      reconnectPollIntervalMs: 100,
      spawnDaemonFn: () => { spawnCalls++; },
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

    return {
      ctx,
      emit: (name: string, ev: unknown) => {
        for (const h of handlers.get(name) ?? []) h(ev, ctx);
      },
      getSpawnCalls: () => spawnCalls,
      restore: () => {
        for (const h of handlers.get("session_shutdown") ?? []) h({}, ctx);
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        setGlobalSettingsPath(null);
        clearSettingsCache();
      },
    };
  }

  it("routes registerPidash through pi-ws-server /ws/peer without auto-spawning pidash", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-ws-ext-"));
    const target = await startMockWsPeerServer(0, "hub-1");
    const harness = createSupervisedPiHarness(tmpDir, target.port);
    try {
      const regPromise = target.waitRegister();
      harness.emit("session_start", { reason: "startup" });
      const reg = await regPromise;
      assert.equal(reg.containerName, "pi-peer-demo-bridge-12345678");
      assert.equal(harness.getSpawnCalls(), 0);
    } finally {
      harness.restore();
      await target.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reconnects registerPidash over /ws/peer after pi-ws-server restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-ws-reconnect-"));
    const target1 = await startMockWsPeerServer(0, "hub-1");
    const hubPort = target1.port;
    let target2: Awaited<ReturnType<typeof startMockWsPeerServer>> | null = null;
    const harness = createSupervisedPiHarness(tmpDir, hubPort);
    try {
      const reg1Promise = target1.waitRegister();
      harness.emit("session_start", { reason: "startup" });
      await reg1Promise;

      await target1.close();
      target2 = await startMockWsPeerServer(hubPort, "hub-2");
      const reg2Promise = target2.waitRegister();
      harness.emit("tool_result", {});
      const reg2 = await reg2Promise;
      assert.equal(reg2.containerName, "pi-peer-demo-bridge-12345678");
      assert.equal(harness.getSpawnCalls(), 0);
    } finally {
      harness.restore();
      await target1.close().catch(() => {});
      await target2?.close().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("never auto-spawns a local pidash daemon in TUI mode when PI_COMS_CONTAINER_NAME is set", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pidash-container-nospawn-"));
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
      PI_PIDASH_PORT: process.env.PI_PIDASH_PORT,
      PI_COMS_CONTAINER_NAME: process.env.PI_COMS_CONTAINER_NAME,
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
      process.env.PI_COMS_CONTAINER_NAME = "pi-peer-demo-worker-12345678";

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
