import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as net from "node:net";
import { describe, it, afterEach } from "node:test";

import {
  collectWorkload,
  formatWorkloadSuffix,
  isActiveAgent,
  isActiveCron,
  isActiveTask,
  openBlockers,
  renderWorkloadPart,
  toDescribeDetail,
  WORKLOAD_NONE_LINE,
  WORKLOAD_UNKNOWN_LINE,
  workloadSectionLines,
  workloadUnknownLine,
  type PeerWorkloadDetail,
} from "../../../extensions/coms/coms-workload.js";
import { classifyNack, requestDescribe, validateDetail, DESCRIBE_MAX_ENTRIES } from "../../../extensions/coms/coms-describe.js";
import { sanitizePeerText } from "../../../extensions/coms/peer-text.js";
import { makeTempDir } from "../helpers/temp-dirs.js";

const agent = (over: Partial<{ id: string; agent: string; name: string; task: string; status: string; startedAt: number }> = {}) => ({
  id: "a1", agent: "python-expert", task: "fix", status: "running", startedAt: 1_000, ...over,
});
const task = (over: Partial<{ id: string; status: string; subject: string; blockedBy: string[] }> = {}) => ({
  id: "1", status: "pending", subject: "do it", blockedBy: [], ...over,
});
const cron = (over: Partial<{ id: string; scope: string; description: string; task: string; createdAt: number; intervalMs?: number; leader?: boolean; paused?: boolean }> = {}) => ({
  id: "session:c1", scope: "session", description: "audit", task: "audit", createdAt: 1_000, intervalMs: 30 * 60_000, ...over,
});
const detail = (over: Partial<PeerWorkloadDetail> = {}): PeerWorkloadDetail => ({ agents: [], tasks: [], crons: [], ...over });

describe("workload counts, projection, sanitization & validation (#1083, #1084, #1089)", () => {
  it("counts active agents/tasks/crons (excluding paused/non-leader) and filters open blockers", () => {
    assert.equal(isActiveAgent({ status: "running" }), true);
    assert.equal(isActiveAgent({ status: "queued" }), false);
    assert.equal(isActiveTask({ status: "in_progress" }), true);
    assert.equal(isActiveTask({ status: "completed" }), false);
    assert.equal(isActiveCron({ leader: true }), true);
    assert.equal(isActiveCron({ leader: false }), false);
    assert.equal(isActiveCron({ paused: true, leader: true }), false);

    const { counts, active } = collectWorkload(
      [agent({ id: "a1" }), agent({ id: "a2", status: "queued" }), agent({ id: "a3", status: "failed" })],
      [task({ id: "1" }), task({ id: "2", status: "in_progress" }), task({ id: "3", status: "completed" })],
      [cron({ id: "session:c1" }), cron({ id: "session:c2", paused: true }), cron({ id: "persist:c3", leader: false })],
    );
    assert.deepEqual(counts, { agents: 1, tasks: 2, crons: 1 });
    assert.deepEqual(active.crons.map((c) => c.id), ["session:c1"]);
    assert.deepEqual(openBlockers(["1", "2", "9"], new Map([["1", "in_progress"], ["2", "completed"]])), ["1"]);
  });

  it("projects sanitized describe detail, formats widget/drilldown sections, and strips terminal escapes", () => {
    const projected = toDescribeDetail(
      {
        agents: [agent({ id: "job-7", name: "ts-expert", task: "\x1b[2Jmigrate\nthe  widget", startedAt: 1_000 })],
        tasks: [task({ id: "7", status: "pending", subject: "a\x1b]0;title\x07b", blockedBy: ["1"] })],
        crons: [cron({ intervalMs: 30 * 60_000 })],
      },
      10 * 60_000 + 1_000,
    );
    assert.deepEqual(Object.keys(projected.agents[0]).sort(), ["elapsed", "id", "name", "purpose", "state"]);
    assert.equal(projected.agents[0].purpose, "migrate the widget");
    assert.equal(projected.tasks[0].subject, "ab");
    assert.equal(projected.crons[0].schedule, "every 30m");

    assert.equal(sanitizePeerText("\x1b[2Ja\u009b\nb\tc", 10), "a b c");
    assert.equal(sanitizePeerText("x".repeat(500), 120).length, 120);

    assert.equal(formatWorkloadSuffix({ agents: 2, tasks: 5, crons: 1 }), " ⏳2 ☰5 ⏰1");
    assert.equal(formatWorkloadSuffix({ agents: 0, tasks: 0, crons: 0 }), "");
    assert.equal(formatWorkloadSuffix(null), " unknown");
    assert.equal(renderWorkloadPart({ agents: 1, tasks: 0, crons: 0 }, { fg: (c, t) => `<${c}>${t}` }), " <accent>⏳1");

    const lines = workloadSectionLines(detail({ tasks: [{ id: "4", status: "pending", subject: "wait", blockedBy: ["3"] }] }), { tasks: 12 });
    assert.match(lines[1], /⛔ blocked/);
    assert.equal(lines.at(-1), "  … 12 more");
    assert.deepEqual(workloadSectionLines(detail()), [WORKLOAD_NONE_LINE]);
    assert.equal(workloadUnknownLine("timeout"), WORKLOAD_UNKNOWN_LINE);
    assert.equal(workloadUnknownLine("peer-error", "\x1b[2Jpwned"), "workload  unknown (error: pwned)");
  });

  it("validates describe replies, caps entries with truncation counts, and classifies nacks safely", () => {
    assert.equal(validateDetail({ agents: [{ id: "a1", name: "w", state: "running", elapsed: "2m", purpose: "p" }, null], tasks: [], crons: [] }).malformed, false);
    assert.equal(validateDetail({ agents: [null], tasks: [], crons: [] }).malformed, true);
    assert.equal(validateDetail({ agents: 3 }).malformed, true);
    assert.equal(validateDetail({}).malformed, true);

    const many = Array.from({ length: DESCRIBE_MAX_ENTRIES + 5 }, (_, i) => ({ id: `t${i}`, status: "pending", subject: "s" }));
    const capped = validateDetail({ tasks: many });
    assert.equal(capped.detail.tasks.length, DESCRIBE_MAX_ENTRIES);
    assert.equal(capped.truncated.tasks, 5);

    assert.deepEqual(classifyNack("unknown type"), { ok: false, reason: "not-reported" });
    assert.deepEqual(classifyNack("malformed envelope"), { ok: false, reason: "peer-error", code: "malformed-envelope" });
    assert.equal(String(classifyNack("\x1b[2J odd").code).includes("\x1b"), false);
  });
});

describe("coms_describe is the only source of workload (#1083)", () => {
  const root = join(import.meta.dirname, "../../../extensions");
  let server: net.Server | undefined;
  let tmpDir: string | undefined;
  const sockets = new Set<net.Socket>();

  afterEach(async () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    if (server) { await new Promise<void>((r) => server!.close(() => r())).catch(() => {}); server = undefined; }
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } tmpDir = undefined; }
  });

  const listen = async (onConn: (s: net.Socket) => void): Promise<string> => {
    tmpDir = makeTempDir("coms-describe-");
    const p = join(tmpDir, "peer.sock");
    server = net.createServer((s) => { sockets.add(s); s.once("close", () => sockets.delete(s)); onConn(s); });
    await new Promise<void>((r) => server!.listen(p, () => r()));
    return p;
  };

  it("keeps workload modules free of filesystem access and handles describe replies, errors, timeouts, and oversize caps", async (t) => {
    for (const file of ["coms/coms-workload.ts", "coms/coms-describe.ts"]) {
      const src = readFileSync(join(root, file), "utf-8");
      assert.equal(/from\s+"node:fs|\bstatSync\b|\breadFileSync\b|\bexistsSync\b/.test(src), false);
    }
    assert.deepEqual(await requestDescribe(""), { ok: false, reason: "not-reported" });
    if (process.platform === "win32") return t.skip("unix sockets only");

    let nextReply: unknown = null;
    let staySilent = false;
    const ep = await listen((sock) => {
      sock.on("data", () => { if (!staySilent) sock.write(JSON.stringify(nextReply) + "\n"); });
    });

    const answered = detail({ agents: [{ id: "a1", name: "w", state: "running", elapsed: "1m", purpose: "p" }] });
    nextReply = { type: "describe_reply", msg_id: "x", detail: answered };
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000 }), { ok: true, detail: answered, truncated: { agents: 0, tasks: 0, crons: 0 } });

    nextReply = { type: "describe_reply", msg_id: "x", detail: { tasks: Array.from({ length: DESCRIBE_MAX_ENTRIES + 2 }, (_, i) => ({ id: String(i), status: "pending", subject: "s", blockedBy: [] })) } };
    const truncRes = await requestDescribe(ep, { timeoutMs: 1_000 });
    assert.equal(truncRes.ok && truncRes.truncated.tasks, 2);

    for (const bad of [{ type: "describe_reply", msg_id: "x", detail: { agents: 3 } }, { type: "describe_reply", msg_id: "x" }, { type: "describe_reply", msg_id: "x", detail: "nope" }, {}]) {
      nextReply = bad;
      assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000 }), { ok: false, reason: "malformed" });
    }

    nextReply = { type: "nack", msg_id: "x", error: "unknown type" };
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000 }), { ok: false, reason: "not-reported" });
    nextReply = { type: "describe_reply", msg_id: "x", detail: null };
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000 }), { ok: false, reason: "not-reported" });
    nextReply = { type: "nack", msg_id: "x", error: "malformed envelope" };
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 1_000 }), { ok: false, reason: "peer-error", code: "malformed-envelope" });
    nextReply = { type: "describe_reply", msg_id: "x", detail: { agents: [], tasks: [], crons: [], pad: "x".repeat(1024 * 1024 + 16) } };
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 2_000 }), { ok: false, reason: "oversize" });

    staySilent = true;
    assert.deepEqual(await requestDescribe(ep, { timeoutMs: 50 }), { ok: false, reason: "timeout" });
    assert.deepEqual(await requestDescribe(join(tmpDir!, "absent.sock"), { timeoutMs: 500 }), { ok: false, reason: "unreachable" });
  });
});
