/**
 * #1527 / #1653 — Tests for parent-nested supervised COMS peers, project-group peer fallback,
 * peer async-agent nesting, disconnect metadata preservation, comsName display priority,
 * auto-expand on selection, and parentSessionId propagation.
 */
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import * as rootReact from "react";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import type { Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import {
  deriveComsProjectFromCwd,
  flattenSidebarSessions,
  partitionSidebarSessions,
  sessionRowDisplayLabel,
} from "../../../extensions/pidash/pidash-ui/src/lib/pidash-ux-helpers.ts";
import { mergeSessionUpdate } from "../../../extensions/pidash/pidash-ui/src/hooks/useSessions.ts";
import { registerPidash } from "../../../extensions/pidash/pidash.ts";
import { setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import {
  buildSessionUpdatedBroadcast,
  disconnectPidashSession,
  registerPidashSession,
  type PiClient,
} from "../../../scripts/pidash-session-state.ts";
import { collectPeers, createPidashApiRouter } from "../../../scripts/pidash-api.ts";
import { buildPodmanRunArgs } from "../../../scripts/podman-peer-image.mjs";
import type { SessionInfo } from "../../../extensions/shared/types.ts";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

let vite: ViteDevServer;
let createRoot: (container: Element) => Root;
let SessionSidebar: any;

before(async () => {
  installReactDomShim();
  ({ createRoot } = await import("../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js"));
  vite = await createViteServer({
    root: path.resolve("extensions/pidash/pidash-ui"),
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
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
const originalLocalStorage = globalThis.localStorage;

afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
  if (originalLocalStorage === undefined) delete (globalThis as any).localStorage;
  else Object.defineProperty(globalThis, "localStorage", { value: originalLocalStorage, configurable: true, writable: true });
});

function installMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const storage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() { return map.size; },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return map;
}

function makeSession(sessionId: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
  return {
    sessionId,
    pid: 1000,
    cwd: "/home/dev/git/pi-config",
    branch: "main",
    model: "Gemini 4 Neon",
    startedAt: new Date().toISOString(),
    lastActivity: Date.now(),
    active: true,
    activity: "idle",
    ...overrides,
  };
}

const EMPTY_IDS = new Set<string>();

describe("sidebar peer nesting helpers (#1527)", () => {
  it("derives comsProject slug, nests active/disconnected peers under parent, and falls back to owning project folder", () => {
    assert.equal(deriveComsProjectFromCwd("/home/myakove/git/pi-config/"), "home__myakove__git__pi-config");

    const parent = makeSession("100:/home/dev/git/pi-config", { cwd: "/home/dev/git/pi-config", comsProject: "home__dev__git__pi-config" });
    const child = makeSession("200:/home/dev/git/pi-config/.worktrees/wt-1", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-child",
      supervisedPeer: true,
      parentSessionId: parent.sessionId,
      active: false,
    });
    const podmanFallback = makeSession("400:/home/dev/.pi/sandboxes/pi-peer-1527/workspace", {
      cwd: "/home/dev/.pi/sandboxes/pi-peer-1527/workspace",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-fallback",
      supervisedPeer: true,
      parentSessionId: "999:/exited",
    });

    const parts = partitionSidebarSessions([parent, child, podmanFallback], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.deepEqual(parts.groups.map((g) => g.name), ["pi-config"]);
    assert.deepEqual(parts.groups[0].nodes[0].children.map((c) => c.sessionId), [child.sessionId]);
    assert.deepEqual(parts.groups[0].projectPeers.map((p) => p.sessionId), [podmanFallback.sessionId]);
  });

  it("derives parent-absent peer groups from comsProject, projectRoot, or cwd basename without merging foreign namespaces", () => {
    const parentInA = makeSession("s-a", { cwd: "/home/dev/git/project-a", comsProject: "namespace-b" });
    const crossPeer = makeSession("s-cross", {
      cwd: "/home/dev/.pi/sandboxes/sb-b/workspace",
      comsProject: "namespace-b",
      comsName: "peer-b",
      supervisedPeer: true,
      parentSessionId: parentInA.sessionId,
    });
    const rootPeer = makeSession("s-root", {
      cwd: "/home/dev/.pi/sandboxes/sb-r/workspace",
      projectRoot: "/home/dev/git/other-repo",
      comsName: "peer-root",
      supervisedPeer: true,
    });
    const barePeer = makeSession("s-bare", {
      cwd: "/home/dev/git/solo-repo/.worktrees/wt-1",
      comsName: "peer-bare",
      supervisedPeer: true,
    });

    const parts = partitionSidebarSessions([parentInA, crossPeer, rootPeer, barePeer], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.deepEqual(parts.groups.map((g) => g.name), ["namespace-b", "other-repo", "project-a", "solo-repo"]);
    assert.deepEqual(parts.groups.find((g) => g.name === "project-a")?.nodes[0].children, []);
    assert.deepEqual(parts.groups.find((g) => g.name === "namespace-b")?.projectPeers.map((s) => s.sessionId), ["s-cross"]);
    assert.equal(parts.groups.find((g) => g.name === "other-repo")?.id, "/home/dev/git/other-repo");
    assert.deepEqual(parts.groups.find((g) => g.name === "solo-repo")?.projectPeers.map((s) => s.sessionId), ["s-bare"]);
  });

  it("keeps peers in local project when owner is pinned/archived, disambiguates duplicate basenames, and flattens without duplicates", () => {
    const pinnedOwner = makeSession("s-pin", { cwd: "/home/dev/git/pi-config", comsProject: "home__dev__git__pi-config" });
    const archivedOwner = makeSession("s-arch", { cwd: "/home/dev/git/old", comsProject: "home__dev__git__old" });
    const localPeer = makeSession("s-local-peer", {
      cwd: "/home/dev/.pi/sandboxes/sb-1/workspace",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-local",
      supervisedPeer: true,
      parentSessionId: "s-pin",
    });
    const parts1 = partitionSidebarSessions([archivedOwner, localPeer, pinnedOwner], {
      pinnedIds: new Set(["s-pin"]),
      archivedIds: new Set(["s-arch"]),
    });
    assert.deepEqual(flattenSidebarSessions(parts1).map((s) => s.sessionId), ["s-pin", "s-local-peer", "s-arch"]);

    const peerA = makeSession("s-a", { cwd: "/sb/a/workspace", projectRoot: "/work/a/app", comsProject: "app", comsName: "a", supervisedPeer: true });
    const peerB = makeSession("s-b", { cwd: "/sb/b/workspace", projectRoot: "/work/b/app", comsProject: "app", comsName: "b", supervisedPeer: true });
    const parts2 = partitionSidebarSessions([peerA, peerB], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.deepEqual(parts2.groups.map((g) => g.id), ["/work/a/app", "/work/b/app"]);

    assert.equal(sessionRowDisplayLabel({ name: "Gemini 4 Neon", model: "Gemini 4 Neon", comsName: "peer-1", supervisedPeer: true }), "peer-1");
    assert.equal(sessionRowDisplayLabel({ name: undefined, model: "Gemini 4 Neon", comsName: "peer-1", supervisedPeer: true }), "peer-1");
  });

  it("places direct remote main Pi session in top-level group nodes", () => {
    const remoteMain = makeSession("s-remote-main", {
      cwd: "/srv/workspace/pi-config",
      name: "Remote Main",
      remote: true,
      machine: "mediaserver",
      container: false,
    });

    const parts = partitionSidebarSessions([remoteMain], { pinnedIds: EMPTY_IDS, archivedIds: EMPTY_IDS });
    assert.equal(parts.groups.length, 1);
    assert.equal(parts.groups[0].name, "pi-config");
    assert.deepEqual(parts.groups[0].nodes.map((n) => n.session.sessionId), ["s-remote-main"]);
    assert.deepEqual(parts.groups[0].projectPeers, []);
  });
});

describe("SessionSidebar component hierarchy (#1527)", () => {
  async function renderSidebar(props: Record<string, unknown>) {
    const { container } = installReactDomShim();
    const root = createRoot(container);
    mounted.push(root);
    const render = async (nextProps: Record<string, unknown>) => {
      await act(async () => root.render(createElement(SessionSidebar, {
        activeSessionId: null,
        connected: true,
        onSelect: () => {},
        collapsed: false,
        onToggle: () => {},
        pinnedSessionIds: EMPTY_IDS,
        archivedSessionIds: EMPTY_IDS,
        ...nextProps,
      })));
    };
    await render(props);
    return { container, render };
  }

  it("omits separate Coms section, nests peers and depth-2 subagents, renders comsName across buckets, and preserves double-underscore labels", async () => {
    installMockStorage({ "pidash-coms-section-open": "true" });
    const parent = makeSession("s-parent", { cwd: "/work/alice__team/app", comsProject: "work__alice__team__app", name: "Main" });
    const otherApp = makeSession("s-bob", { cwd: "/work/bob__team/app", name: "Bob" });
    const nestedPeer = makeSession("s-nested", {
      cwd: "/work/alice__team/app/.worktrees/wt-1",
      comsProject: "work__alice__team__app",
      comsName: "peer-nested",
      model: "Gemini 4 Neon",
      name: "Gemini 4 Neon",
      supervisedPeer: true,
      parentSessionId: "s-parent",
    });
    const remotePeer = makeSession("s-remote", {
      cwd: "/sb/remote/workspace",
      comsProject: "other-proj",
      comsName: "peer-remote",
      supervisedPeer: true,
    });
    const peerSubagent = makeSession("s-sub", {
      cwd: "/sb/remote/workspace",
      subagentChild: true,
      subagentAgent: "ts-expert",
      subagentName: "Peer Subagent",
      parentSessionId: "s-remote",
    });

    const { container } = await renderSidebar({ sessions: [parent, otherApp, nestedPeer, remotePeer, peerSubagent] });
    assert.equal(elements(container, "div").find((el) => el.getAttribute("data-section") === "coms"), undefined);
    assert.equal((container.textContent ?? "").includes("unattached"), false);
    assert.equal(elements(container, "div").find((el) => el.getAttribute("data-session-id") === "s-nested")?.getAttribute("data-nested-under"), "s-parent");
    const subRow = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "s-sub");
    assert.equal(subRow?.getAttribute("data-nested-under"), "s-remote");
    assert.equal(subRow?.getAttribute("data-nest-depth"), "2");
    assert.match(container.textContent ?? "", /peer-nested/);
    assert.match(container.textContent ?? "", /\(alice__team\)/);
    assert.match(container.textContent ?? "", /\(bob__team\)/);
  });

  it("toggles parent/project-peer collapse with badges, auto-expands on selection, and prunes stale persisted keys", async () => {
    const storage = installMockStorage({
      "pidash-collapsed-projects-v2": JSON.stringify(["dir:other-proj", "peers:session:stale-parent"]),
    });
    const parent = makeSession("s-parent", { cwd: "/home/dev/git/pi-config", comsProject: "home__dev__git__pi-config", name: "Main" });
    const child = makeSession("s-child", {
      cwd: "/home/dev/git/pi-config/.worktrees/wt-1",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-child",
      supervisedPeer: true,
      parentSessionId: "s-parent",
    });
    const fallbackBusy = makeSession("s-fb", {
      cwd: "/sb/1/workspace",
      comsProject: "home__dev__git__pi-config",
      comsName: "peer-fb",
      supervisedPeer: true,
      runningAsyncAgents: 1,
      activity: "waiting_for_input",
    });
    const remotePeer = makeSession("s-remote", { cwd: "/sb/r/workspace", comsProject: "other-proj", comsName: "peer-remote", supervisedPeer: true });

    const { container, render } = await renderSidebar({ sessions: [parent, child, fallbackBusy, remotePeer] });
    // Stale parent key pruned
    assert.equal(JSON.parse(storage.get("pidash-collapsed-projects-v2") ?? "[]").includes("peers:session:stale-parent"), false);
    assert.equal((container.textContent ?? "").includes("peer-remote"), false);

    // Collapse parent children & project fallback peers
    await act(async () => elements(container, "button").find((el) => el.getAttribute("data-toggle-children") === "s-parent")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal((container.textContent ?? "").includes("peer-child"), false);

    const peersToggle = elements(container, "div").find((el) => el.getAttribute("data-toggle-project-peers") === "/home/dev/git/pi-config")!;
    await act(async () => peersToggle.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    assert.equal(elements(peersToggle, "span").find((el) => el.getAttribute("data-busy-badge") === "true")?.textContent?.trim(), "●1");
    assert.equal(elements(peersToggle, "span").find((el) => el.getAttribute("data-attention-badge") === "true")?.textContent?.trim(), "1");

    // Selecting hidden peer auto-expands parent, project-peers, and collapsed project group
    await render({ sessions: [parent, child, fallbackBusy, remotePeer], activeSessionId: "s-child" });
    assert.equal((container.textContent ?? "").includes("peer-child"), true);
    await render({ sessions: [parent, child, fallbackBusy, remotePeer], activeSessionId: "s-fb" });
    assert.equal((container.textContent ?? "").includes("peer-fb"), true);
    await render({ sessions: [parent, child, fallbackBusy, remotePeer], activeSessionId: "s-remote" });
    assert.equal((container.textContent ?? "").includes("peer-remote"), true);
  });

  it("renders direct remote main Pi session at top level with remote-host badge", async () => {
    const remoteMain = makeSession("s-remote-main", {
      cwd: "/srv/workspace/pi-config",
      name: "Remote Main",
      remote: true,
      machine: "mediaserver",
      container: false,
    });

    const { container } = await renderSidebar({ sessions: [remoteMain] });
    const row = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "s-remote-main");
    assert.ok(row, "expected direct remote main row");
    assert.equal(row.getAttribute("data-remote-main"), "true");
    assert.equal(row.getAttribute("data-nested-under"), null);
    assert.equal(row.getAttribute("data-nested-under-project"), null);

    const remoteBadge = elements(row, "span").find(
      (el) => el.getAttribute("data-testid") === "sidebar-peer-remote-badge",
    );
    assert.ok(remoteBadge, "expected remote badge");
    assert.equal(remoteBadge.getAttribute("data-remote-kind"), "main");
    assert.equal(remoteBadge.textContent?.trim(), "remote · mediaserver");

    const runtimeBadge = elements(row, "span").find(
      (el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge",
    );
    assert.ok(runtimeBadge, "expected remote-host runtime badge");
    assert.equal(runtimeBadge.getAttribute("data-runtime"), "remote-host");
    assert.equal(runtimeBadge.textContent?.trim(), "🖥️");

    const fullText = container.textContent ?? "";
    assert.equal(fullText.includes("Peers (1)"), false);
    assert.equal(fullText.includes("↳"), false);
    assert.equal(fullText.includes("📦"), false);
  });

  it("renders containerized remote peer under Peers group with container badge", async () => {
    const remotePeer = makeSession("s-remote-peer", {
      cwd: "/srv/sandboxes/pi-peer-1/workspace",
      projectRoot: "/srv/workspace/pi-config",
      comsProject: "srv__workspace__pi-config",
      comsName: "worker-1",
      remote: true,
      machine: "gpu-box",
      container: true,
      supervisedPeer: true,
    });

    const { container } = await renderSidebar({ sessions: [remotePeer] });
    const fullText = container.textContent ?? "";
    assert.equal(fullText.includes("Peers (1)"), true);
    assert.equal(fullText.includes("↳"), true);

    const row = elements(container, "div").find((el) => el.getAttribute("data-session-id") === "s-remote-peer");
    assert.ok(row, "expected remote peer row");
    assert.equal(row.getAttribute("data-remote-main"), null);

    const remoteBadge = elements(row, "span").find(
      (el) => el.getAttribute("data-testid") === "sidebar-peer-remote-badge",
    );
    assert.ok(remoteBadge, "expected remote peer badge");
    assert.equal(remoteBadge.getAttribute("data-remote-kind"), "peer");
    assert.equal(remoteBadge.textContent?.trim(), "remote · gpu-box");

    const containerBadge = elements(row, "span").find(
      (el) => el.getAttribute("data-testid") === "sidebar-peer-runtime-badge",
    );
    assert.ok(containerBadge, "expected container runtime badge");
    assert.equal(containerBadge.getAttribute("data-runtime"), "container");
    assert.equal(containerBadge.textContent?.trim(), "📦");
    assert.equal((row.textContent ?? "").includes("🖥️"), false);
  });
});

describe("parentSessionId propagation & disconnect preservation (#1527)", () => {
  it("preserves supervised peer metadata across disconnect, null broadcasts, mergeSessionUpdate, and Podman args", () => {
    const sessions = new Map<string, PiClient>();
    const ws = { send: () => {} };
    const client = registerPidashSession(
      sessions,
      ws,
      { sessionId: "peer-1", pid: 4321, cwd: "/sb/1/workspace", comsName: "peer-1527", comsProject: "pi-config", supervisedPeer: true, parentSessionId: "100:/repo" },
      () => {},
    );
    disconnectPidashSession(client, ws, "close", () => {});
    assert.equal(client.session.active, false);
    assert.equal(client.session.parentSessionId, "100:/repo");
    assert.equal(client.session.comsName, "peer-1527");

    const broadcast = buildSessionUpdatedBroadcast(client.session, { comsName: null, comsPurpose: null, comsProject: null });
    assert.equal(broadcast.session.comsName, "peer-1527");
    const merged = mergeSessionUpdate(client.session, { comsName: null as any, comsProject: null as any, active: false });
    assert.equal(merged.comsName, "peer-1527");
    assert.equal(merged.parentSessionId, "100:/repo");

    const args = buildPodmanRunArgs({
      imageTag: "localhost/pi-peer:abc123456789",
      piConfigDir: "/opt/pi-config",
      agentDir: "/tmp/agent",
      entrypointPath: "/opt/entrypoint.sh",
      gitconfigSeedPath: "/tmp/gitconfig.seed",
      workspacePath: "/tmp/ws",
      comsDir: "/tmp/coms",
      cname: "peer-1527",
      project: "pi-config",
      parentSessionId: "100:/repo",
      env: { PI_COMS_PARENT_SESSION_ID: "100:/repo" },
    });
    assert.ok(args.includes("PI_COMS_PARENT_SESSION_ID=100:/repo"));
  });

  it("sends parentSessionId on register while ignoring null coms-identity clear for supervised peers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pidash-parent-sid-"));
    const server = createHttpServer((_req, res) => { res.end(JSON.stringify({ status: "ok" })); });
    const sockets = new WebSocketServer({ server, path: "/ws/peer" });
    const prevEnv = {
      PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD,
      PI_COMS_SUPERVISED_PEER: process.env.PI_COMS_SUPERVISED_PEER,
      PI_COMS_PARENT_SESSION_ID: process.env.PI_COMS_PARENT_SESSION_ID,
      PI_PIDASH_HOST: process.env.PI_PIDASH_HOST,
    };
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const eventListeners = new Map<string, Array<(data: any) => void>>();
    const flags = new Map<string, unknown>([["coms", true], ["cname", "peer-1527"], ["project", "home__dev__git__pi-config"]]);
    const pi: any = {
      on: (ev: string, fn: (...args: any[]) => any) => { (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(fn); },
      events: {
        on: (ev: string, fn: (data: any) => void) => { (eventListeners.get(ev) ?? eventListeners.set(ev, []).get(ev)!).push(fn); },
        emit: (ev: string, data: any) => { for (const fn of eventListeners.get(ev) ?? []) fn(data); },
      },
      registerCommand: () => {},
      getFlag: (name: string) => flags.get(name),
      getSessionName: () => undefined,
      getThinkingLevel: () => "medium",
    };
    const ctx: any = {
      mode: "rpc",
      hasUI: false,
      cwd: "/tmp/sandbox/workspace",
      model: { id: "gemini-4-neon", name: "Gemini 4 Neon", input: ["text"], reasoning: true, contextWindow: 128000 },
      sessionManager: { getEntries: () => [], getSessionFile: () => "" },
    };

    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const addr = server.address();
      assert.ok(addr && typeof addr !== "string");
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ pidash_enable: true, pidash_port: addr.port }));
      setGlobalSettingsPath(path.join(dir, "settings.json"));
      delete process.env.PI_SUBAGENT_CHILD;
      delete process.env.PI_PIDASH_HOST;
      process.env.PI_COMS_SUPERVISED_PEER = "1";
      process.env.PI_COMS_PARENT_SESSION_ID = "777:/home/dev/git/pi-config";

      const received: Record<string, unknown>[] = [];
      const registerPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for register frame")), 3000);
        timer.unref();
        sockets.on("connection", (socket) => {
          socket.on("message", (raw) => {
            const outer = JSON.parse(raw.toString()) as Record<string, unknown>;
            const parsed =
              outer.type === "event" && outer.domain === "runtime" && outer.event === "pi.frame" && outer.payload && typeof outer.payload === "object"
                ? (outer.payload as Record<string, unknown>)
                : outer;
            received.push(parsed);
            if (parsed.type === "register") { clearTimeout(timer); resolve(parsed); }
          });
        });
      });

      registerPidash(pi);
      for (const fn of handlers.get("session_start") ?? []) fn({ reason: "startup" }, ctx);
      const reg = await registerPromise;
      assert.equal(reg.parentSessionId, "777:/home/dev/git/pi-config");
      assert.equal(reg.supervisedPeer, true);

      pi.events.emit("pidash:coms-identity", { name: null, purpose: null });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(received.filter((f) => f.type === "update_info" && f.comsName === null).length, 0);
    } finally {
      for (const fn of handlers.get("session_shutdown") ?? []) fn({}, ctx);
      for (const c of sockets.clients) c.terminate();
      await new Promise<void>((resolve) => sockets.close(() => server.close(() => resolve())));
      setGlobalSettingsPath(null);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes parentSessionId on collectPeers from supervision metadata or active client (ignoring disconnected reuse) and /api/status", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "pidash-api-parent-"));
    try {
      const nowIso = new Date().toISOString();
      const mkPeer = (name: string) => ({
        comsSessionId: `sid-${name}`,
        name,
        project: "pi-config",
        pid: process.pid,
        cwd: `/sb/${name}`,
        purpose: "test",
        endpoint: `ws-hub://sid-${name}`,
        busy: false,
        queueDepth: null,
        contextUsedPct: null,
        startedAt: nowIso,
        heartbeatAt: nowIso,
      });
      const livePeers = [mkPeer("peer-sup"), mkPeer("peer-live"), mkPeer("peer-stale")];
      const supervisionRecords = [
        { cname: "peer-sup", project: "pi-config", pid: process.pid, childPid: process.pid, parentSessionId: "100:/repo", startedAt: nowIso },
      ];

      const sessions = new Map<string, PiClient>();
      registerPidashSession(sessions, { send: () => {} }, { sessionId: "live-sid", pid: process.pid, cwd: "/sb/peer-live", comsName: "peer-live", comsProject: "pi-config", supervisedPeer: true, parentSessionId: "555:/repo" }, () => {});
      const staleWs = { send: () => {} };
      const staleClient = registerPidashSession(sessions, staleWs, { sessionId: "stale-sid", pid: process.pid, cwd: "/sb/old", comsName: "peer-stale", comsProject: "pi-config", supervisedPeer: true, parentSessionId: "999:/old" }, () => {});
      disconnectPidashSession(staleClient, staleWs, "close", () => {});

      const summary = collectPeers({ getPort: () => 19190, getPiClients: () => sessions, getLivePeers: () => livePeers, getSupervisionRecords: () => supervisionRecords, getBrowserCount: () => 0, getAsyncAgents: () => [], comsDir: dir, now: () => Date.now() }, "*");
      assert.equal((summary.peers.find((p) => p.name === "peer-sup") as any)?.parentSessionId, "100:/repo");
      assert.equal((summary.peers.find((p) => p.name === "peer-live") as any)?.parentSessionId, "555:/repo");
      assert.equal("parentSessionId" in summary.peers.find((p) => p.name === "peer-stale")!, false);

      const router = createPidashApiRouter({ getPort: () => 19190, getPiClients: () => sessions, getBrowserCount: () => 0, getAsyncAgents: () => [], defaultCwd: process.cwd(), probeLocalHttp: async () => null });
      let body = "";
      await new Promise<void>((resolve) => {
        const req: any = { method: "GET", url: "/api/status", headers: { host: "127.0.0.1:19190" }, socket: { remoteAddress: "127.0.0.1" } };
        const res: any = { writableEnded: false, setHeader: () => {}, writeHead: () => {}, end: (c?: string) => { body = c ?? ""; res.writableEnded = true; resolve(); } };
        router(new URL("http://127.0.0.1:19190/api/status"), req, res);
      });
      assert.equal(JSON.parse(body).sessions.sessions.find((s: any) => s.sessionId === "live-sid")?.parentSessionId, "555:/repo");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
