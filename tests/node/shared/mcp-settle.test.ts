/** Bounded wait for MCP servers before an automatic turn (issue #2089). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { waitForMcpSettled } from "../../../extensions/shared/mcp-settle.js";

function fakePi(pending: Array<Promise<void>>) {
  const entries = pending.map((ready, i) => ({ namespace: { name: `mcp__${i}` }, ready }));
  let open = [...entries];
  for (const entry of entries) {
    const drop = () => { open = open.filter((item) => item !== entry); };
    entry.ready.then(drop, drop);
  }
  return { getPendingNamespaces: () => open as any };
}

describe("waitForMcpSettled", () => {
  it("waits until a server is connected", async () => {
    let connect!: () => void;
    let done = false;
    const wait = waitForMcpSettled(fakePi([new Promise<void>((r) => { connect = r; })]), 5_000).then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
    connect();
    await wait;
  });

  it("gives up after the limit", async () => {
    await waitForMcpSettled(fakePi([new Promise<void>(() => {})]), 10);
  });
});
