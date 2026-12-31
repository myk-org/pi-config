/**
 * #1077 / #1084 / #1392 — peers overlay compose key, drilldown, multi-select delivery truth,
 * selection lifetime, scope toggle, and queue jump.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { openComsPeersOverlay, type ComsPeersOverlayDeps } from "../../../extensions/coms/coms-peers-ui.js";
import { openListDetailOverlay } from "../../../extensions/orchestrator/overlay-dashboard.js";
import type { RegistryRow } from "../../../extensions/coms/coms-peers.js";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { fakeCommandCtx, fakeCustom, type FakeCustomFactory, type FakeOverlayComponent } from "../helpers/fake-extension-ctx.js";
import { fakeKeybindings, fakeTheme, fakeTui } from "../helpers/fake-tui.js";

const worker: RegistryRow = {
  project: "repo", name: "worker", pid: 4242, cwd: "/repo", purpose: "builds things",
  endpoint: "/tmp/worker.sock", busy: false, queueDepth: 0, contextUsedPct: 10,
  startedAt: null, heartbeatAt: null, origin: "user", createdBy: null,
};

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
  it("clears ticks after send, keeps them on cancel, and rejects ticks of a same-name replacement", async () => {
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
  });
});
