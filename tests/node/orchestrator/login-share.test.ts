import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { createLoginShare } from "../../../extensions/orchestrator/login-share.js";
import { type LoginFile, loginFileForPeer } from "../../../extensions/shared/login-copy.js";
import { createComsHandler } from "../../../scripts/ws-hub/coms-handler.ts";
import { newerLogins, parseLoginRequests } from "../../../scripts/ws-hub/login-renewal.ts";

const NOW = 1_000_000_000;
const MINUTE = 60_000;
const SERVER = "tracker|https://mcp.example.com/";
const from = { sourceCwd: "/repo", agentDir: "/own/agent" };
const env = { PI_REMOTE_MACHINE: "build-host", PI_PEER_CNAME: "far", PI_PEER_PROJECT: "demo" };

type Files = Record<LoginFile, string>;
const files = (access: string, expires: number, renewalKey: string): Files => ({
  "auth.json": JSON.stringify({
    subscription: { type: "oauth", access, refresh: renewalKey, expires },
    keyed: { type: "api_key", key: "k" },
  }),
  "mcp-auth.json": JSON.stringify({ [SERVER]: { tokens: { access_token: access, refresh_token: renewalKey }, tokensExpireAt: expires } }),
});

/** A peer with copies of the host's logins, both in memory. */
function setUp(expires: number) {
  const host = files("old", expires, "secret-key");
  const peer = Object.fromEntries(Object.entries(host).map(([file, text]) => [file, loginFileForPeer(file as LoginFile, text)])) as Files;
  const clock = { now: NOW };
  const commands: string[] = [];
  let online = true;
  let renews: boolean | "session" = true;
  let asked = 0;
  let answerTakes = 0;
  const runPi = async (args: string[], _cwd: string, runEnv: Record<string, string>) => {
    assert.equal(runEnv.PI_CODING_AGENT_DIR, "/own/agent");
    commands.push(runEnv.PI_RENEW_LOGIN ? `session for ${runEnv.PI_RENEW_LOGIN}` : args.join(" "));
    if (renews === true || (renews === "session" && runEnv.PI_RENEW_LOGIN)) Object.assign(host, files("new", clock.now + 60 * MINUTE, "next-key"));
  };
  const { check, reachable } = createLoginShare({
    env, now: () => clock.now,
    read: (file) => peer[file],
    change: (file, change) => { peer[file] = change(peer[file]) ?? peer[file]; },
    fetch: async ({ logins, ...target }) => {
      asked++;
      clock.now += answerTakes;
      assert.deepEqual(target, { name: "far", project: "demo" });
      return online ? newerLogins(parseLoginRequests(logins)!, from, { read: (dir, file) => (dir === from.agentDir ? host[file] : undefined), runPi, now: () => clock.now }) : "unreachable";
    },
  })!;
  return { host, peer, clock, commands, check, reachable, asked: () => asked, set: (state: { online?: boolean; renews?: typeof renews; answerTakes?: number }) => {
    online = state.online ?? online; renews = state.renews ?? renews; answerTakes = state.answerTakes ?? answerTakes;
  } };
}

const access = (peer: Files) => [JSON.parse(peer["auth.json"]).subscription.access, JSON.parse(peer["mcp-auth.json"])[SERVER].tokens.access_token];

describe("logins of a remote peer", () => {
  it("are copied without renewal keys, and API keys stay as they are", () => {
    const { peer } = setUp(NOW);
    assert.doesNotMatch(Object.values(peer).join(""), /secret-key/);
    assert.deepEqual(JSON.parse(peer["auth.json"]).keyed, { type: "api_key", key: "k" });
    assert.deepEqual(access(peer), ["old", "old"]);
  });

  it("are renewed on the host just before they end, and arrive without renewal keys", async () => {
    const { peer, clock, commands, check, asked } = setUp(NOW + 11 * MINUTE);
    await check();
    assert.equal(asked(), 0);

    clock.now += 2 * MINUTE;
    await check();
    assert.deepEqual(commands, ["auth print-bearer-token --provider subscription --min-expiry 10m"]);
    assert.deepEqual(access(peer), ["new", "old"]);

    // The host has a newer MCP login already, so nothing is renewed for it.
    clock.now = NOW + 11 * MINUTE;
    await check();
    assert.deepEqual([commands.length, access(peer)], [1, ["new", "new"]]);
    assert.doesNotMatch(Object.values(peer).join(""), /secret-key|next-key/);
  });

  it("connects to the MCP servers on the host to renew their logins, once for several peers", async () => {
    const { host, commands, clock } = setUp(NOW + 11 * MINUTE);
    clock.now += 11 * MINUTE;
    const runPi = async (args: string[]) => {
      commands.push(args.join(" "));
      await new Promise((resolve) => setImmediate(resolve));
      Object.assign(host, files("new", clock.now + 60 * MINUTE, "next-key"));
      throw new Error("another server is down");
    };
    const ask = () => newerLogins([{ file: "mcp-auth.json", key: SERVER, expires: NOW + 11 * MINUTE }], from, { read: (_dir, file) => host[file], runPi, now: () => clock.now });
    const [first, second] = await Promise.all([ask(), ask()]);
    assert.deepEqual(commands, ["mcp list --json"]);
    assert.deepEqual([first, second].map((logins) => logins[0]!.entry.tokens), [{ access_token: "new" }, { access_token: "new" }]);
  });

  it("waits for a host that is off, and asks less often when the host cannot renew", async () => {
    const { peer, clock, check, reachable, asked, set } = setUp(NOW + MINUTE);
    set({ online: false, renews: false });
    await check();
    await check();
    assert.deepEqual([asked(), reachable()], [1, false], "a turn does not wait for a host that is off");

    set({ online: true });
    clock.now += 15_000;
    await check();
    await check();
    assert.deepEqual([asked(), reachable()], [2, true]);
    set({ renews: true });
    clock.now += MINUTE;
    await check();
    assert.equal(access(peer)[0], "new");
  });

  it("tries an MCP login again at the next check, before the login ends", async () => {
    const { peer, clock, check, set } = setUp(NOW + 20_000);
    set({ renews: false, answerTakes: 3_000 });
    await check();
    set({ renews: true });
    clock.now = NOW + 15_000;
    await check();
    assert.deepEqual(access(peer), ["new", "new"]);
  });

  it("starts a session for a provider that only an extension knows, in the last minutes", async () => {
    const { peer, clock, commands, check, set } = setUp(NOW + 6 * MINUTE);
    set({ renews: "session" });
    await check();
    assert.deepEqual([commands.length, access(peer)[0]], [1, "old"]);
    clock.now += 2 * MINUTE;
    await check();
    assert.deepEqual([commands.at(-1), access(peer)[0]], ["session for subscription", "new"]);
  });

  it("leaves a login alone that was made on the peer, also while the answer is on its way", async () => {
    const own = files("own", NOW + MINUTE, "own-key")["auth.json"];
    const { peer, check, asked } = setUp(NOW + MINUTE);
    const pending = check();
    peer["auth.json"] = own;
    await pending;
    await check();
    assert.deepEqual([asked(), JSON.parse(peer["auth.json"])], [1, JSON.parse(own)]);
  });

  it("does nothing in any other session", () => {
    assert.equal(createLoginShare({ env: { PI_PEER_CNAME: "near" } }), undefined);
  });

  it("are given only to the remote peer that a token was made for", async () => {
    const handler = createComsHandler({
      hub: { getSessions: () => [], isPeerConnected: () => false, broadcastEvent() {}, broadcastEventToPeers() {} } as any,
      queueStorePath: null,
    });
    const post = async (path: string, body: object, token?: object) => {
      let status = 0;
      let text = "";
      const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: "POST", headers: {} });
      const res = { writeHead: (code: number) => { status = code; }, end: (chunk: string) => { text = chunk; } };
      await handler.onHttpRoute!(new URL(path, "http://127.0.0.1"), req as any, res as any, { remoteCaller: Boolean(token), isLoopback: !token, token } as any);
      return [status, JSON.parse(text).logins];
    };
    const record = { cname: "far", project: "demo", cwd: "/ws", sourceCwd: "/repo", machine: "build-host", remote: true, instanceId: "i1" };
    assert.equal((await post("/api/coms/supervision", { record }))[0], 200);
    const ask = (peer: string, logins: unknown) =>
      post("/api/coms/logins", { name: "far", project: "demo", logins }, { role: "peer", label: `remote-rex:build-host:${peer}@demo` });
    assert.deepEqual(await ask("other", []), [403, undefined]);
    assert.deepEqual(await ask("far", [{ file: "../mcp.json", key: "a", expires: 1 }]), [400, undefined]);
    assert.deepEqual(await ask("far", []), [200, []]);
    handler.close?.();
  });
});
