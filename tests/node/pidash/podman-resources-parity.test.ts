import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { collectPeers, collectSettings } from "../../../scripts/pidash-api.ts";
import { buildSettingsPayload } from "../../../extensions/pidash/browser-ops.ts";
import {
  clearSettingsCache,
  resetHostResourcesCacheForTests,
  setGlobalSettingsPath,
  setHostResourcesForTests,
} from "../../../extensions/orchestrator/project-settings.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let ComsPanel: any;
let SettingsPanel: any;

before(async () => {
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true },
    appType: "custom",
  });
  ({ ComsPanel } = await vite.ssrLoadModule("/src/components/ComsPanel.tsx"));
  ({ SettingsPanel } = await vite.ssrLoadModule("/src/components/SettingsPanel.tsx"));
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
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  setGlobalSettingsPath(null);
  resetHostResourcesCacheForTests();
  clearSettingsCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PiDash /api/peers & /api/settings resource parity (#1562)", () => {
  let comsDir: string;
  let globalDir: string;
  let repoDir: string;

  beforeEach(() => {
    comsDir = makeTempDir("pidash-api-coms-");
    globalDir = makeTempDir("pidash-api-global-");
    repoDir = makeTempDir("pidash-api-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
    clearSettingsCache();
  });

  it("exposes peer resources, activeSupervisedPeers, maxConcurrentPeers on collectPeers", () => {
    fs.writeFileSync(
      path.join(globalDir, "pi-config-settings.json"),
      JSON.stringify({ coms_max_concurrent_peers: 7 }),
    );
    clearSettingsCache();

    const nowIso = new Date().toISOString();
    const agentsDir = path.join(comsDir, "projects", "demo", "agents");
    const socketsDir = path.join(comsDir, "sockets");
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(socketsDir, { recursive: true });
    fs.mkdirSync(peersDir, { recursive: true });

    const podSock = path.join(socketsDir, "pod.sock");
    const tuiSock = path.join(socketsDir, "tui.sock");
    fs.writeFileSync(podSock, "");
    fs.writeFileSync(tuiSock, "");

    fs.writeFileSync(
      path.join(agentsDir, "pod.json"),
      JSON.stringify({
        coms_session_id: "s-pod",
        name: "pod-peer",
        purpose: "build",
        model: "m",
        color: "#fff",
        pid: 1,
        endpoint: podSock,
        cwd: repoDir,
        started_at: nowIso,
        heartbeat_at: nowIso,
        container: "pi-peer-demo-pod-peer-12345678",
        host_pid: process.pid,
      }),
    );
    fs.writeFileSync(
      path.join(agentsDir, "tui.json"),
      JSON.stringify({
        coms_session_id: "s-tui",
        name: "user-session",
        purpose: "",
        model: "m",
        color: "#fff",
        pid: process.pid,
        endpoint: tuiSock,
        cwd: repoDir,
        started_at: nowIso,
        heartbeat_at: nowIso,
        origin: "auto",
      }),
    );
    fs.writeFileSync(
      path.join(peersDir, "pod-peer@demo.json"),
      JSON.stringify({
        cname: "pod-peer",
        project: "demo",
        pid: process.pid,
        childPid: process.pid,
        sandbox: "podman",
        container: "pi-peer-demo-pod-peer-12345678",
        resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
        startedAt: nowIso,
      }),
    );

    const res = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: repoDir,
      },
      "demo",
      repoDir,
    );

    assert.equal(res.total, 2);
    assert.equal(res.activeSupervisedPeers, 1);
    assert.equal(res.maxConcurrentPeers, 7);
    const podPeer = res.peers.find((p) => p.name === "pod-peer");
    const tuiPeer = res.peers.find((p) => p.name === "user-session");
    assert.deepEqual(podPeer?.resources, { cpus: 8, memory: "16g", pidsLimit: 1024 });
    assert.equal(tuiPeer?.resources, null);
  });

  it("excludes reused non-supervisor PIDs from activeSupervisedPeers on collectPeers", () => {
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    // Write a stale non-retired record pointing to process.pid (tsx, NOT coms-peer-supervisor.mjs)
    // with no matching live registry row.
    fs.writeFileSync(
      path.join(peersDir, "stale-reused@demo.json"),
      JSON.stringify({
        cname: "stale-reused",
        project: "demo",
        pid: process.pid,
        childPid: 999998,
        startedAt: new Date().toISOString(),
      }),
    );

    const res = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: repoDir,
      },
      "demo",
      repoDir,
    );

    assert.equal(res.activeSupervisedPeers, 0);
  });

  it("includes cached hostResources on collectSettings", () => {
    setHostResourcesForTests({ cpus: 22, totalMemoryGb: 62 });
    const res = collectSettings(repoDir, "Coms", null);
    assert.deepEqual(res.hostResources, { cpus: 22, totalMemoryGb: 62 });
  });

  it("includes cached hostResources on buildSettingsPayload", () => {
    setHostResourcesForTests({ cpus: 16, totalMemoryGb: 32 });
    const payload = buildSettingsPayload(repoDir, "global");
    assert.deepEqual(payload.hostResources, { cpus: 16, totalMemoryGb: 32 });
  });
});

describe("PiDash ComsPanel & SettingsPanel resource UI parity (#1562)", () => {
  it("renders supervised peer cap badge in ComsPanel header", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }),
      );
    });
    await act(async () => {
      handler?.({
        type: "coms-peers",
        scope: "project",
        ownProject: "demo",
        self: { name: "main", project: "demo" },
        activeSupervisedPeers: 5,
        maxConcurrentPeers: 5,
        peers: [],
        allPeers: [],
      });
    });
    const cap = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-panel-supervised-cap",
    );
    assert.ok(cap, "expected supervised cap badge");
    assert.equal(cap.textContent.trim(), "cap 5/5");
  });

  it("renders per-peer Podman resources detail in ComsPanel", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }),
      );
    });
    await act(async () => {
      handler?.({
        type: "coms-peers",
        scope: "project",
        ownProject: "demo",
        self: { name: "main", project: "demo" },
        activeSupervisedPeers: 1,
        maxConcurrentPeers: 5,
        allPeers: [
          {
            name: "pod-worker",
            project: "demo",
            purpose: "tests",
            model: "m",
            cwd: "/tmp/ws",
            busy: false,
            queueDepth: 0,
            contextUsedPct: 10,
            supervised: true,
            container: "pi-peer-demo-pod-worker-12345678",
            resources: { cpus: 8, memory: "16g", pidsLimit: 1024 },
          },
        ],
      });
    });
    const resSpan = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-peer-resources",
    );
    assert.ok(resSpan, "expected peer resources detail");
    assert.match(resSpan.textContent, /8c \/ 16g \/ 1024p/);
    const badge = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-peer-container-badge",
    );
    assert.match(badge?.getAttribute("title") ?? "", /8 CPUs · 16g RAM · 1024 PIDs/);
  });

  it("renders active provider/model and requested-model mismatch in ComsPanel (#1770)", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }),
      );
    });
    await act(async () => {
      handler?.({
        type: "coms-peers",
        scope: "project",
        ownProject: "demo",
        self: { name: "main", project: "demo" },
        activeSupervisedPeers: 1,
        maxConcurrentPeers: 5,
        allPeers: [
          {
            name: "carbon-peer",
            project: "demo",
            purpose: "bench",
            provider: "google",
            model: "gemini-4-neon",
            requestedProvider: "google",
            requestedModel: "gemini-4-carbon",
            cwd: "/tmp/ws",
            busy: false,
            queueDepth: 0,
            contextUsedPct: 12,
            supervised: true,
          },
        ],
      });
    });
    const modelSpan = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-peer-model",
    );
    assert.equal(modelSpan?.textContent, "google/gemini-4-neon");
    const reqSpan = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-peer-requested-model",
    );
    assert.ok(reqSpan, "expected requested model mismatch badge");
    assert.match(reqSpan.textContent, /req: google\/gemini-4-carbon/);
  });

  it("renders host hardware hint in SettingsPanel when viewing Coms category", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          cwd: "/tmp/repo",
        }),
      );
    });
    await act(async () => {
      handler?.({
        type: "settings-data",
        scope: "project",
        hostResources: { cpus: 22, totalMemoryGb: 62 },
        keys: [
          {
            key: "coms_peer_sandbox_cpus",
            description: "CPU limit",
            type: "int",
            default: 4,
            group: "Coms",
            globalOnly: true,
            stored: undefined,
            effective: 4,
            source: "D",
          },
        ],
      });
    });
    const hint = elements(container, "div").find(
      (el) => el.getAttribute("data-testid") === "settings-host-resources-hint",
    );
    assert.ok(hint, "expected host resources hint in SettingsPanel");
    assert.equal(hint.textContent.trim(), "Host: 22 CPUs · 62 GiB RAM");
  });

  it("hides host hardware hint in SettingsPanel on non-Coms categories", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          cwd: "/tmp/repo",
        }),
      );
    });
    await act(async () => {
      handler?.({
        type: "settings-data",
        scope: "project",
        hostResources: { cpus: 22, totalMemoryGb: 62 },
        keys: [
          {
            key: "dco",
            description: "DCO signoff",
            type: "bool",
            default: false,
            group: "Git",
            stored: undefined,
            effective: false,
            source: "D",
          },
        ],
      });
    });
    const hint = elements(container, "div").find(
      (el) => el.getAttribute("data-testid") === "settings-host-resources-hint",
    );
    assert.equal(hint, undefined);
  });

  it("exposes sanitized spawnWaiters and waitingForSlot on collectPeers (#1832)", () => {
    const comsDir = makeTempDir("pidash-waiters-coms-");
    const repoDir = makeTempDir("pidash-waiters-repo-");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    const peersDir = path.join(comsDir, "peers");
    fs.mkdirSync(peersDir, { recursive: true });
    const liveWaiterPath = path.join(peersDir, ".waiter-live.waiter");
    const deadWaiterPath = path.join(peersDir, ".waiter-dead.waiter");
    fs.writeFileSync(
      liveWaiterPath,
      JSON.stringify({ token: "live", ownerPid: process.pid, createdAt: new Date().toISOString() }),
    );
    fs.writeFileSync(
      deadWaiterPath,
      JSON.stringify({ token: "dead", ownerPid: 999_999_999, createdAt: new Date().toISOString() }),
    );

    const snap = collectPeers(
      {
        getPort: () => 19190,
        getPiClients: () => new Map(),
        getBrowserCount: () => 0,
        getAsyncAgents: () => [],
        comsDir,
        defaultCwd: repoDir,
      },
      null,
      repoDir,
    );
    assert.equal(snap.spawnWaiters, 1);
    assert.equal(snap.waitingForSlot, true);
    // Read-only /api/peers must never prune files on disk
    assert.equal(fs.existsSync(deadWaiterPath), true);
  });

  it("renders waiting badge in ComsPanel when spawnWaiters is positive (#1832)", async () => {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    let handler: ((ev: any) => void) | null = null;
    await act(async () => {
      root.render(
        createElement(ComsPanel, {
          sendCmd: () => {},
          onMessage: (fn: (ev: any) => void) => {
            handler = fn;
            return () => {};
          },
          notify: () => {},
          sessions: [],
        }),
      );
    });

    await act(async () => {
      handler?.({
        type: "coms-peers",
        scope: "all",
        ownProject: "demo",
        activeSupervisedPeers: 1,
        maxConcurrentPeers: 1,
        spawnWaiters: 2,
        waitingForSlot: true,
        peers: [],
        allPeers: [],
      });
    });

    const badge = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-panel-spawn-waiters",
    );
    assert.ok(badge, "expected spawn waiters badge in ComsPanel");
    assert.equal(badge.textContent.trim(), "2 waiting");

    await act(async () => {
      handler?.({
        type: "coms-peers",
        scope: "all",
        ownProject: "demo",
        activeSupervisedPeers: 0,
        maxConcurrentPeers: 1,
        spawnWaiters: 0,
        waitingForSlot: false,
        peers: [],
        allPeers: [],
      });
    });

    const cleared = elements(container, "span").find(
      (el) => el.getAttribute("data-testid") === "coms-panel-spawn-waiters",
    );
    assert.equal(cleared, undefined);
  });
});
