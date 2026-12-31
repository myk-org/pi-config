/**
 * #1077 / #1084 / #1392 — peers overlay compose key, drilldown, multi-select delivery truth,
 * selection lifetime, scope toggle, and queue jump.
 */
import "../helpers/memory-machine.js";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";

import { openComsPeersOverlay, type ComsPeersOverlayDeps } from "../../../extensions/coms/coms-peers-ui.js";
import { openListDetailOverlay } from "../../../extensions/orchestrator/overlay-dashboard.js";
import { clearLogLevelCache, getPiLogPath, setGlobalSessionId } from "../../../extensions/shared/file-logger.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory, type FakeOverlayComponent } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

type Row = RegistryRow & { id: string };
type OpenOverlay = NonNullable<ComsPeersOverlayDeps["openOverlay"]>;

const worker: RegistryRow = {
  project: "repo", name: "worker", pid: 4242, cwd: "/repo", purpose: "builds things",
  endpoint: "/tmp/worker.sock", busy: false, queueDepth: 0, contextUsedPct: 10,
  startedAt: null, heartbeatAt: null, origin: "user", createdBy: null,
};

const peer = (name: string): Row => ({ ...worker, name, endpoint: `/tmp/${name}.sock`, id: `repo:${name}\0/tmp/${name}.sock` });

function typeText(comp: FakeOverlayComponent, text: string): void {
  for (const ch of text) {
    comp.handleInput?.(ch);
  }
}

async function flushAsync(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

/** Drive a single live `/coms` overlay session without calling `ctx.ui.input` (throws if called). */
async function driveComsOverlay(
  deps: Partial<ComsPeersOverlayDeps> & { listPeers: ComsPeersOverlayDeps["listPeers"] },
  script: (comp: FakeOverlayComponent, render: () => string) => Promise<void>,
) {
  const notifications: string[] = [];
  let opened = 0;
  let inputCalls = 0;
  let scriptError: unknown;
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    opened += 1;
    return new Promise<T>((resolve) => {
      let settled = false;
      const comp = factory(fakeTui({ rows: 24 }), fakeTheme(), fakeKeybindings(), (val) => {
        if (settled) return;
        settled = true;
        comp.dispose?.();
        resolve(val);
      }) as FakeOverlayComponent;
      void (async () => {
        try {
          await script(comp, () => comp.render(100).join("\n"));
        } catch (err) {
          scriptError = err;
        } finally {
          for (let i = 0; i < 4 && !settled; i++) {
            comp.handleInput?.("\x1b");
            await flushAsync(2);
          }
        }
      })();
    });
  }) satisfies ExtensionUIContext["custom"];

  const ctx = fakeCommandCtx({
    notify: (message: string) => notifications.push(message),
    input: async () => {
      inputCalls++;
      throw new Error("ctx.ui.input must not be called by /coms in-overlay composer");
    },
    custom,
  });

  await openComsPeersOverlay(ctx, {
    killPeer: () => "k",
    killAll: () => "k",
    ...deps,
  });
  if (scriptError) throw scriptError;
  return { notifications, openedCount: opened, inputCalls };
}

function makeCtx(keys: string[], reopenedKeys: string[] = []) {
  const notifications: string[] = [];
  let opened = 0;
  let inputCalls = 0;
  const custom = (<T,>(factory: FakeCustomFactory<T>) => {
    opened += 1;
    if (opened > 2 || (opened > 1 && reopenedKeys.length === 0)) return Promise.resolve(null as never);
    return fakeCustom(factory, opened === 1 ? keys : reopenedKeys);
  }) satisfies ExtensionUIContext["custom"];
  return {
    notifications, openedCount: () => opened, inputCalls: () => inputCalls,
    ctx: fakeCommandCtx({
      notify: (message: string) => notifications.push(message),
      input: async () => {
        inputCalls++;
        throw new Error("ctx.ui.input must not be called by /coms in-overlay composer");
      },
      custom,
    }),
  };
}

describe("openComsPeersOverlay compose, drilldown, scope & queue (#1077, #1084, #1392, #2030)", () => {
  it("sanitizes row labels preserving raw identity, sends trimmed line in-overlay, skips blank/Esc/no-tellPeer, and sanitizes failure notices", async () => {
    const raw = { ...worker, name: "raw\u001b[2Jname", project: "repo\u0007" };
    await openComsPeersOverlay(fakeCommandCtx({}), {
      listPeers: () => [raw], killPeer: () => "", killAll: () => "",
      openOverlay: async (_c: any, o: any) => {
        const row = o.listSpec.listItems()[0];
        const parts = o.listSpec.rowParts(row, { fg: (_col: string, v: string) => v });
        assert.equal(parts.title, "rawname");
        assert.equal(parts.idLabel, "");
        assert.equal(row.name, raw.name);
      },
    });

    const sent: any[] = [];
    let composerFrame = "";
    let afterSendFrame = "";
    const ok = await driveComsOverlay(
      { listPeers: () => [worker], tellPeer: async (r) => { sent.push(r); return { ok: true } as const; } },
      async (comp, render) => {
        comp.handleInput?.("m");
        composerFrame = render();
        typeText(comp, "  ship it  ");
        comp.handleInput?.("\r");
        await flushAsync();
        afterSendFrame = render();
      },
    );
    assert.equal(ok.openedCount, 1, "send message must stay inside single ctx.ui.custom overlay");
    assert.equal(ok.inputCalls, 0);
    assert.match(composerFrame, /Message worker \(sent as you\)/);
    assert.deepEqual(sent, [{ target: "worker", prompt: "ship it", project: "repo", expectedEndpoint: worker.endpoint }]);
    assert.match(ok.notifications[0], /sent 1 peer/);
    assert.match(afterSendFrame, /sent 1 peer/, "inline confirmation notice renders inside /coms overlay");

    // Blank line & Esc cancel & missing tellPeer send nothing (all in single overlay)
    const blank = await driveComsOverlay(
      { listPeers: () => [worker], tellPeer: async () => { assert.fail("must not send"); } },
      async (comp, render) => {
        comp.handleInput?.("m");
        typeText(comp, "   ");
        comp.handleInput?.("\r");
        await flushAsync();
        assert.match(render(), /Coms peers/, "blank Enter returns to peer list inside same overlay");
        comp.handleInput?.("m");
        typeText(comp, "draft");
        comp.handleInput?.("\x1b");
        await flushAsync();
        assert.match(render(), /Coms peers/, "Esc cancels composer cleanly inside same overlay");
      },
    );
    assert.equal(blank.openedCount, 1);
    assert.equal(blank.inputCalls, 0);

    const noTell = await driveComsOverlay(
      { listPeers: () => [worker] },
      async (comp, render) => {
        comp.handleInput?.("m");
        assert.doesNotMatch(render(), /Message worker/);
      },
    );
    assert.equal(noTell.openedCount, 1);
    assert.equal(noTell.inputCalls, 0);

    // Hostile error text sanitized before notify
    const fail = await driveComsOverlay(
      {
        listPeers: () => [worker],
        tellPeer: async () => ({ ok: false, code: "send-failed", reason: "failed: \u001b[2J\u0007boom" }) as const,
      },
      async (comp) => {
        comp.handleInput?.("m");
        typeText(comp, "hi");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(fail.openedCount, 1);
    assert.equal(fail.inputCalls, 0);
    assert.equal(/[\u001b\u0007]/.test(fail.notifications[0]), false);
    assert.equal(fail.notifications[0].startsWith("\u26a0"), true);
  });

  it("reports delivery truth for partial failures, inactive coms, departed peers, thrown sends, and multi-select dedupe", async () => {
    // Partial failure via Space multi-select
    const partial = await driveComsOverlay(
      {
        listPeers: () => [peer("alpha"), peer("beta"), peer("gamma")],
        tellPeer: async (r) => (r.target === "beta" ? { ok: false, code: "send-failed", reason: "gone" } as const : { ok: true } as const),
      },
      async (comp) => {
        comp.handleInput?.(" ");
        comp.handleInput?.("j");
        comp.handleInput?.(" ");
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(partial.openedCount, 1);
    assert.equal(partial.inputCalls, 0);
    assert.match(partial.notifications[0], /sent 1 of 2 · failed 1: beta/);

    // Inactive coms
    const inact = await driveComsOverlay(
      {
        listPeers: () => [peer("alpha"), peer("beta")],
        tellPeer: async () => ({ ok: false, code: "coms-inactive", reason: "inactive" }) as const,
      },
      async (comp) => {
        comp.handleInput?.(" ");
        comp.handleInput?.("j");
        comp.handleInput?.(" ");
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(inact.openedCount, 1);
    assert.match(inact.notifications[0], /sent 0 of 2 · failed 2: alpha, beta/);

    // Departed peer mixed: tick alpha + beta, then beta leaves before 'm'
    let mixPeers = [peer("alpha"), peer("beta")];
    const depMix = await driveComsOverlay(
      { listPeers: () => mixPeers, tellPeer: async () => ({ ok: true }) as const },
      async (comp, render) => {
        comp.handleInput?.(" ");
        comp.handleInput?.("j");
        comp.handleInput?.(" ");
        mixPeers = [peer("alpha")]; // beta leaves before 'm'
        comp.handleInput?.("m");
        assert.match(render(), /Departed before sending: beta/);
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(depMix.openedCount, 1);
    assert.match(depMix.notifications[0], /sent 1 of 2 · 1 peer left before sending: beta/);

    // All selected peers departed before 'm': never open composer, emit error notice inline
    let allPeers = [peer("alpha"), peer("beta"), peer("gamma")];
    const depAll = await driveComsOverlay(
      { listPeers: () => allPeers, tellPeer: async () => { throw new Error("never"); } },
      async (comp, render) => {
        comp.handleInput?.("j"); // beta
        comp.handleInput?.(" ");
        comp.handleInput?.("j"); // gamma
        comp.handleInput?.(" ");
        allPeers = [peer("alpha")]; // beta and gamma both leave
        comp.handleInput?.("m");
        assert.doesNotMatch(render(), /Enter send/, "must not open composer when all targets departed");
      },
    );
    assert.equal(depAll.openedCount, 1);
    assert.equal(depAll.inputCalls, 0);
    assert.match(depAll.notifications[0], /nothing sent .*2 peers left before sending: beta, gamma/);

    // Stopped-peer-only compose warns inline without opening composer or exiting overlay
    const stoppedOnly = await driveComsOverlay(
      {
        listPeers: () => [],
        listStoppedPeers: () => [{ ...worker, name: "sleeping", endpoint: "", stopped: true }],
        tellPeer: async () => { assert.fail("must not send to stopped peer"); },
      },
      async (comp, render) => {
        comp.handleInput?.("m");
        const frame = render();
        assert.doesNotMatch(frame, /Enter send/, "must not open composer for stopped-only peer");
        assert.match(frame, /Cannot message stopped peer.*sleeping/, "warning notice renders inline");
      },
    );
    assert.equal(stoppedOnly.openedCount, 1);
    assert.equal(stoppedOnly.inputCalls, 0);

    // Thrown send reported without crash
    const thrown = await driveComsOverlay(
      { listPeers: () => [peer("alpha")], tellPeer: async () => { throw new Error("socket exploded"); } },
      async (comp) => {
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(thrown.openedCount, 1);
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

    // Selection clears after send attempt inside single overlay
    const three = ["alpha", "beta", "gamma"].map((n) => ({ ...worker, name: n, endpoint: `/tmp/${n}.sock` }));
    const killedAfterSend: string[] = [];
    const sendRes = await driveComsOverlay(
      {
        listPeers: () => three,
        killPeer: (r) => { killedAfterSend.push(r.name); return "k"; },
        killAll: () => "a",
        tellPeer: async () => ({ ok: true }) as const,
      },
      async (comp) => {
        comp.handleInput?.(" "); // tick alpha
        comp.handleInput?.("j"); // focus beta
        comp.handleInput?.(" "); // tick beta
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
        // Focus is still on beta; move down to gamma and press 'x' -> only gamma killed (ticks cleared!)
        comp.handleInput?.("j");
        comp.handleInput?.("x");
      },
    );
    assert.equal(sendRes.openedCount, 1);
    assert.deepEqual(killedAfterSend, ["gamma"]);

    // Selection preserved after Esc cancel inside single overlay
    const killedAfterCancel: string[] = [];
    const cancelRes = await driveComsOverlay(
      {
        listPeers: () => three,
        killPeer: (r) => { killedAfterCancel.push(r.name); return "k"; },
        killAll: () => "a",
        tellPeer: async () => { assert.fail("never"); },
      },
      async (comp) => {
        comp.handleInput?.(" "); // tick alpha
        comp.handleInput?.("j"); // focus beta
        comp.handleInput?.(" "); // tick beta
        comp.handleInput?.("m");
        comp.handleInput?.("\x1b"); // cancel composer
        await flushAsync();
        comp.handleInput?.("j"); // focus gamma
        comp.handleInput?.("x"); // kills ticked alpha & beta!
      },
    );
    assert.equal(cancelRes.openedCount, 1);
    assert.deepEqual(killedAfterCancel, ["alpha", "beta"]);

    // Same-name replacement does not inherit previous session's tick
    let current = three[0], oldId = "", reopened: any, calls = 0;
    const rep = makeCtx(["m", "\x1b", "close"]);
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
    await openComsPeersOverlay(makeCtx(["f", "close"]).ctx, { listPeers: (s) => { scopes.push(s); return [worker]; }, killPeer: () => "k", killAll: () => "a" });
    assert.ok(scopes.includes("project") && scopes.includes("all"));
    let queueOpens = 0;
    await openComsPeersOverlay(makeCtx(["q"], ["close"]).ctx, { listPeers: () => [worker], killPeer: () => "k", killAll: () => "a", openQueue: async () => { queueOpens++; } });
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
    await driveComsOverlay(
      { listPeers: () => [peer("alpha")], tellPeer: async () => ({ ok: true }) as const },
      async (comp) => {
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    assert.equal(readFailLines().length, beforeCount);

    await driveComsOverlay(
      { listPeers: () => [peer("alpha")], tellPeer: async () => { throw new Error("socket exploded"); } },
      async (comp) => {
        comp.handleInput?.("m");
        typeText(comp, "go");
        comp.handleInput?.("\r");
        await flushAsync();
      },
    );
    const lines = readFailLines();
    assert.equal(lines.length, beforeCount + 1);
    assert.match(lines.at(-1)!, /\[error\].*"code":"threw"/);
    assert.equal(lines.at(-1)!.includes("socket exploded"), false);
  });
});
