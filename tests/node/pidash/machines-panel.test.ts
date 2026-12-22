/**
 * Unit tests for PiDash MachinesPanel Rex version mismatch, collapsible User Action,
 * Sync Rex flow, and explicit Force Restart confirmation (#1956).
 */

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
      server: { middlewareMode: true },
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
          alias: "mediaserver",
          host: "192.168.10.44",
          port: 22,
          user: "myakove",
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
            steps: ["Click Sync Rex", "Verify via rex -S ssh://myakove@192.168.10.44 whoami --json"],
            command: "rex server install --channel preview ssh://myakove@192.168.10.44",
          },
          rexStatus: {
            ok: false,
            target: "ssh://myakove@192.168.10.44",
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
            error: "Rex version mismatch on ssh://myakove@192.168.10.44",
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

  it("renders mismatch badge and collapsible-by-default User Action with Copy buttons", async () => {
    const view = await mountMachinesPanel();
    const badge = elements(view.container, "span").find(
      (el) => el.getAttribute("data-testid") === "rex-mismatch-badge-mediaserver",
    );
    assert.ok(badge, "mismatch badge should render");
    assert.match(badge!.textContent, /Rex mismatch/);

    const toggleBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-user-action-toggle-mediaserver",
    );
    assert.ok(toggleBtn, "user action toggle should render");
    assert.equal(toggleBtn!.getAttribute("aria-expanded"), "false", "user action starts collapsed");

    const userActionBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-user-action-mediaserver",
    )!;
    assert.ok(
      elements(userActionBox, "button").some((b) => /Copy/i.test(b.textContent)),
      "collapsed User Action header must include a visible Copy button",
    );

    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(toggleBtn!.getAttribute("aria-expanded"), "true");
    assert.match(userActionBox.textContent, /Upgrade remote Rex so both ends match\./);
    assert.match(userActionBox.textContent, /rex server install --channel preview ssh:\/\/myakove@192\.168\.10\.44/);
    assert.ok(
      elements(userActionBox, "button").some((b) => /Copy command/i.test(b.textContent)),
      "expanded User Action must include a Copy command button",
    );
  });

  function sampleLocalOutdatedMachine() {
    const localUpgradeCmd =
      'TMP=$(mktemp /tmp/rex-install.XXXXXX.sh) && curl -fsSL https://pkgs.superlogical.com/rex/install.sh -o "$TMP" && sh "$TMP" --channel preview; rm -f -- "$TMP"';
    const localOutdatedAction = {
      title: "Local hub Rex is outdated (supports API 0..57, remote requires 64)",
      reason: "local_outdated",
      summary: "Upgrade Rex on the local hub host to restore compatibility.",
      steps: ["Upgrade Rex on the local hub host (preview channel)", "Verify both ends are compatible"],
      command: localUpgradeCmd,
    };
    return sampleMachinesResponse({
      versionMismatch: true,
      channel: "preview",
      userAction: localOutdatedAction,
      rexStatus: {
        ok: false,
        target: "ssh://myakove@192.168.10.44",
        localOk: true,
        remoteOk: true,
        missing: "none",
        localVersion: "rex 1.1.0-preview.1",
        remoteVersion: "1.1.0-preview.2",
        localNormalizedVersion: "1.1.0-preview.1",
        remoteNormalizedVersion: "1.1.0-preview.2",
        versionMismatch: true,
        channel: "preview",
        apiRev: 64,
        localApiRev: 57,
        localSupportedApiMin: 0,
        localSupportedApiMax: 57,
        userAction: localOutdatedAction,
        error: "Local hub Rex is outdated",
      },
    });
  }

  it("hides Sync Rex behind the Hub Rex outdated badge when local_outdated (#2015)", async () => {
    const view = await mountMachinesPanel(sampleLocalOutdatedMachine());

    const badge = elements(view.container, "span").find(
      (el) => el.getAttribute("data-testid") === "rex-mismatch-badge-mediaserver",
    );
    assert.ok(badge, "outdated badge should render");
    assert.match(badge!.textContent, /Hub Rex outdated/);

    const syncBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn",
    );
    assert.equal(syncBtn, undefined, "Sync Rex button must be hidden when local hub is outdated");

    const checkBtn = elements(view.container, "button").find((el) => /Check Rex/.test(el.textContent));
    assert.ok(checkBtn, "Check Rex button must stay visible");
  });

  it("shows collapsible local_outdated User Action with copy controls (#2015)", async () => {
    const view = await mountMachinesPanel(sampleLocalOutdatedMachine());

    const toggleBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-user-action-toggle-mediaserver",
    );
    assert.ok(toggleBtn, "local_outdated user action toggle should render");
    assert.equal(toggleBtn!.getAttribute("aria-expanded"), "false", "user action starts collapsed");

    const userActionBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-user-action-mediaserver",
    )!;
    assert.ok(
      elements(userActionBox, "button").some((b) => /^Copy$/i.test(b.textContent.trim())),
      "collapsed local_outdated User Action must include a Copy button",
    );

    await act(async () => {
      toggleBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(toggleBtn!.getAttribute("aria-expanded"), "true");
    assert.match(userActionBox.textContent, /Upgrade Rex on the local hub host to restore compatibility\./);
    assert.match(userActionBox.textContent, /--channel preview/);
    assert.ok(
      elements(userActionBox, "button").some((b) => /Copy command/i.test(b.textContent)),
      "expanded local_outdated User Action must include a Copy command button",
    );
  });

  it("clears stale local_outdated state once Check Rex returns a healthy probe (#2015)", async () => {
    const view = await mountMachinesPanel();
    const syncBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn",
    )!;

    await act(async () => {
      syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: false,
        alias: "mediaserver",
        target: "ssh://myakove@192.168.10.44",
        status: "user_action_required",
        reason: "local_outdated",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.1.0-preview.2",
        channel: "preview",
        restarted: false,
        userAction: {
          title: "Local hub Rex is outdated",
          reason: "local_outdated",
          summary: "Upgrade Rex on the local hub host.",
          steps: ["Upgrade local Rex"],
          command: "rex version",
        },
        durationMs: 12,
      },
    });

    assert.equal(
      elements(view.container, "button").find((el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn"),
      undefined,
      "Sync Rex should be hidden after local_outdated sync result",
    );

    const checkBtn = elements(view.container, "button").find((el) => /Check Rex/.test(el.textContent))!;
    await act(async () => {
      checkBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const checkReq = view.sent[view.sent.length - 1];
    assert.equal(checkReq.action, "rex_status");

    await view.emit({
      type: "machines-action-result",
      requestId: checkReq.requestId,
      action: "rex_status",
      ok: true,
      data: {
        ok: true,
        machine: {
          ok: true,
          target: "ssh://myakove@192.168.10.44",
          localOk: true,
          remoteOk: true,
          missing: "none",
          localVersion: "rex 1.1.0-preview.2",
          remoteVersion: "1.1.0-preview.2",
          localNormalizedVersion: "1.1.0-preview.2",
          remoteNormalizedVersion: "1.1.0-preview.2",
          versionMismatch: false,
          channel: "preview",
          apiRev: 64,
          localApiRev: 64,
          localSupportedApiMin: 0,
          localSupportedApiMax: 64,
          userAction: null,
          error: null,
        },
      },
    });

    assert.equal(
      elements(view.container, "span").find(
        (el) => el.getAttribute("data-testid") === "rex-mismatch-badge-mediaserver",
      ),
      undefined,
      "outdated badge must clear after healthy Check Rex probe",
    );
    assert.ok(
      elements(view.container, "button").find(
        (el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn",
      ),
      "Sync Rex button must reappear after healthy Check Rex probe",
    );
  });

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
    assert.deepEqual(view.sent[0].params, { alias: "mediaserver" });

    // Hub responds with restart_required due to active supervised peers
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: false,
        alias: "mediaserver",
        target: "ssh://myakove@192.168.10.44",
        status: "restart_required",
        reason: "active_peers",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.0.1",
        channel: "preview",
        restarted: false,
        activePeers: ["feat-worker-1", "feat-worker-2"],
        userAction: {
          title: "Active supervised COMS peers running on mediaserver",
          reason: "active_peers",
          summary: "Restarting Rex tears down active peer blocks.",
          steps: ["Stop feat-worker-1, feat-worker-2", "Or confirm Force Restart"],
          command: "rex server install --channel preview ssh://myakove@192.168.10.44",
        },
        durationMs: 10,
      },
    });

    const confirmBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-force-restart-confirm-mediaserver",
    );
    assert.ok(confirmBox, "Force Restart confirmation box should appear");
    assert.match(confirmBox!.textContent, /feat-worker-1, feat-worker-2/);

    const forceBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-force-restart-btn-mediaserver",
    );
    assert.ok(forceBtn, "Force Restart button should render");

    await act(async () => {
      forceBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 2);
    assert.equal(view.sent[1].action, "sync_rex");
    assert.deepEqual(view.sent[1].params, { alias: "mediaserver", forceRestart: true });

    // Hub responds with synced -> clears Force Restart confirmation and notifies success
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[1].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: true,
        alias: "mediaserver",
        target: "ssh://myakove@192.168.10.44",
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
          target: "ssh://myakove@192.168.10.44",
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
      (el) => el.getAttribute("data-testid") === "rex-force-restart-confirm-mediaserver",
    );
    assert.equal(confirmAfter, undefined, "Force Restart confirmation must close after sync succeeds");
    assert.ok(view.notices.some((n) => /Synced Rex on mediaserver/.test(n.msg)));
  });

  it("notifies up_to_date and failed outcomes cleanly from Sync Rex", async () => {
    const view = await mountMachinesPanel();
    const syncBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-sync-rex-btn",
    )!;

    await act(async () => {
      syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: true,
        alias: "mediaserver",
        target: "ssh://myakove@192.168.10.44",
        status: "up_to_date",
        reason: "up_to_date",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.1.0-preview.1",
        remoteVersionAfter: "1.1.0-preview.1",
        channel: "preview",
        restarted: false,
        durationMs: 5,
      },
    });
    assert.ok(view.notices.some((n) => /already up to date/.test(n.msg)));

    await act(async () => {
      syncBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[1].requestId,
      action: "sync_rex",
      ok: true,
      data: {
        ok: false,
        alias: "mediaserver",
        target: "ssh://myakove@192.168.10.44",
        status: "failed",
        reason: "upgrade_failed",
        localVersion: "1.1.0-preview.1",
        remoteVersionBefore: "1.0.1",
        remoteVersionAfter: "1.0.1",
        channel: "preview",
        restarted: false,
        error: "dnf upgrade failed",
        durationMs: 12,
      },
    });
    assert.ok(view.notices.some((n) => n.level === "error" && /dnf upgrade failed/.test(n.msg)));
  });

  function setInputValue(el: HTMLElement, value: string) {
    (el as any).value = value;
    const reactPropsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    if (reactPropsKey && typeof (el as any)[reactPropsKey]?.onChange === "function") {
      (el as any)[reactPropsKey].onChange({ target: el, currentTarget: el });
    } else {
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }

  function setCheckboxChecked(el: HTMLElement, checked: boolean) {
    (el as any).checked = checked;
    const reactPropsKey = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
    assert.ok(reactPropsKey, "checkbox should expose react props");
    (el as any)[reactPropsKey!].onChange({ target: el, currentTarget: el });
  }

  it("submits pre-filled inline Edit form changes via machines_update (#1977)", async () => {
    const view = await mountMachinesPanel();
    const editBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-btn-mediaserver",
    );
    assert.ok(editBtn, "Edit button should render on machine card");

    await act(async () => {
      editBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const form = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-form-mediaserver",
    );
    assert.ok(form, "Inline edit form should open");

    const aliasInput = elements(form!, "input").find((el) => el.getAttribute("data-testid") === "edit-machine-alias")!;
    const hostInput = elements(form!, "input").find((el) => el.getAttribute("data-testid") === "edit-machine-host")!;
    const maxPeersInput = elements(form!, "input").find(
      (el) => el.getAttribute("data-testid") === "edit-machine-max-peers",
    )!;
    assert.equal((aliasInput as any).value, "mediaserver");
    assert.equal((hostInput as any).value, "192.168.10.44");
    assert.equal((maxPeersInput as any).value, "4");

    await act(async () => {
      setInputValue(maxPeersInput, "12");
      setInputValue(hostInput, "192.168.10.55");
    });

    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ...sampleMachinesResponse({ host: "192.168.10.55", maxPeers: 12 }),
        local: { active: 0, max: 5 },
        remote: { active: 1, max: 12 },
        total: { active: 1, max: 17 },
        placementPreference: "local",
      }),
    })) as unknown as typeof fetch;

    await act(async () => {
      const reactPropsKey = Object.keys(form!).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey, "form should expose react props");
      (form as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });

    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].type, "machines-action");
    assert.equal(view.sent[0].action, "machines_update");
    assert.deepEqual(view.sent[0].params, {
      alias: "mediaserver",
      host: "192.168.10.55",
      port: 22,
      user: "myakove",
      maxPeers: 12,
      enabled: true,
    });

    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "machines_update",
      ok: true,
      data: {
        ok: true,
        alias: "mediaserver",
        machine: {
          alias: "mediaserver",
          host: "192.168.10.55",
          port: 22,
          user: "myakove",
          backend: "podman",
          maxPeers: 12,
          enabled: true,
          hasToken: true,
          createdAt: "2026-12-21T00:00:00.000Z",
        },
        poolCapacity: {
          local: { active: 0, max: 5 },
          remote: { active: 1, max: 12 },
          total: { active: 1, max: 17 },
          placementPreference: "local",
        },
        sync: {
          attempted: true,
          ok: true,
          remoteSettingsPath: "/home/myakove/.pi/pi-config-settings.json",
          hubWsUrl: "ws://192.168.10.1:19192",
        },
      },
    });

    const formAfter = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-form-mediaserver",
    );
    assert.equal(formAfter, undefined, "Edit form should close after successful save");
    assert.ok(view.notices.some((n) => /Updated mediaserver and synced remote config via Rex/.test(n.msg)));
    const capBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "remote-pool-capacity-values",
    );
    assert.ok(capBox && /remote 1\/12/.test(capBox.textContent), "Updated pool capacity must display immediately");
  });

  it("allows remote editors with redacted identityFile to explicitly clear the stored key path (#1977)", async () => {
    const view = await mountMachinesPanel();
    const editBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-btn-mediaserver",
    )!;
    await act(async () => {
      editBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const form = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-form-mediaserver",
    )!;
    const clearCheckbox = elements(form, "input").find(
      (el) => el.getAttribute("data-testid") === "edit-machine-clear-identity",
    )!;
    await act(async () => {
      setCheckboxChecked(clearCheckbox, true);
    });
    await act(async () => {
      const reactPropsKey = Object.keys(form).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (form as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });

    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].params.identityFile, "");
  });

  it("ignores stale out-of-order /api/machines responses triggered by overlapping refreshes (#1977)", async () => {
    const view = await mountMachinesPanel();

    let resolveOlder!: (value: any) => void;
    let resolveNewer!: (value: any) => void;
    let callCount = 0;
    globalThis.fetch = (() => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise((resolve) => {
          resolveOlder = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveNewer = resolve;
      });
    }) as unknown as typeof fetch;

    // Trigger two overlapping refreshes (e.g., machines-changed followed immediately by post-save refresh)
    await view.emit({ type: "machines-changed", action: "update", alias: "mediaserver" });
    await view.emit({ type: "machines-changed", action: "update", alias: "mediaserver" });

    // Resolve the newer request first with maxPeers=16
    await act(async () => {
      resolveNewer({
        ok: true,
        status: 200,
        json: async () => ({
          ...sampleMachinesResponse({ maxPeers: 16 }),
          local: { active: 0, max: 5 },
          remote: { active: 1, max: 16 },
          total: { active: 1, max: 21 },
          placementPreference: "local",
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });

    // Resolve the older stale request AFTER with maxPeers=4 — must be discarded
    await act(async () => {
      resolveOlder({
        ok: true,
        status: 200,
        json: async () => ({
          ...sampleMachinesResponse({ maxPeers: 4 }),
          local: { active: 0, max: 5 },
          remote: { active: 1, max: 4 },
          total: { active: 1, max: 9 },
          placementPreference: "local",
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
    });

    const capBox = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "remote-pool-capacity-values",
    );
    assert.ok(capBox && /remote 1\/16/.test(capBox.textContent), "Stale earlier response must not revert newer capacity");
  });

  it("displays server error inline when machines_update fails (#1977)", async () => {
    const view = await mountMachinesPanel();
    const editBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-btn-mediaserver",
    )!;
    await act(async () => {
      editBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const form = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-form-mediaserver",
    )!;
    const aliasInput = elements(form, "input").find((el) => el.getAttribute("data-testid") === "edit-machine-alias")!;
    await act(async () => {
      setInputValue(aliasInput, "renamed-box");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(form).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey, "form should expose react props");
      (form as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });

    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "machines_update",
      ok: false,
      error: 'Cannot rename remote machine "mediaserver" while 1 active peer(s) are running on it.',
    });

    const errEl = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-error-mediaserver",
    );
    assert.ok(errEl, "Inline error should remain visible on failed save");
    assert.match(errEl!.textContent, /active peer/i);
  });

  it("closes inline Edit form without submitting on Cancel (#1977)", async () => {
    const view = await mountMachinesPanel();
    const editBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-btn-mediaserver",
    )!;
    await act(async () => {
      editBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const cancelBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-cancel-btn-mediaserver",
    )!;
    await act(async () => {
      cancelBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const formAfterCancel = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-edit-form-mediaserver",
    );
    assert.equal(formAfterCancel, undefined, "Cancel should close the inline edit form");
    assert.equal(view.sent.length, 0);
  });

  it("auto-imports remote Rex hosts once on open when rexImportSupported is true and toasts disabled count (#2007)", async () => {
    const view = await mountMachinesPanel({
      ...sampleMachinesResponse(),
      rexImportSupported: true,
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].type, "machines-action");
    assert.equal(view.sent[0].action, "import_rex");
    assert.deepEqual(view.sent[0].params, { auto: true });

    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "import_rex",
      ok: true,
      data: {
        ok: true,
        imported: [{ alias: "studio", host: "10.0.0.5", port: 22, user: "alice", enabled: false }],
        skipped: [],
      },
    });

    assert.ok(
      view.notices.some((n) => /Imported 1 remote Rex machine \(disabled\)/.test(n.msg)),
      "should toast newly imported disabled Rex machines",
    );
  });

  it("renders collapsible-by-default Rex Discovery with Copy button and per-host Import alongside Import from Rex (#2007)", async () => {
    const view = await mountMachinesPanel({
      ...sampleMachinesResponse(),
      rexDiscovery: {
        ok: true,
        importableCount: 1,
        hosts: [
          {
            label: "Studio",
            alias: "studio",
            host: "studio.tail1234.ts.net",
            port: 2222,
            user: "alice",
            endpoints: ["ssh://alice@studio.tail1234.ts.net:2222"],
            source: "init.lua:4",
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
        ],
      },
    });

    const section = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-section",
    )!;
    assert.ok(section, "Rex Discovery section should render");
    const toggle = elements(section, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-toggle",
    )!;
    assert.equal(toggle.getAttribute("aria-expanded"), "false", "Rex Discovery starts collapsed");
    assert.ok(
      elements(section, "button").some((b) => /Copy/i.test(b.textContent)),
      "collapsed Rex Discovery header must include a visible Copy button",
    );

    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    const row = elements(section, "div").find((el) => el.getAttribute("data-testid") === "rex-discovery-row-Studio");
    assert.ok(row, "expanded Rex Discovery row should render");
    assert.match(row!.textContent, /alice@studio\.tail1234\.ts\.net:2222/);

    const importOneBtn = elements(section, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-import-btn-Studio",
    )!;
    await act(async () => {
      importOneBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 0, "clicking per-host Import should open maxPeers prompt before submitting");

    const promptForm = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-form",
    )!;
    assert.ok(promptForm, "inline maxPeers import prompt should render");
    const maxPeersInput = elements(promptForm, "input").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-input-studio",
    )!;
    assert.equal((maxPeersInput as any).value, "2", "should default to DEFAULT_REX_IMPORT_MAX_PEERS (2)");

    await act(async () => {
      setInputValue(maxPeersInput, "6");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(promptForm).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (promptForm as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].action, "import_rex");
    assert.deepEqual(view.sent[0].params, {
      aliases: ["Studio"],
      maxPeersByAlias: { studio: 6 },
    });
  });

  it("rejects out-of-range maxPeers inline in per-host Rex import prompt (#2027)", async () => {
    const view = await mountMachinesPanel({
      ...sampleMachinesResponse(),
      rexDiscovery: {
        ok: true,
        importableCount: 1,
        hosts: [
          {
            label: "Studio",
            alias: "studio",
            host: "studio.tail1234.ts.net",
            port: 2222,
            user: "alice",
            endpoints: ["ssh://alice@studio.tail1234.ts.net:2222"],
            source: "init.lua:4",
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
        ],
      },
    });
    const section = elements(view.container, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-section",
    )!;
    const toggle = elements(section, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-toggle",
    )!;
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const importOneBtn = elements(section, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-discovery-import-btn-Studio",
    )!;
    await act(async () => {
      importOneBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const promptForm = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-form",
    )!;
    const maxPeersInput = elements(promptForm, "input").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-input-studio",
    )!;
    await act(async () => {
      setInputValue(maxPeersInput, "0");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(promptForm).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (promptForm as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });
    assert.equal(view.sent.length, 0, "invalid maxPeers must not submit import_rex");
    const errEl = elements(promptForm, "div").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-error",
    );
    assert.ok(errEl && /between 1 and 128/.test(errEl.textContent));
  });

  it("cancels bulk Import from Rex prompt without submitting (#2027)", async () => {
    const view = await mountMachinesPanel();
    const bulkBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machines-import-rex-btn",
    )!;
    await act(async () => {
      bulkBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].action, "discover_rex");

    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "discover_rex",
      ok: true,
      data: {
        ok: true,
        importableCount: 1,
        hosts: [
          {
            label: "Studio",
            alias: "studio",
            host: "10.0.0.5",
            port: 22,
            user: "alice",
            endpoints: [],
            source: null,
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
        ],
      },
    });

    const promptForm = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-form",
    )!;
    const cancelBtn = elements(promptForm, "button").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-cancel-btn",
    )!;
    await act(async () => {
      cancelBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 1, "Cancel must not dispatch import_rex");
  });

  it("submits per-host maxPeersByAlias from bulk Import from Rex prompt (#2027)", async () => {
    const view = await mountMachinesPanel();
    const bulkBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machines-import-rex-btn",
    )!;
    await act(async () => {
      bulkBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "discover_rex",
      ok: true,
      data: {
        ok: true,
        importableCount: 2,
        hosts: [
          {
            label: "Studio",
            alias: "studio",
            host: "10.0.0.5",
            port: 22,
            user: "alice",
            endpoints: [],
            source: null,
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
          {
            label: "GPU Box",
            alias: "gpu-box",
            host: "10.0.0.6",
            port: 2222,
            user: "bob",
            endpoints: [],
            source: null,
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: true,
            reason: null,
          },
        ],
      },
    });

    const form = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-form",
    )!;
    const studioInput = elements(form, "input").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-input-studio",
    )!;
    const gpuInput = elements(form, "input").find(
      (el) => el.getAttribute("data-testid") === "rex-import-max-peers-input-gpu-box",
    )!;
    await act(async () => {
      setInputValue(studioInput, "8");
      setInputValue(gpuInput, "4");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(form).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (form as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });
    assert.equal(view.sent.length, 2);
    assert.equal(view.sent[1].action, "import_rex");
    assert.deepEqual(view.sent[1].params, {
      aliases: ["Studio", "GPU Box"],
      maxPeersByAlias: { studio: 8, "gpu-box": 4 },
    });
  });

  it("reports already-configured separately from other skipped hosts on bulk Import from Rex (#2027)", async () => {
    const view = await mountMachinesPanel();
    const bulkBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machines-import-rex-btn",
    )!;
    await act(async () => {
      bulkBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "discover_rex",
      ok: true,
      data: {
        ok: true,
        importableCount: 0,
        hosts: [
          {
            label: "Configured",
            alias: "configured",
            host: "10.0.0.5",
            port: 22,
            user: "alice",
            endpoints: [],
            source: null,
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: true,
            matchedAlias: "configured",
            importable: false,
            reason: "already_configured",
          },
          {
            label: "Skipped",
            alias: "skipped",
            host: "10.0.0.6",
            port: 22,
            user: "bob",
            endpoints: [],
            source: null,
            managedBy: null,
            addedFrom: null,
            from: "home",
            alreadyConfigured: false,
            matchedAlias: null,
            importable: false,
            reason: "invalid_alias",
          },
        ],
      },
    });
    assert.ok(
      view.notices.some((n) => n.msg === "No new remote Rex machines to import (1 already configured, 1 skipped)"),
    );
  });

  it("surfaces duplicate-on-add Rex error cleanly inside + Add machine form with Copy button (#2007)", async () => {
    const view = await mountMachinesPanel();
    const addBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machines-add-btn",
    )!;
    await act(async () => {
      addBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const form = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-add-form",
    )!;
    assert.ok(form, "+ Add machine form should open");
    const aliasInput = elements(form, "input").find((el) => el.getAttribute("data-testid") === "add-machine-alias")!;
    const hostInput = elements(form, "input").find((el) => el.getAttribute("data-testid") === "add-machine-host")!;
    const userInput = elements(form, "input").find((el) => el.getAttribute("data-testid") === "add-machine-user")!;
    await act(async () => {
      setInputValue(aliasInput, "studio");
      setInputValue(hostInput, "studio.tail1234.ts.net");
      setInputValue(userInput, "alice");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(form).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (form as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });

    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].action, "add");

    const dupMsg =
      'Remote machine already exists in Rex (label "Studio" — Rex host "Studio" at alice@studio.tail1234.ts.net:22). Use or enable the existing imported Rex machine instead of adding a duplicate.';
    await view.emit({
      type: "machines-action-result",
      requestId: view.sent[0].requestId,
      action: "add",
      ok: false,
      error: dupMsg,
    });

    const errBox = elements(form, "div").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-add-error",
    )!;
    assert.ok(errBox, "duplicate-on-add error should render inside the add form");
    assert.match(errBox.textContent, /already exists in Rex/);
    assert.match(errBox.textContent, /Studio/);
    assert.ok(
      elements(errBox, "button").some((b) => /Copy/i.test(b.textContent)),
      "add error banner should include a Copy button",
    );
  });

  it("rejects out-of-range maxPeers inline in first-enable confirmation form (#2027)", async () => {
    const view = await mountMachinesPanel(
      sampleMachinesResponse({ alias: "studio", maxPeers: 2, enabled: false, rexImported: true }),
    );
    const toggleBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-toggle-enabled-btn-studio",
    )!;
    await act(async () => {
      toggleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const enableForm = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-enable-form-studio",
    )!;
    const maxInput = elements(enableForm, "input").find(
      (el) => el.getAttribute("data-testid") === "enable-machine-max-peers-studio",
    )!;
    assert.equal((maxInput as any).value, "2", "should prefill current machine.maxPeers");

    await act(async () => {
      setInputValue(maxInput, "200");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(enableForm).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (enableForm as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });
    assert.equal(view.sent.length, 0);
    const errEl = elements(enableForm, "div").find(
      (el) => el.getAttribute("data-testid") === "enable-machine-error-studio",
    );
    assert.ok(errEl && /between 1 and 128/.test(errEl.textContent));
  });

  it("submits confirmed maxPeers when enabling an unconfirmed rex-imported machine (#2027)", async () => {
    const view = await mountMachinesPanel(
      sampleMachinesResponse({ alias: "studio", maxPeers: 2, enabled: false, rexImported: true }),
    );
    const badge = elements(view.container, "span").find(
      (el) => el.getAttribute("data-testid") === "rex-imported-badge-studio",
    );
    assert.ok(badge, "rex-imported badge should render");

    const toggleBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-toggle-enabled-btn-studio",
    )!;
    await act(async () => {
      toggleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 0, "clicking Enable on unconfirmed rexImported machine should prompt first");

    const enableForm = elements(view.container, "form").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-enable-form-studio",
    )!;
    const maxInput = elements(enableForm, "input").find(
      (el) => el.getAttribute("data-testid") === "enable-machine-max-peers-studio",
    )!;
    await act(async () => {
      setInputValue(maxInput, "6");
    });
    await act(async () => {
      const reactPropsKey = Object.keys(enableForm).find((k) => k.startsWith("__reactProps$"));
      assert.ok(reactPropsKey);
      (enableForm as any)[reactPropsKey!].onSubmit({ preventDefault: () => {} });
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].action, "machines_update");
    assert.deepEqual(view.sent[0].params, { alias: "studio", enabled: true, maxPeers: 6 });
  });

  it("toggles Enable directly when rex-imported machine has maxPeersConfirmed (#2027)", async () => {
    const view = await mountMachinesPanel(
      sampleMachinesResponse({ alias: "studio", enabled: false, rexImported: true, maxPeersConfirmed: true }),
    );
    const toggleBtn = elements(view.container, "button").find(
      (el) => el.getAttribute("data-testid") === "remote-machine-toggle-enabled-btn-studio",
    )!;
    assert.equal(toggleBtn.textContent.trim(), "Enable");
    await act(async () => {
      toggleBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].action, "machines_update");
    assert.deepEqual(view.sent[0].params, { alias: "studio", enabled: true });
  });
});
