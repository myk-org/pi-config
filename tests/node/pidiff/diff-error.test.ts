/** The pidiff server tells the page when a session cannot send its changes. No port, socket or hub: all of it is in memory. */
import assert from "node:assert/strict";
import { Server } from "node:net";
import { it } from "node:test";
import { WebSocketServer } from "ws";
import { startPidiffServer } from "../../../scripts/pidiff-server.ts";
import { fakeSocket, settle } from "../helpers/hub-without-port.ts";

it("sends diff_error when loading a session, a worktree or a comparison fails", async (t) => {
  const root = "/srv/dev/project";
  const tree = `${root}-a`;
  const worktrees = [root, tree].map((path) => ({ path, branch: "main", head: "", isMain: path === root }));
  let welcome: (msg: any) => void = () => {};
  const answers: Record<string, () => unknown> = {
    list: () => ({ sessions: [{ sessionId: "s1", project: "demo", cwd: root, capabilities: ["diff"] }] }),
    worktrees: () => ({ cwd: root, branch: "main", repo: "demo", worktrees }),
    changes: () => { throw new Error("timed out"); },
  };
  const client: any = {
    rpc: async (_domain: string, method: string) => answers[method]!(),
    onWelcome: (fn: typeof welcome) => { welcome = fn; },
    onDisconnect() {}, onEvent() {}, connect() {}, close() {}, isConnected: () => true,
  };
  let http!: Server;
  t.mock.method(Server.prototype, "listen", function (this: Server) {
    http = this;
    queueMicrotask(() => this.emit("listening"));
    return this;
  });
  const page = fakeSocket();
  t.mock.method(WebSocketServer.prototype, "handleUpgrade", (_req: unknown, _socket: unknown, _head: unknown, done: (ws: any) => void) => done(page.socket));

  const server = await startPidiffServer({ port: 19290, bind: "127.0.0.1", uiDir: "/nonexistent", wsHubUrl: "ws://127.0.0.1:1", createHubClient: () => client });
  t.after(() => server.stop());
  welcome({ serverId: "hub" });
  await settle();
  http.emit("upgrade", { url: "/ws/browser", headers: { host: "127.0.0.1:19290" }, socket: {} }, {}, Buffer.alloc(0));

  const errorAfter = async (msg: object) => {
    page.sent.length = 0;
    page.receive(msg);
    await settle();
    return page.sent.filter((m) => m.type.startsWith("diff_"));
  };
  const error = (mode: string, cwd: string) => [{ type: "diff_error", mode, cwd, error: "timed out" }];
  assert.deepEqual(await errorAfter({ type: "watch", sessionId: "s1" }), error("branch", root));
  assert.deepEqual(await errorAfter({ type: "watch-worktree", worktreePath: tree }), error("branch", tree));
  assert.deepEqual(await errorAfter({ type: "request-diffs", mode: "commits", fromRef: "aaaa111", toRef: "bbbb222" }), error("commits", tree));

  page.receive({ type: "watch-worktree", worktreePath: tree });
  assert.deepEqual(await errorAfter({ type: "watch", sessionId: "s1" }), error("branch", root), "only the last request is answered");
});
