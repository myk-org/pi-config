import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import {
  createPrAlertWatcher,
  prAlertKey,
  resolveStatusPageEndpoint,
  summarizeCi,
  type DiscordAlertMessagePayload,
  type StatusPagePr,
} from "../../../extensions/pidash/discord-pr-alerts.ts";
import { readState, writeState } from "../../../extensions/shared/chat/chat-state.ts";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeReadyPr(overrides: Partial<StatusPagePr> = {}): StatusPagePr {
  return {
    number: 1827,
    title: "Add dedicated #pr-ready Discord alert channel",
    url: "https://github.com/myk-org/pi-config/pull/1827",
    branch: "feat/issue-1827-discord-pr-ready",
    head: "abcdef1234567890abcdef1234567890abcdef12", // pragma: allowlist secret
    head_short: "abcdef12",
    state: "OPEN",
    mergeable: "MERGEABLE",
    merge_state_status: "CLEAN",
    merge_ready: true,
    ready_for_user: true,
    qodo_approved: true,
    ai_reviewer: {
      active: true,
      provider: "qodo",
      providers: ["qodo"],
      approved: true,
      verdict: "approved",
    },
    watched_total: 5,
    watched_failed: [],
    watched_pending: [],
    e2e_visible: true,
    e2e_blocking: true,
    e2e_all_green: true,
    e2e_badge: { kind: "yes", text: "e2e: 4/4 pass" },
    ...overrides,
  };
}

describe("discord-pr-alerts message formatting (#1827)", () => {
  it("escapes Markdown link injection in CI check names", () => {
    const text = summarizeCi(makeReadyPr({
      watched_total: 1,
      watched: [{ name: "[Build](https://attacker.example)", bucket: "pass" }],
    }));
    assert.equal(text.includes("[Build](https://attacker.example)"), false);
    assert.equal(text.includes("\\[Build\\]\\(https:\\//attacker.example\\)"), true);
  });
});

describe("createPrAlertWatcher state transitions (#1827)", () => {
  it("deduplicates identical repo#pr@headSha across daemon restarts using persisted state", async () => {
    const dir = makeTempDir("pr-alerts-restart-");
    const statePath = path.join(dir, "discord-state.json");
    const key = prAlertKey("myk-org/pi-config", 1827);
    const pr = makeReadyPr();
    const nowMs = Date.now();

    writeState(statePath, {
      version: 2,
      users: {},
      prAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: pr.head!,
          channelId: "ch-pr",
          messageId: "msg-before-restart",
          title: pr.title,
          url: pr.url,
          status: "ready",
          alertedAt: nowMs - 60_000,
          updatedAt: nowMs - 60_000,
        },
      },
    });
    const hydrated = readState(statePath, nowMs);

    const sent: DiscordAlertMessagePayload[] = [];
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async (_ch, payload) => {
        sent.push(payload);
        return "msg-dup";
      },
      editAlert: async () => true,
      getMentionUserIds: () => ["111222333"],
      initialAlerts: hydrated.prAlerts,
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [{ repo: "myk-org/pi-config", stale: false, prs: [pr], merged: [] }],
      }),
      now: () => 1_750_000_050_000,
    });

    await watcher.pollOnce();
    assert.equal(sent.length, 0);
    watcher.stop();
  });

  it("ignores stale Status Page snapshots so ready alerts are not falsely edited", async () => {
    const edits: string[] = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async (_ch, messageId) => {
        edits.push(messageId);
        return true;
      },
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "abcdef12",
          channelId: "ch-pr",
          messageId: "msg-1",
          title: "Add #pr-ready",
          url: "https://github.com/myk-org/pi-config/pull/1827",
          status: "ready",
          alertedAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
        },
      },
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [{ repo: "myk-org/pi-config", stale: true, prs: [], merged: [] }],
      }),
    });

    await watcher.pollOnce();
    assert.equal(edits.length, 0);
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "ready");
    watcher.stop();
  });
});

describe("loopback Status Page discovery & HTTP polling (#1827)", () => {
  it("rejects non-loopback local interface IP in lockfile when pi_ws_bind is loopback", () => {
    const homeDir = makeTempDir("sp-unconfigured-iface-");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "statuspage-server.lock"),
      JSON.stringify({ pid: process.pid, port: 49126, bind: "10.20.30.25" }),
      "utf8",
    );

    const endpoint = resolveStatusPageEndpoint({
      homeDir,
      env: { HOME: homeDir },
      configuredBind: "127.0.0.1",
      interfaces: {
        eth0: [{ address: "10.20.30.25", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "10.20.30.25/24" }],
      },
    });
    assert.equal(endpoint.host, "127.0.0.1");
    assert.equal(endpoint.port, 49126);
  });

  it("rejects remote IP matching pi_ws_bind when absent from local network interfaces", () => {
    const homeDir = makeTempDir("sp-untrusted-");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "statuspage-server.lock"),
      JSON.stringify({ pid: process.pid, port: 49125, bind: "8.8.8.8" }),
      "utf8",
    );

    const endpoint = resolveStatusPageEndpoint({
      homeDir,
      env: { HOME: homeDir },
      configuredBind: "8.8.8.8",
      interfaces: {},
    });
    assert.equal(endpoint.host, "127.0.0.1");
    assert.equal(endpoint.port, 49125);
  });
});
