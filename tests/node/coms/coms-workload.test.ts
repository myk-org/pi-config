import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PeerWorkloadDetail } from "../../../extensions/coms/coms-workload.js";
import { requestDescribe, DESCRIBE_MAX_ENTRIES } from "../../../extensions/coms/coms-describe.js";
import { startTestComsHub } from "../helpers/coms-ws-hub.js";

const detail = (over: Partial<PeerWorkloadDetail> = {}): PeerWorkloadDetail => ({ agents: [], tasks: [], crons: [], ...over });

describe("coms_describe is the only source of workload (#1083)", () => {
  it("handles describe replies, errors, timeouts, and oversize caps", async () => {
    assert.deepEqual(await requestDescribe(""), { ok: false, reason: "not-reported" });

    const hub = await startTestComsHub();
    try {
      let nextReply: unknown = null;
      let staySilent = false;
      const target = await hub.registerPeer({
        sessionId: "desc-target",
        name: "desc-target",
        project: "desc-proj",
        rpcHandlers: {
          describe: async () => {
            if (staySilent) return await new Promise(() => {});
            return nextReply;
          },
        },
      });
      const caller = await hub.registerPeer({
        sessionId: "desc-caller",
        name: "desc-caller",
        project: "desc-proj",
      });
      const ep = target.endpoint;
      const wsHubClient = caller.client;

      const answered = detail({ agents: [{ id: "a1", name: "w", state: "running", elapsed: "1m", purpose: "p" }] });
      nextReply = { type: "describe_reply", msg_id: "x", detail: answered };
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient }), { ok: true, detail: answered, truncated: { agents: 0, tasks: 0, crons: 0 } });

      nextReply = { type: "describe_reply", msg_id: "x", detail: { tasks: Array.from({ length: DESCRIBE_MAX_ENTRIES + 2 }, (_, i) => ({ id: String(i), status: "pending", subject: "s", blockedBy: [] })) } };
      const truncRes = await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient });
      assert.equal(truncRes.ok && truncRes.truncated.tasks, 2);

      for (const bad of [{ type: "describe_reply", msg_id: "x", detail: { agents: 3 } }, { type: "describe_reply", msg_id: "x" }, { type: "describe_reply", msg_id: "x", detail: "nope" }, {}]) {
        nextReply = bad;
        assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient }), { ok: false, reason: "malformed" });
      }

      nextReply = { type: "nack", msg_id: "x", error: "unknown type" };
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient }), { ok: false, reason: "not-reported" });
      nextReply = { type: "describe_reply", msg_id: "x", detail: null };
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient }), { ok: false, reason: "not-reported" });
      nextReply = { type: "nack", msg_id: "x", error: "malformed envelope" };
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000, wsHubClient }), { ok: false, reason: "peer-error", code: "malformed-envelope" });
      nextReply = { type: "describe_reply", msg_id: "x", detail: { agents: [], tasks: [], crons: [], pad: "x".repeat(1024 * 1024 + 16) } };
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 2_000, wsHubClient }), { ok: false, reason: "oversize" });

      staySilent = true;
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 50, wsHubClient }), { ok: false, reason: "timeout" });
      assert.deepEqual(await requestDescribe("ws-hub://offline-peer", { timeoutMs: 500, wsHubClient }), { ok: false, reason: "unreachable" });
      assert.deepEqual(await requestDescribe("/tmp/legacy.sock", { timeoutMs: 500, wsHubClient }), { ok: false, reason: "unreachable" });
    } finally {
      await hub.stop();
    }
  });
});
