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
import { createPeerDiffRpcHandlers } from "../../../extensions/pidiff/diff-ops.ts";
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
  it("routes diff.{status,changes,file,worktrees,commits} to the target peer and broadcasts diff.changed", async () => {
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
    const events: WsHubEventMessage[] = [];
    client.onEvent((ev) => events.push(ev));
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

    // Peer diff.notify broadcasts diff.changed to /ws/client
    await peer.rpc("diff", "notify", { worktrees: [repoDir] });
    for (let i = 0; i < 40 && !events.some((e) => e.domain === "diff" && e.event === "diff.changed"); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const invalidation = events.find((e) => e.domain === "diff" && e.event === "diff.changed");
    assert.equal(invalidation?.sessionId, "peer-diff-1");
  });

  it("blocks remote diff.review with forbidden and redacts remote host paths", async () => {
    const repoDir = makeRepo("ws-diff-remote-");
    const server = await startPiWsServer({
      port: 0,
      bind: "127.0.0.1",
      lockfilePath: null,
      isLocalClient: () => false,
    });
    wsServers.push(server);
    const peerToken = server.tokenStore.mint({ role: "peer" });
    const clientToken = server.tokenStore.mint({ role: "client" });

    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/peer`,
      token: peerToken.token,
      hello: {
        sessionId: "peer-remote-diff",
        project: path.basename(repoDir),
        cwd: repoDir,
        capabilities: ["session", "diff"],
      },
      reconnect: false,
    });
    hubClients.push(peer);
    for (const [m, fn] of Object.entries(createPeerDiffRpcHandlers(() => ({ cwd: repoDir, onReview: () => {} })))) {
      peer.handleRpc("diff", m, fn);
    }
    peer.connect();
    await nextWelcome(peer);

    const client = createWsHubClient({
      url: `ws://127.0.0.1:${server.port}/ws/client`,
      token: clientToken.token,
      reconnect: false,
    });
    hubClients.push(client);
    client.connect();
    await nextWelcome(client);

    const wt = await client.rpc<any>("diff", "worktrees", {}, { targetSessionId: "peer-remote-diff" });
    assert.equal(wt.cwd, path.basename(repoDir));

    await assert.rejects(
      client.rpc(
        "diff",
        "review",
        { comments: [{ file: "base.txt", line: 1, side: "new", body: "injected" }] },
        { targetSessionId: "peer-remote-diff" },
      ),
      (err: unknown) => err instanceof WsHubRpcError && err.code === "forbidden",
    );
  });

  it("serves pidiff-server /ws/browser from pi-ws-server, hydrates deferred large files via diff.file, and retires /ws/pi with 404", async () => {
    const repoDir = makeRepo("ws-diff-thin-");
    // Write a 300 KiB file (> 256 KiB inline budget) to exercise deferred diff.file hydration
    const largeContent = "a".repeat(300 * 1024) + "\n";
    fs.writeFileSync(path.join(repoDir, "large.txt"), largeContent);

    const wsHub = await startPiWsServer({ port: 0, bind: "127.0.0.1", lockfilePath: null });
    wsServers.push(wsHub);
    const pidiff = await startPidiffServer({
      port: 0,
      bind: "127.0.0.1",
      projectCwd: repoDir,
      wsHubUrl: `ws://127.0.0.1:${wsHub.port}/ws/client`,
    });
    diffServers.push(pidiff);

    // Retired /ws/pi endpoint must reject with 404
    assert.equal(await upgradeStatus(`ws://127.0.0.1:${pidiff.port}/ws/pi`), 404);

    const reviews: any[] = [];
    const peer = createWsHubClient({
      url: `ws://127.0.0.1:${wsHub.port}/ws/peer`,
      hello: {
        sessionId: "peer-thin-1",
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
    await browser.waitFor((m) => m.type === "session_added" && m.session?.sessionId === "peer-thin-1");

    const diff = await browser.waitFor((m) => m.type === "diff_update" && m.cwd === repoDir);
    const largeEntry = diff.unstaged.find((f: any) => f.name === "large.txt");
    assert.equal(largeEntry?.newContents, largeContent);

    // Branch update via session.update triggers status_changed on watching browser
    peer.updateSession({ branch: "feat/diff-rpc-v2" });
    const staleMsg = await browser.waitFor((m) => m.type === "status_changed" && m.sessionId === "peer-thin-1");
    assert.ok(Array.isArray(staleMsg.changedWorktrees));

    // publish-review over /ws/browser routes via diff.review RPC to peer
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
});
