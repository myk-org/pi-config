/**
 * Real-contract integration tests for `scripts/ws-hub/diff-handler.ts`,
 * peer `diff.*` RPC execution (`extensions/pidiff/diff-ops.ts`), and
 * `scripts/pidiff-server.ts` as a thin `pi-ws-server` `/ws/client` consumer (#1892).
 *
 * Zero mocks: drives real `startPiWsServer({ port: 0 })`, real `startPidiffServer({ port: 0 })`,
 * real WebSockets, and a real temporary git repository.
 */

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WebSocket } from "ws";
import { startPiWsServer, type PiWsServerHandle } from "../../../scripts/pi-ws-server.ts";
import { startPidiffServer, type PidiffServerHandle } from "../../../scripts/pidiff-server.ts";
import {
  createWsHubClient,
  WsHubRpcError,
  type WsHubClient,
} from "../../../extensions/shared/ws-hub-client.ts";
import type { WsHubEventMessage } from "../../../extensions/shared/ws-hub-protocol.ts";
import { createPeerDiffRpcHandlers, executeDiffChanges, executeDiffStatus } from "../../../extensions/pidiff/diff-ops.ts";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const wsServers: PiWsServerHandle[] = [];
const diffServers: PidiffServerHandle[] = [];
const hubClients: WsHubClient[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];

function makeRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const env = isolatedGitEnv();
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore", env });
  fs.writeFileSync(path.join(dir, "base.txt"), "v1\n");
  execFileSync("git", ["add", "base.txt"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["checkout", "-b", "feat/diff-rpc"], { cwd: dir, stdio: "ignore", env });
  fs.writeFileSync(path.join(dir, "committed.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "committed.ts"], { cwd: dir, stdio: "ignore", env });
  execFileSync("git", ["commit", "-m", "feat: add committed"], { cwd: dir, stdio: "ignore", env });
  fs.writeFileSync(path.join(dir, "staged.txt"), "staged line\n");
  execFileSync("git", ["add", "staged.txt"], { cwd: dir, stdio: "ignore", env });
  fs.writeFileSync(path.join(dir, "base.txt"), "v1\nunstaged edit\n");
  return dir;
}

function nextWelcome(client: WsHubClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const off = client.onWelcome(() => {
      clearTimeout(timer);
      off();
      resolve();
    });
    const timer = setTimeout(() => {
      off();
      reject(new Error("welcome timeout"));
    }, 5_000);
    if (typeof timer.unref === "function") timer.unref();
  });
}

function connectBrowserWs(url: string): Promise<{
  ws: WebSocket;
  messages: any[];
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const messages: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; res: (m: any) => void; timer: ReturnType<typeof setTimeout> }> = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(String(raw));
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.res(msg);
        }
      }
    });
    const waitFor = (pred: (m: any) => boolean, timeoutMs = 5_000) => {
      const hit = messages.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error(`timeout; got ${JSON.stringify(messages.map((m) => m.type))}`)), timeoutMs);
        waiters.push({ pred, res, timer });
      });
    };
    ws.once("open", () => resolve({ ws, messages, waitFor }));
    ws.once("error", reject);
  });
}

function upgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    let done = false;
    const finish = (code: number) => {
      if (done) return;
      done = true;
      try { ws.terminate(); } catch {}
      resolve(code);
    };
    ws.on("unexpected-response", (_req, res) => finish(res.statusCode ?? 0));
    ws.on("open", () => finish(101));
    ws.on("error", (err) => { if (!done) reject(err); });
  });
}

afterEach(async () => {
  for (const c of hubClients.splice(0)) { try { c.close(); } catch {} }
  for (const s of sockets.splice(0)) { try { s.terminate(); } catch {} }
  for (const d of diffServers.splice(0)) { try { await d.stop(); } catch {} }
  for (const w of wsServers.splice(0)) { try { await w.stop(); } catch {} }
  for (const dir of tmpDirs.splice(0)) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
});

describe("pi-ws-server diff domain handler & peer diff.* RPCs (#1892)", () => {
  it("routes diff.{status,changes,file,worktrees} RPCs to the target peer", async () => {
    const repoDir = makeRepo("ws-diff-rpc-");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(server);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: {
        sessionId: "peer-diff-1",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir })))) {
      peer.handleRpc("diff", m, fn);
    }
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
      reconnect: false,
    });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    const status = await client.rpc<any>("diff", "status", {}, { targetSessionId: "peer-diff-1" });
    assert.equal(status.branch, "feat/diff-rpc");
    assert.equal(status.dirty, true);
    assert.ok(status.changes >= 2);

    const changes = await client.rpc<any>(
      "diff",
      "changes",
      { mode: "branch", includeCommits: true },
      { targetSessionId: "peer-diff-1" },
    );
    assert.equal(changes.committed.some((f: any) => f.name === "committed.ts"), true);
    assert.equal(changes.staged.some((f: any) => f.name === "staged.txt"), true);
    assert.equal(changes.unstaged.some((f: any) => f.name === "base.txt"), true);
    assert.ok(Array.isArray(changes.commits) && changes.commits.length >= 1);

    const file = await client.rpc<any>(
      "diff",
      "file",
      { name: "base.txt", area: "unstaged", status: "modified" },
      { targetSessionId: "peer-diff-1" },
    );
    assert.equal(file.oldContents, "v1\n");
    assert.equal(file.newContents, "v1\nunstaged edit\n");

    const worktrees = await client.rpc<any>("diff", "worktrees", {}, { targetSessionId: "peer-diff-1" });
    assert.equal(worktrees.branch, "feat/diff-rpc");
    assert.ok(worktrees.worktrees.length >= 1);
  });

  it("broadcasts diff.changed to /ws/client when a peer invokes diff.notify", async () => {
    const repoDir = makeRepo("ws-diff-notify-");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(server);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: {
        sessionId: "peer-diff-notify",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
      reconnect: false,
    });
    hubClients.push(client);
    const events: WsHubEventMessage[] = [];
    client.onEvent((ev) => events.push(ev));
    client.connect();
    await nextWelcome(client);

    await peer.rpc("diff", "notify", { worktrees: [repoDir] });
    for (let i = 0; i < 40 && !events.some((e) => e.domain === "diff" && e.event === "diff.changed"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const invalidation = events.find((e) => e.domain === "diff" && e.event === "diff.changed");
    assert.equal(invalidation?.sessionId, "peer-diff-notify");
  });

  it("redacts remote diff paths and rejects remote diff.review when pi-ws-server is bound to loopback", async () => {
    const repoDir = makeRepo("ws-diff-loopback-");
    const loopbackServer = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    wsServers.push(loopbackServer);
    const lbPeerToken = loopbackServer.tokenStore.mint({ role: "peer" });
    const lbClientToken = loopbackServer.tokenStore.mint({ role: "client" });

    const lbPeer = createWsHubClient({
      url: `ws://127.0.0.1:${loopbackServer.port}/ws/peer`,
      token: lbPeerToken.token,
      hello: {
        sessionId: "peer-lb-diff",
        project: path.basename(repoDir),
        cwd: repoDir,
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(lbPeer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir, onReview: () => {} })))) {
      lbPeer.handleRpc("diff", m, fn);
    }
    lbPeer.connect();
    await nextWelcome(lbPeer);

    const lbClient = createWsHubClient({
      url: `ws://127.0.0.1:${loopbackServer.port}/ws/client`,
      token: lbClientToken.token,
      reconnect: false,
    });
    hubClients.push(lbClient);
    lbClient.connect();
    await nextWelcome(lbClient);

    const lbWt = await lbClient.rpc<any>("diff", "worktrees", {}, { targetSessionId: "peer-lb-diff" });
    assert.equal(lbWt.cwd, path.basename(repoDir));
    await assert.rejects(
      lbClient.rpc(
        "diff",
        "review",
        { comments: [{ file: "base.txt", line: 1, side: "new", body: "blocked" }] },
        { targetSessionId: "peer-lb-diff" },
      ),
      (err: unknown) => err instanceof WsHubRpcError && err.code === "forbidden",
    );
  });

  it("honors non-loopback LAN bind (0.0.0.0) for full diff paths, diff.review RPC, and browser publish-review", async () => {
    const repoDir = makeRepo("ws-diff-lan-");
    const lanServer = await startPiWsServer({
      port: 0,
      bind: "0.0.0.0",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    wsServers.push(lanServer);
    const lanPeerToken = lanServer.tokenStore.mint({ role: "peer" });
    const lanClientToken = lanServer.tokenStore.mint({ role: "client" });

    const lanReviews: any[] = [];
    const lanPeer = createWsHubClient({
      url: `ws://127.0.0.1:${lanServer.port}/ws/peer`,
      token: lanPeerToken.token,
      hello: {
        sessionId: "peer-lan-diff",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(lanPeer);
    for (const [m, fn] of Object.entries(
      createPeerDiffRpcHandlers(() => ({ cwd: repoDir, onReview: (r) => { lanReviews.push(r); } })),
    )) {
      lanPeer.handleRpc("diff", m, fn);
    }
    lanPeer.connect();
    await nextWelcome(lanPeer);

    const lanClient = createWsHubClient({
      url: `ws://127.0.0.1:${lanServer.port}/ws/client`,
      token: lanClientToken.token,
      reconnect: false,
    });
    hubClients.push(lanClient);
    lanClient.connect();
    await nextWelcome(lanClient);

    const lanWt = await lanClient.rpc<any>("diff", "worktrees", {}, { targetSessionId: "peer-lan-diff" });
    assert.equal(lanWt.cwd, repoDir);
    const rpcReview = await lanClient.rpc<any>(
      "diff",
      "review",
      { comments: [{ file: "base.txt", line: 1, side: "new", body: "lan rpc ok" }] },
      { targetSessionId: "peer-lan-diff" },
    );
    assert.equal(rpcReview.ok, true);
    assert.equal(lanReviews.length, 1);

    const lanPidiff = await startPidiffServer({
      port: 0,
      bind: "0.0.0.0",
      wsHubUrl: `ws://127.0.0.1:${lanServer.port}/ws/client`,
      wsHubToken: lanClientToken.token,
      isLocalClient: () => false,
    });
    diffServers.push(lanPidiff);

    const browser = await connectBrowserWs(`ws://127.0.0.1:${lanPidiff.port}/ws/browser`);
    await browser.waitFor((m) => (m.type === "sessions-list" && m.sessions.length > 0) || m.type === "session_added");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-lan-diff" }));
    await browser.waitFor((m) => m.type === "diff_update");
    browser.ws.send(
      JSON.stringify({
        type: "publish-review",
        comments: [{ file: "base.txt", line: 2, side: "new", body: "lan browser ok" }],
      }),
    );
    for (let i = 0; i < 40 && lanReviews.length < 2; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(lanReviews.length, 2);
    assert.equal(lanReviews[1].comments[0].body, "lan browser ok");
  });

  it("rejects retired /ws/pi WebSocket upgrades on pidiff-server with 404", async () => {
    const repoDir = makeRepo("ws-diff-retire-pi-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    assert.equal(await upgradeStatus(`ws://127.0.0.1:${pidiff.port}/ws/pi`), 404);
  });

  it("reports wsHubConnected in pidiff-server /api/health", async () => {
    const repoDir = makeRepo("ws-diff-health-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    let health: any = null;
    for (let i = 0; i < 40; i++) {
      const res = await fetch(`http://127.0.0.1:${pidiff.port}/api/health`);
      health = await res.json();
      if (health.wsHubConnected) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(health?.status, "ok");
    assert.equal(health?.wsHubConnected, true);
  });

  it("hydrates deferred large files over diff.file for /ws/browser clients", async () => {
    const repoDir = makeRepo("ws-diff-large-file-");
    // Write a 300 KiB file (> 256 KiB inline budget) to exercise deferred diff.file hydration
    const largeContent = "a".repeat(300 * 1024) + "\n";
    fs.writeFileSync(path.join(repoDir, "large.txt"), largeContent);

    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-large-file-1",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir })))) {
      peer.handleRpc("diff", m, fn);
    }

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");

    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-large-file-1");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-large-file-1" }));

    const diff = await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);
    const largeEntry = diff.unstaged.find((f: any) => f.name === "large.txt");
    assert.equal(largeEntry?.newContents, largeContent);
  });

  it("broadcasts status_changed to watching browsers on peer branch update", async () => {
    const repoDir = makeRepo("ws-diff-stale-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-stale-1",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir })))) {
      peer.handleRpc("diff", m, fn);
    }

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");

    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-stale-1");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-stale-1" }));
    await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);

    peer.updateSession({ branch: "feat/diff-rpc-v2" });
    const staleMsg = await browser.waitFor((m) => m.type === "status_changed" && m.sessionId === "peer-stale-1");
    assert.ok(Array.isArray(staleMsg.changedWorktrees));
  });

  it("routes browser publish-review to the owning peer via diff.review RPC", async () => {
    const repoDir = makeRepo("ws-diff-review-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    const reviews: any[] = [];
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-review-1",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(
      createPeerDiffRpcHandlers(() => ({
        cwd: repoDir,
        onReview: (r) => { reviews.push(r); },
      })),
    )) {
      peer.handleRpc("diff", m, fn);
    }

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");

    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-review-1");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-review-1" }));
    await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);

    browser.ws.send(
      JSON.stringify({
        type: "publish-review",
        comments: [{ file: "base.txt", line: 2, side: "new", body: "looks good" }],
      }),
    );
    for (let i = 0; i < 40 && reviews.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].comments[0].body, "looks good");
  });

  it("does not resurrect a disconnected session when diff.worktrees rejects after session.left", async () => {
    const repoDir = makeRepo("ws-diff-no-resurrect-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    let worktreesCalled!: () => void;
    let releaseWorktrees!: () => void;
    const worktreesStarted = new Promise<void>((resolve) => {
      worktreesCalled = resolve;
    });
    const worktreesGate = new Promise<void>((resolve) => {
      releaseWorktrees = resolve;
    });

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-disconnect-race",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "main",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    // Stall diff.worktrees until the peer disconnects so the RPC rejects AFTER session.left fires.
    peer.handleRpc("diff", "diff.worktrees", async () => {
      worktreesCalled();
      await worktreesGate;
      return { cwd: repoDir, branch: "main", repo: path.basename(repoDir), worktrees: [] };
    });

    peer.connect();
    await worktreesStarted;
    peer.close();
    releaseWorktrees();

    // Allow session.left and the rejected diff.worktrees RPC catch path to settle.
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(pidiff.getSessions(), []);
  });

  it("hydrates many deferred files concurrently for large diff responses while preserving order", async () => {
    const repoDir = makeRepo("ws-diff-large-hydrate-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    let inFlight = 0;
    let maxInFlight = 0;
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-large-diff",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "stage",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    peer.handleRpc("diff", "diff.worktrees", () => ({
      cwd: repoDir,
      branch: "stage",
      repo: path.basename(repoDir),
      worktrees: [{ path: repoDir, branch: "stage", head: "abc1234", isMain: true }],
    }));
    peer.handleRpc("diff", "diff.changes", () => ({
      mode: "branch",
      branch: "stage",
      cwd: repoDir,
      committed: Array.from({ length: 16 }, (_, i) => ({
        name: `file-${String(i).padStart(2, "0")}.ts`,
        oldContents: "",
        newContents: "",
        status: "modified",
        deferred: true,
        baseRef: "main",
        headRef: "HEAD",
      })),
      staged: [],
      unstaged: [],
      commits: [],
    }));
    peer.handleRpc("diff", "diff.file", async (params) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      const name = String(params?.name ?? "");
      return {
        name,
        oldContents: `old:${name}`,
        newContents: `new:${name}`,
        status: "modified",
      };
    });

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");

    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-large-diff");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-large-diff" }));
    const diff = await browser.waitFor((m) => m.type === "diff_update" && m.branch === "stage");

    assert.equal(diff.committed.length, 16);
    assert.equal(diff.committed[0].name, "file-00.ts");
    assert.equal(diff.committed[15].name, "file-15.ts");
    assert.equal(diff.committed[15].newContents, "new:file-15.ts");
    assert.ok(maxInFlight > 1, `expected concurrent diff.file hydration, saw maxInFlight=${maxInFlight}`);
  });

  it("caps concurrent diff.file hydrations at 8 across committed, staged, and unstaged combined", async () => {
    const repoDir = makeRepo("ws-diff-shared-pool-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    let inFlight = 0;
    let maxInFlight = 0;
    const makeDeferred = (prefix: string) =>
      Array.from({ length: 10 }, (_, i) => ({
        name: `${prefix}-${i}.ts`,
        oldContents: "",
        newContents: "",
        status: "modified" as const,
        deferred: true,
        ...(prefix === "c" ? { baseRef: "main", headRef: "HEAD" } : {}),
      }));

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-shared-pool",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "pool-branch",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    peer.handleRpc("diff", "diff.worktrees", () => ({
      cwd: repoDir,
      branch: "pool-branch",
      repo: path.basename(repoDir),
      worktrees: [{ path: repoDir, branch: "pool-branch", head: "abc1234", isMain: true }],
    }));
    peer.handleRpc("diff", "diff.changes", () => ({
      mode: "branch",
      branch: "pool-branch",
      cwd: repoDir,
      committed: makeDeferred("c"),
      staged: makeDeferred("s"),
      unstaged: makeDeferred("u"),
      commits: [],
    }));
    peer.handleRpc("diff", "diff.file", async (params) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      const name = String(params?.name ?? "");
      return { name, oldContents: `o:${name}`, newContents: `n:${name}`, status: "modified" };
    });

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");
    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-shared-pool");
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-shared-pool" }));
    const diff = await browser.waitFor((m) => m.type === "diff_update" && m.branch === "pool-branch");

    assert.equal(diff.committed.length, 10);
    assert.equal(diff.staged.length, 10);
    assert.equal(diff.unstaged.length, 10);
    assert.ok(maxInFlight > 1, `expected concurrency > 1, got ${maxInFlight}`);
    assert.ok(maxInFlight <= 8, `expected maxInFlight <= 8 across all 3 areas, got ${maxInFlight}`);
  });

  it("rejects diff.notify from /ws/client callers attempting to spoof targetSessionId with forbidden", async () => {
    const repoDir = makeRepo("ws-diff-notify-spoof-");
    const server = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(server);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: {
        sessionId: "peer-victim-notify",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "main",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
      reconnect: false,
    });
    hubClients.push(client);
    const events: WsHubEventMessage[] = [];
    client.onEvent((ev) => events.push(ev));
    client.connect();
    await nextWelcome(client);

    await assert.rejects(
      client.rpc("diff", "notify", { worktrees: [repoDir] }, { targetSessionId: "peer-victim-notify" }),
      (err: unknown) => err instanceof WsHubRpcError && err.code === "forbidden",
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.some((e) => e.domain === "diff" && e.event === "diff.changed"), false);
  });

  it("rejects diff.review from /ws/peer callers with forbidden even when bound to 0.0.0.0", async () => {
    const repoDir = makeRepo("ws-diff-peer-review-");
    const server = await startPiWsServer({ port: 0, bind: "0.0.0.0", lockfilePath: null });
    wsServers.push(server);

    const reviews: any[] = [];
    const targetPeer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: {
        sessionId: "peer-target-review",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "main",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(targetPeer);
    for (const [m, fn] of Object.entries(
      createPeerDiffRpcHandlers(() => ({ cwd: repoDir, onReview: (r) => { reviews.push(r); } })),
    )) {
      targetPeer.handleRpc("diff", m, fn);
    }
    targetPeer.connect();
    await nextWelcome(targetPeer);

    const sandboxPeer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      hello: {
        sessionId: "peer-sandbox-attacker",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "main",
        backend: "podman",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(sandboxPeer);
    sandboxPeer.connect();
    await nextWelcome(sandboxPeer);

    await assert.rejects(
      sandboxPeer.rpc(
        "diff",
        "review",
        { comments: [{ file: "base.txt", line: 1, side: "new", body: "injected" }] },
        { targetSessionId: "peer-target-review" },
      ),
      (err: unknown) => err instanceof WsHubRpcError && err.code === "forbidden",
    );
    assert.equal(reviews.length, 0);
  });

  it("drops stale request-commits responses when browser switches watched session before RPC resolves", async () => {
    const repoA = makeRepo("ws-diff-commits-a-");
    const repoB = makeRepo("ws-diff-commits-b-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    let commitsACalled!: () => void;
    let releaseCommitsA!: () => void;
    const commitsAStarted = new Promise<void>((r) => { commitsACalled = r; });
    const commitsAGate = new Promise<void>((r) => { releaseCommitsA = r; });

    const peerA = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-commits-a",
        project: path.basename(repoA),
        cwd: repoA,
        branch: "branch-a",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peerA);
    peerA.handleRpc("diff", "diff.worktrees", () => ({
      cwd: repoA,
      branch: "branch-a",
      repo: path.basename(repoA),
      worktrees: [{ path: repoA, branch: "branch-a", head: "aaa", isMain: true }],
    }));
    peerA.handleRpc("diff", "diff.changes", () => ({
      mode: "branch",
      branch: "branch-a",
      cwd: repoA,
      committed: [],
      staged: [],
      unstaged: [],
      commits: [],
    }));
    peerA.handleRpc("diff", "diff.commits", async () => {
      commitsACalled();
      await commitsAGate;
      return {
        cwd: repoA,
        branch: "branch-a",
        commits: [{ hash: "aaaa", short: "aaaa", subject: "stale commit A", date: "2026-01-01" }],
      };
    });

    const peerB = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-commits-b",
        project: path.basename(repoB),
        cwd: repoB,
        branch: "branch-b",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peerB);
    peerB.handleRpc("diff", "diff.worktrees", () => ({
      cwd: repoB,
      branch: "branch-b",
      repo: path.basename(repoB),
      worktrees: [{ path: repoB, branch: "branch-b", head: "bbb", isMain: true }],
    }));
    peerB.handleRpc("diff", "diff.changes", () => ({
      mode: "branch",
      branch: "branch-b",
      cwd: repoB,
      committed: [],
      staged: [],
      unstaged: [],
      commits: [{ hash: "bbbb", short: "bbbb", subject: "fresh commit B", date: "2026-01-02" }],
    }));

    peerA.connect();
    peerB.connect();
    await Promise.all([nextWelcome(peerA), nextWelcome(peerB)]);

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list" && m.sessions.length === 2);

    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-commits-a" }));
    await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoA);

    browser.ws.send(JSON.stringify({ type: "request-commits" }));
    await commitsAStarted;

    // Switch to peer B before peer A's commits RPC resolves.
    browser.ws.send(JSON.stringify({ type: "watch", sessionId: "peer-commits-b" }));
    await browser.waitFor((m) => m.type === "commits-list" && m.cwd === repoB);

    releaseCommitsA();
    await new Promise((r) => setTimeout(r, 80));

    const staleCommits = browser.messages.filter(
      (m) => m.type === "commits-list" && Array.isArray(m.commits) && m.commits.some((c: any) => c.hash === "aaaa"),
    );
    assert.equal(staleCommits.length, 0);
  });

  it("clears tracked sessions from /api/sessions and notifies browsers when pi-ws-server disconnects", async () => {
    const repoDir = makeRepo("ws-diff-hub-down-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-hub-down",
        project: path.basename(repoDir),
        cwd: repoDir,
        branch: "feat/diff-rpc",
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir })))) {
      peer.handleRpc("diff", m, fn);
    }

    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    await browser.waitFor((m) => m.type === "sessions-list");
    peer.connect();
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-hub-down");

    const beforeRes = await fetch(`http://127.0.0.1:${pidiff.port}/api/sessions`);
    const beforeList = await beforeRes.json() as any[];
    assert.equal(beforeList.length, 1);

    // Stop the hub and verify pidiff-server clears tracked sessions promptly.
    await wsHub.stop();
    await browser.waitFor((m) => m.type === "session_removed" && m.sessionId === "peer-hub-down");

    const afterRes = await fetch(`http://127.0.0.1:${pidiff.port}/api/sessions`);
    const afterList = await afterRes.json() as any[];
    assert.deepEqual(afterList, []);
    assert.deepEqual(pidiff.getSessions(), []);
  });

  it("lists a session once it works in a Git repo", async () => {
    const repoDir = makeRepo("ws-diff-no-git-");
    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);
    let inRepo = false;
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: { sessionId: "peer-no-git", project: "project", cwd: repoDir, capabilities: ["session", "diff"] },
      reconnect: false,
    });
    hubClients.push(peer);
    let asked = 0;
    const handlers = createPeerDiffRpcHandlers(() => {
      asked++;
      return inRepo ? { cwd: repoDir } : null;
    });
    for (const [m, fn] of Object.entries(handlers)) peer.handleRpc("diff", m, fn);
    const browser = await connectBrowserWs(`ws://127.0.0.1:${pidiff.port}/ws/browser`);
    peer.connect();
    await nextWelcome(peer);
    for (let i = 0; i < 80 && !asked; i++) await new Promise((r) => setTimeout(r, 25));
    assert.deepEqual(pidiff.getSessions(), []);

    inRepo = true;
    peer.updateSession({ branch: "feat/diff-rpc" });
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-no-git");
  });

  it("runs executeDiffStatus and executeDiffChanges asynchronously without blocking the event loop", async () => {
    const repoDir = makeRepo("ws-diff-async-git-");
    let timerTickedDuringGit = false;
    const statusPromise = executeDiffStatus(repoDir);
    const changesPromise = executeDiffChanges(repoDir, { mode: "branch", includeCommits: true });
    assert.ok(statusPromise instanceof Promise);
    assert.ok(changesPromise instanceof Promise);

    const timerPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerTickedDuringGit = true;
        resolve();
      }, 0);
    });

    const [status, changes] = await Promise.all([statusPromise, changesPromise, timerPromise]);
    assert.equal(timerTickedDuringGit, true);
    assert.equal(status.branch, "feat/diff-rpc");
    assert.equal(changes.committed.some((f) => f.name === "committed.ts"), true);
  });
});
