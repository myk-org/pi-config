/** #1956 — MachinesPanel asks before a forced restart of machines with active peers. */

import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import * as rootReact from "react";
import { createServer, type ViteDevServer } from "vite";
import * as pidashReact from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { act, createElement } from "../../../extensions/pidash/pidash-ui/node_modules/react/index.js";
import { createRoot, type Root } from "../../../extensions/pidash/pidash-ui/node_modules/react-dom/client.js";
import { elements, installReactDomShim } from "./react-dom-shim.mjs";

describe("PiDash MachinesPanel Sync Rex UI (#1956)", () => {
  let vite: ViteDevServer;
  let MachinesPanel: any;
  const mounted: Root[] = [];
  let savedFetch: typeof globalThis.fetch;

  before(async () => {
    savedFetch = globalThis.fetch;
    const rootInternals = (rootReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    const pidashInternals = (pidashReact as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    for (const key of ["H", "A", "T"]) {
      Object.defineProperty(rootInternals, key, {
        configurable: true,
        get: () => pidashInternals[key],
        set: (value) => {
          pidashInternals[key] = value;
        },
      });
    }
    vite = await createServer({
      root: path.resolve("extensions/pidash/pidash-ui"),
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
    });
    ({ MachinesPanel } = await vite.ssrLoadModule("/src/components/MachinesPanel.tsx"));
  });

  after(async () => {
    globalThis.fetch = savedFetch;
    await vite.close();
  });

  afterEach(async () => {
    while (mounted.length) {
      await act(async () => {
        mounted.pop()!.unmount();
      });
    }
    globalThis.fetch = savedFetch;
  });

  function sampleMachinesResponse(overrides: Record<string, unknown> = {}) {
    return {
      enabled: true,
      inRex: true,
      podmanTargetImage: "localhost/pi-peer:abc123",
      machines: [
        {
          alias: "build-host",
          host: "10.20.30.44",
          port: 22,
          user: "dev",
          backend: "podman",
          maxPeers: 4,
          enabled: true,
          hasToken: true,
          createdAt: "2026-12-21T00:00:00.000Z",
          activePeers: 1,
          versionMismatch: true,
          channel: "preview",
          userAction: {
            title: "Rex version mismatch (local 1.1.0-preview.1 vs remote 1.0.1)",
            reason: "version_mismatch",
            summary: "Upgrade remote Rex so both ends match.",
            steps: ["Click Sync Rex", "Verify via rex -S ssh://dev@10.20.30.44 whoami --json"],
            command: "rex server install --channel preview ssh://dev@10.20.30.44",
          },
          rexStatus: {
            ok: false,
            target: "ssh://dev@10.20.30.44",
            localOk: true,
            remoteOk: true,
            missing: "none",
            localVersion: "rex 1.1.0-preview.1",
            remoteVersion: "1.0.1",
            localNormalizedVersion: "1.1.0-preview.1",
            remoteNormalizedVersion: "1.0.1",
            versionMismatch: true,
            channel: "preview",
            apiRev: 31,
            error: "Rex version mismatch on ssh://dev@10.20.30.44",
          },
          livePeers: [],
          ...overrides,
        },
      ],
    };
  }

  async function mountMachinesPanel(apiPayload: Record<string, unknown> = sampleMachinesResponse()) {
    const { container } = installReactDomShim();
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => apiPayload,
    })) as unknown as typeof fetch;

    const sent: any[] = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    let listener: ((ev: any) => void) | null = null;
    const root = createRoot(container);
    mounted.push(root);

    await act(async () => {
      root.render(
        createElement(MachinesPanel, {
          open: true,
          notify: (msg: string, level?: string) => notices.push({ msg, level }),
          sendRaw: (data: object) => sent.push(data),
          onMessage: (handler: (ev: any) => void) => {
            listener = handler;
            return () => {
              listener = null;
            };
          },
        }),
      );
    });
    // Flush initial fetch microtasks
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    const emit = async (ev: any) => {
      await act(async () => {
        listener?.(ev);
      });
    };
    return { container, sent, notices, emit };
  }

  it("handles active_peers restart_required with explicit Force Restart confirmation and re-calls sync_rex with forceRestart: true", async () => {
    const view = await mountMachinesPanel();
    const syncBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn",
    );
    assert.ok(syncBtn, "Sync Rex button should render");

    await act(async () => {
      syncBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].type, "machines-action");
    assert.equal(view.sent[0].action, "sync_rex");
    assert.deepEqual(view.sent[0].params, { alias: "build-host" });

    // Hub responds with restart_required due to active supervised peers
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: false,
        alias: "build-host",
        target: "ssh://dev@10.20.30.44",
        status: "restart_required",
        reason: "active_peers",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.0.1",
        channel: "preview",
        restarted: false,
        activePeers: ["feat-worker-1", "feat-worker-2"],
        userAction: {
          title: "Active supervised COMS peers running on build-host",
          reason: "active_peers",
          summary: "Restarting Rex tears down active peer blocks.",
          steps: ["Stop feat-worker-1, feat-worker-2", "Or confirm Force Restart"],
          command: "rex server install --channel preview ssh://dev@10.20.30.44",
        },
        durationMs: 10,
      },
    });

    const confirmBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-force-restart-confirm-build-host",
    );
    assert.ok(confirmBox, "Force Restart confirmation box should appear");
    assert.match(confirmBox!.textContent, /feat-worker-1, feat-worker-2/);

    const forceBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-force-restart-btn-build-host",
    );
    assert.ok(forceBtn, "Force Restart button should render");

    await act(async () => {
      forceBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 2);
    assert.equal(view.sent[1].action, "sync_rex");
    assert.deepEqual(view.sent[1].params, { alias: "build-host", forceRestart: true });

    // Hub responds with synced -> clears Force Restart confirmation and notifies success
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[1].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: true,
        alias: "build-host",
        target: "ssh://dev@10.20.30.44",
        status: "synced",
        reason: "synced",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.1.0-preview.1",
        channel: "preview",
        restarted: true,
        userAction: null,
        rexStatus: {
          ok: true,
          target: "ssh://dev@10.20.30.44",
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: "rex 1.1.0-preview.1",
          remoteVersion: "1.1.0-preview.1",
          versionMismatch: false,
          channel: "preview",
          apiRev: 57,
          error: null,
          userAction: null,
        },
        durationMs: 25,
      },
    });

    const confirmAfter = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-force-restart-confirm-build-host",
    );
    assert.equal(confirmAfter, undefined, "Force Restart confirmation must close after sync succeeds");
    assert.ok(view.notices.some((n) => /Synced Rex on build-host/.test(n.msg)));
  });
});
