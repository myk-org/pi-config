/**
 * The Stop button is the only abort path, so its visibility must follow the
 * daemon, not a client-side event that a reload never sees.
 *
 * `useMessageHandler` adopts `session_updated.streaming` (Qodo 6284bef1). Before
 * that, a page reloaded mid-turn — or one watching a session made busy by the
 * TUI — showed Send instead of Stop and could not interrupt the run at all.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { act } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { handlePidashBrowserMessage } from "../../../scripts/pidash-session-state.ts";

const mounted: Root[] = [];
afterEach(async () => {
  while (mounted.length) await act(async () => mounted.pop()!.unmount());
});

describe("a prompt for a session that is not connected", () => {
  it("is reported to the browser that sent it", () => {
    const sent: any[] = [];
    const delivered = handlePidashBrowserMessage({
      ws: { send: (raw: string) => sent.push(JSON.parse(raw)) },
      parsed: { type: "prompt", sessionId: "gone", text: "hello" },
      piClients: new Map(),
      watchedSessionId: "gone",
      remoteAddress: "127.0.0.1",
    });
    assert.equal(delivered, false);
    assert.equal(sent[0]?.type, "error");
    assert.equal(sent[0]?.sessionId, "gone");
    assert.match(sent[0]?.message, /not sent/);
  });
});
