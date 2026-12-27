import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLoginShare } from "../../../extensions/orchestrator/login-share.js";
import { type LoginFile, loginFileForPeer } from "../../../extensions/shared/login-copy.js";
import { newerLogins, parseLoginRequests } from "../../../scripts/ws-hub/login-renewal.ts";

const NOW = 1_000_000_000;
const MINUTE = 60_000;
const SERVER = "tracker|https://mcp.example.com/";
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
  const runPi = async (args: string[], _cwd: string, runEnv?: Record<string, string>) => {
    commands.push(runEnv ? `session for ${runEnv.PI_RENEW_LOGIN}` : args.join(" "));
    if (renews === true || (renews === "session" && runEnv)) Object.assign(host, files("new", clock.now + 60 * MINUTE, "next-key"));
  };
  const check = createLoginShare({
    env, now: () => clock.now,
    read: (file) => peer[file],
    change: (file, change) => { peer[file] = change(peer[file]) ?? peer[file]; },
    fetch: async ({ logins, ...target }) => {
      asked++;
      assert.deepEqual(target, { name: "far", project: "demo" });
      return online ? newerLogins(parseLoginRequests(logins)!, "/repo", { read: (file) => host[file], runPi, now: () => clock.now }) : undefined;
    },
  })!;
  return { host, peer, clock, commands, check, asked: () => asked, set: (state: { online?: boolean; renews?: typeof renews }) => { online = state.online ?? online; renews = state.renews ?? renews; } };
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
    const ask = () => newerLogins([{ file: "mcp-auth.json", key: SERVER, expires: NOW + 11 * MINUTE }], "/repo", { read: (file) => host[file], runPi, now: () => clock.now });
    const [first, second] = await Promise.all([ask(), ask()]);
    assert.deepEqual(commands, ["mcp list --json"]);
    assert.deepEqual([first, second].map((logins) => logins[0]!.entry.tokens), [{ access_token: "new" }, { access_token: "new" }]);
  });

  it("waits for a host that is off, and asks less often when the host cannot renew", async () => {
    const { peer, clock, check, asked, set } = setUp(NOW + MINUTE);
    set({ online: false, renews: false });
    await check();
    await check();
    assert.equal(asked(), 2);

    set({ online: true });
    await check();
    await check();
    assert.equal(asked(), 3);
    set({ renews: true });
    clock.now += MINUTE;
    await check();
    assert.equal(access(peer)[0], "new");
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
});
