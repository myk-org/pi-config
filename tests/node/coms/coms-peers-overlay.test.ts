/**
 * #1077 / #1084 / #1392 — peers overlay compose key, drilldown, multi-select delivery truth,
 * selection lifetime, scope toggle, and queue jump.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";

import { openComsPeersOverlay, type ComsPeersOverlayDeps } from "../../../extensions/coms/coms-peers-ui.js";
import { openListDetailOverlay } from "../../../extensions/orchestrator/overlay-dashboard.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory } from "../helpers/fake-extension-ctx.js";

type Row = RegistryRow & { id: string };
type OpenOverlay = NonNullable<ComsPeersOverlayDeps["openOverlay"]>;

const worker: RegistryRow = {
  project: "repo", name: "worker", pid: 4242, cwd: "/repo", purpose: "builds things",
  endpoint: "/tmp/worker.sock", busy: false, queueDepth: 0, contextUsedPct: 10,
  startedAt: null, heartbeatAt: null, origin: "user", createdBy: null,
};

const peer = (name: string): Row => ({ ...worker, name, endpoint: `/tmp/${name}.sock`, id: `repo:${name}` });

function makeCtx(keys: string[], typed: string | undefined, reopenedKeys: string[] = []) {
  const inputTitles: string[] = [];
  const notifications: string[] = [];
  let opened = 0;
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    opened += 1;
    if (opened > 2 || (opened > 1 && reopenedKeys.length === 0)) return Promise.resolve(null as never);
    return fakeCustom(factory, opened === 1 ? keys : reopenedKeys);
  }) satisfies ExtensionUIContext["custom"];
  return {
    inputTitles, notifications, openedCount: () => opened,
    ctx: fakeCommandCtx({
      notify: (message: string) => notifications.push(message),
      input: async (title: string) => { inputTitles.push(title); return typed; },
      custom,
    }),
  };
}

async function driveCompose(rows: Row[], selected: Row[], missing: string[], deps: Partial<Parameters<typeof openComsPeersOverlay>[1]>) {
  const { ctx, notifications, inputTitles } = makeCtx([], "go");
  let called = false;
  await openComsPeersOverlay(ctx, {
    listPeers: () => rows, killPeer: () => "k", killAll: () => "k",
    openOverlay: async (_c: any, options: any) => { if (!called) { called = true; options.listSpec.onCompose(selected, missing); } },
    ...deps,
  } as any);
  return { ctx, notifications, inputTitles };
}

describe("openComsPeersOverlay compose, drilldown, scope & queue (#1077, #1084, #1392)", () => {
  it("sanitizes row labels preserving raw identity, sends trimmed line, skips blank/no-tellPeer, and sanitizes failure notices", async () => {
    const raw = { ...worker, name: "raw\u001b[2Jname", project: "repo\u0007" };
    await openComsPeersOverlay(fakeCommandCtx({}), {
      listPeers: () => [raw], killPeer: () => "", killAll: () => "",
      openOverlay: async (_c: any, o: any) => {
        const row = o.listSpec.listItems()[0];
        const parts = o.listSpec.rowParts(row, { fg: (_col: string, v: string) => v });
        assert.equal(parts.title, "rawname");
        assert.equal(parts.idLabel, "repo");
        assert.equal(row.name, raw.name);
      },
    });

    const sent: any[] = [];
    const ok = makeCtx(["m"], "  ship it  ");
    await openComsPeersOverlay(ok.ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "k", tellPeer: async (r) => { sent.push(r); return { ok: true } as const; } });
    assert.deepEqual(sent, [{ target: "worker", prompt: "ship it", project: "repo", expectedEndpoint: worker.endpoint }]);
    assert.equal(ok.openedCount(), 2);
    assert.match(ok.notifications[0], /sent 1 peer/);

    // Blank line & missing tellPeer send nothing
    const blank = makeCtx(["m"], "   ");
    await openComsPeersOverlay(blank.ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "k", tellPeer: async () => { assert.fail("must not send"); } });
    assert.equal(blank.openedCount(), 2);
    const noTell = makeCtx(["m", "close"], "ignored");
    await openComsPeersOverlay(noTell.ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "k" });
    assert.deepEqual(noTell.inputTitles, []);

    // Hostile error text sanitized before notify
    const fail = makeCtx(["m"], "hi");
    await openComsPeersOverlay(fail.ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "k", tellPeer: async () => ({ ok: false, code: "send-failed", reason: "failed: \u001b[2J\u0007boom" }) as const });
    assert.equal(/[\u001b\u0007]/.test(fail.notifications[0]), false);
    assert.equal(fail.notifications[0].startsWith("\u26a0"), true);
  });

  it("reports delivery truth for partial failures, inactive coms, departed peers, thrown sends, and multi-select dedupe", async () => {
    // Partial failure via Space multi-select
    const partial = makeCtx([" ", "j", " ", "m"], "go");
    await openComsPeersOverlay(partial.ctx, {
      listPeers: () => [peer("alpha"), peer("beta"), peer("gamma")], killPeer: () => "k", killAll: () => "k",
      tellPeer: async (r) => (r.target === "beta" ? { ok: false, code: "send-failed", reason: "gone" } as const : { ok: true } as const),
    });
    assert.match(partial.notifications[0], /sent 1 of 2 · failed 1: beta/);

    // Inactive coms
    const targets = [peer("alpha"), peer("beta")];
    const inact = await driveCompose(targets, targets, [], { tellPeer: async () => ({ ok: false, code: "coms-inactive", reason: "inactive" }) as const });
    assert.match(inact.notifications[0], /sent 0 of 2 · failed 2: alpha, beta/);

    // Departed peer mixed + all departed (no prompt dialog)
    const depMix = await driveCompose([peer("alpha")], [peer("alpha")], ["repo:beta\0/tmp/beta.sock"], { tellPeer: async () => ({ ok: true }) as const });
    assert.match(depMix.notifications[0], /sent 1 of 2 · 1 peer left before sending: beta/);
    const depAll = await driveCompose([peer("alpha")], [], ["repo:beta", "repo:gamma"], { tellPeer: async () => { throw new Error("never"); } });
    assert.deepEqual(depAll.inputTitles, []);
    assert.match(depAll.notifications[0], /nothing sent .*2 peers left before sending: beta, gamma/);

    // Thrown send reported without crash
    const thrown = await driveCompose([peer("alpha")], [peer("alpha")], [], { tellPeer: async () => { throw new Error("socket exploded"); } });
    assert.match(thrown.notifications[0], /sent 0 of 1 · failed 1: alpha \(socket exploded\)/);
  });

  it("preserves ticks across drilldown & cancel, clears ticks after send, rejects same-name replacement ticks, and toggles scope/queue", async () => {
    // Drilldown opens peer sections, keeps ticks on return, and restores focus
    const opened: any[] = [];
    const described: string[] = [];
    const rows = ["alpha", "beta"].map((n) => ({ ...worker, name: n, endpoint: `/tmp/${n}.sock`, id: `repo:${n}\0/tmp/${n}.sock` }));
    await openComsPeersOverlay(fakeCommandCtx({ notify() {} }), {
      listPeers: () => rows, killPeer: () => "k", killAll: () => "k",
      describePeer: async (r) => { described.push(r.name); return { ok: false, reason: "not-reported" }; },
      openOverlay: (async (_c: any, o: any) => {
        opened.push(o);
        if (opened.length === 1) {
          const items = o.listSpec.listItems();
          o.listSpec.onSelectionChange(items.map((x: Row) => x.id));
          o.listSpec.onSelect(items[0]);
        }
      }) as OpenOverlay,
    });
    assert.deepEqual(described, ["alpha"]);
    assert.equal(opened[1].listSpec.listItems()[0].label, "peer info");
    assert.deepEqual(opened[2].initialSelectionIds, opened[2].listSpec.listItems().map((x: Row) => x.id));

    // Selection clears after send attempt, preserved on cancel/blank
    const three = ["alpha", "beta", "gamma"].map((n) => ({ ...worker, name: n, endpoint: `/tmp/${n}.sock` }));
    const killedAfterSend: string[] = [];
    await openComsPeersOverlay(makeCtx([" ", "j", " ", "m"], "go", ["j", "j", "x", "close"]).ctx, {
      listPeers: () => three, killPeer: (r) => { killedAfterSend.push(r.name); return "k"; }, killAll: () => "a", tellPeer: async () => ({ ok: true }) as const,
    });
    assert.deepEqual(killedAfterSend, ["gamma"]);

    const killedAfterCancel: string[] = [];
    await openComsPeersOverlay(makeCtx([" ", "j", " ", "m"], undefined, ["j", "j", "x", "close"]).ctx, {
      listPeers: () => three, killPeer: (r) => { killedAfterCancel.push(r.name); return "k"; }, killAll: () => "a", tellPeer: async () => { assert.fail("never"); },
    });
    assert.deepEqual(killedAfterCancel, ["alpha", "beta"]);

    // Same-name replacement does not inherit previous session's tick
    let current = three[0], oldId = "", reopened: any, calls = 0;
    const rep = makeCtx(["m"], "go");
    await openComsPeersOverlay(rep.ctx, {
      listPeers: () => [current], killPeer: () => "k", killAll: () => "a",
      tellPeer: async () => { assert.fail("replacement must not receive message"); },
      openOverlay: async (_c: any, o: any) => {
        if (++calls === 1) { const r = o.listSpec.listItems()[0]; oldId = r.id; o.listSpec.onSelectionChange([r.id]); o.listSpec.onSelect(r); }
        else if (calls === 2) current = { ...current, endpoint: "/tmp/replacement.sock" };
        else if (calls === 3) { reopened = o; await openListDetailOverlay(rep.ctx, o); }
      },
    });
    assert.notEqual(reopened.listSpec.listItems()[0].id, oldId);
    assert.equal(reopened.initialSelectionIds.includes(reopened.listSpec.listItems()[0].id), false);

    // Scope toggle (f) and queue overlay (q)
    const scopes: Array<string | undefined> = [];
    await openComsPeersOverlay(makeCtx(["f", "close"], undefined).ctx, { listPeers: (s) => { scopes.push(s); return [worker]; }, killPeer: () => "k", killAll: () => "a" });
    assert.ok(scopes.includes("project") && scopes.includes("all"));
    let queueOpens = 0;
    await openComsPeersOverlay(makeCtx(["q"], undefined, ["close"]).ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "a", openQueue: async () => { queueOpens++; } });
    assert.equal(queueOpens, 1);
  });
});

describe("overlay_tell_failed error logging (#1084)", () => {
  let savedHome: string | undefined, savedUserProfile: string | undefined;
  before(() => {
    savedHome = process.env.HOME; savedUserProfile = process.env.USERPROFILE;
    const dir = makeTempDir("pi-coms-tell-log-");
    process.env.HOME = dir; process.env.USERPROFILE = dir;
    process.env.PI_LOG_COMS_PEERS_UI = "debug";
    setGlobalSessionId("coms-tell-log");
    clearLogLevelCache();
  });
  after(() => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    delete process.env.PI_LOG_COMS_PEERS_UI;
    clearLogLevelCache();
  });

  it("logs one error-level overlay_tell_failed with code only (no raw error text) and stays silent on success", async () => {
    const readFailLines = () => {
      const p = getPiLogPath("coms-peers-ui")!;
      return (existsSync(p) ? readFileSync(p, "utf-8") : "").split("\n").filter((l) => l.includes("overlay_tell_failed"));
    };
    const beforeCount = readFailLines().length;
    await driveCompose([peer("alpha")], [peer("alpha")], [], { tellPeer: async () => ({ ok: true }) as const });
    assert.equal(readFailLines().length, beforeCount);

    await driveCompose([peer("alpha")], [peer("alpha")], [], { tellPeer: async () => { throw new Error("socket exploded"); } });
    const lines = readFailLines();
    assert.equal(lines.length, beforeCount + 1);
    assert.match(lines.at(-1)!, /\[error\].*"code":"threw"/);
    assert.equal(lines.at(-1)!.includes("socket exploded"), false);
  });
});
