import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import {
  buildPrMergedEditMessage,
  buildPrNotReadyEditMessage,
  buildPrReadyAlertMessage,
  createPrAlertWatcher,
  fetchStatusPageSnapshots,
  PR_MERGED_COLOR,
  PR_READY_COLOR,
  PR_UPDATED_COLOR,
  prAlertKey,
  resolveStatusPageEndpoint,
  type DiscordAlertMessagePayload,
  type StatusPagePollResult,
  type StatusPagePr,
} from "../../../extensions/pidash/discord-pr-alerts.ts";
import { readState, writeState, type PersistedPrAlertRecord } from "../../../extensions/shared/chat/chat-state.ts";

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
  it("builds a green ready Embed with @mention mobile push, clickable URL, summaries, and relative timestamp", () => {
    const payload = buildPrReadyAlertMessage({
      repo: "myk-org/pi-config",
      pr: makeReadyPr(),
      mentionUserIds: ["111222333"],
      nowMs: 1_750_000_000_000,
    });

    assert.equal(payload.content, "<@111222333> PR ready to merge");
    assert.deepEqual(payload.allowedMentions, { parse: [], users: ["111222333"] });
    assert.equal(payload.embeds.length, 1);
    const embed = payload.embeds[0]!;
    assert.equal(embed.color, PR_READY_COLOR);
    assert.equal(embed.url, "https://github.com/myk-org/pi-config/pull/1827");
    assert.ok(embed.title.includes("myk-org/pi-config #1827"));
    assert.ok(embed.description?.includes("<t:1750000000:R>"));
    const fieldsByName = Object.fromEntries((embed.fields ?? []).map((f) => [f.name, f.value]));
    assert.equal(fieldsByName.Review, "Qodo approved");
    assert.equal(fieldsByName.CI, "5/5 passing");
    assert.equal(fieldsByName.E2E, "e2e: 4/4 pass");
  });

  it("builds a silent merged in-place edit payload with empty allowedMentions", () => {
    const payload = buildPrMergedEditMessage(
      {
        repo: "myk-org/pi-config",
        prNumber: 1827,
        title: "Add #pr-ready",
        url: "https://github.com/myk-org/pi-config/pull/1827",
        headSha: "abcdef123456", // pragma: allowlist secret
      },
      1_750_000_100_000,
    );

    assert.equal(payload.content, "");
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [] });
    assert.equal(payload.embeds[0]?.color, PR_MERGED_COLOR);
    assert.ok(payload.embeds[0]?.title.includes("Merged"));
    assert.ok(payload.embeds[0]?.description?.includes("<t:1750000100:R>"));
  });

  it("builds a silent non-ready in-place edit payload with empty allowedMentions", () => {
    const payload = buildPrNotReadyEditMessage(
      {
        repo: "myk-org/pi-config",
        prNumber: 1827,
        title: "Add #pr-ready",
        url: "https://github.com/myk-org/pi-config/pull/1827",
        headSha: "abcdef123456", // pragma: allowlist secret — fake fixture
      },
      "New commits pushed",
      1_750_000_200_000,
      "999988887777", // pragma: allowlist secret — fake fixture
    );

    assert.equal(payload.content, "");
    assert.deepEqual(payload.allowedMentions, { parse: [], users: [] });
    assert.equal(payload.embeds[0]?.color, PR_UPDATED_COLOR);
    assert.ok(payload.embeds[0]?.title.includes("Updated / no longer ready"));
    assert.ok(payload.embeds[0]?.description?.includes("New commits pushed"));
  });
});

describe("createPrAlertWatcher state transitions (#1827)", () => {
  it("posts one alert when a PR transitions into merge_ready", async () => {
    const sent: Array<{ channelId: string; payload: DiscordAlertMessagePayload }> = [];
    let persisted: Record<string, PersistedPrAlertRecord> = {};
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async (channelId, payload) => {
        sent.push({ channelId, payload });
        return "msg-1";
      },
      editAlert: async () => true,
      getMentionUserIds: () => ["111222333"],
      onAlertsChanged: (alerts) => {
        persisted = alerts;
      },
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [{ repo: "myk-org/pi-config", stale: false, prs: [makeReadyPr()], merged: [] }],
      }),
      now: () => 1_750_000_000_000,
    });

    await watcher.pollOnce();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.channelId, "ch-pr");
    assert.deepEqual(sent[0]?.payload.allowedMentions, { parse: [], users: ["111222333"] });
    const record = persisted[prAlertKey("myk-org/pi-config", 1827)];
    assert.equal(record?.status, "ready");
    assert.equal(record?.messageId, "msg-1");
    watcher.stop();
  });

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

  it("silently edits the alert in place when a previously ready PR is merged", async () => {
    const edits: Array<{ channelId: string; messageId: string; payload: DiscordAlertMessagePayload }> = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async (channelId, messageId, payload) => {
        edits.push({ channelId, messageId, payload });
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
        snapshots: [
          {
            repo: "myk-org/pi-config",
            stale: false,
            prs: [],
            merged: [{ number: 1827, title: "Add #pr-ready" }],
          },
        ],
      }),
      now: () => 1_750_000_100_000,
    });

    await watcher.pollOnce();
    await watcher.pollOnce();
    assert.equal(edits.length, 1);
    assert.equal(edits[0]?.messageId, "msg-1");
    assert.deepEqual(edits[0]?.payload.allowedMentions, { parse: [], users: [] });
    assert.ok(edits[0]?.payload.embeds[0]?.title.includes("Merged"));
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "merged");
    watcher.stop();
  });

  it("silently edits the alert in place when a ready PR drops out of ready after a new push", async () => {
    const edits: Array<{ messageId: string; payload: DiscordAlertMessagePayload }> = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async (_ch, messageId, payload) => {
        edits.push({ messageId, payload });
        return true;
      },
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "sha-old",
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
        snapshots: [
          {
            repo: "myk-org/pi-config",
            stale: false,
            prs: [makeReadyPr({ head: "sha-new", head_short: "sha-new", merge_ready: false })],
            merged: [],
          },
        ],
      }),
      now: () => 1_750_000_200_000,
    });

    await watcher.pollOnce();
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0]?.payload.allowedMentions, { parse: [], users: [] });
    assert.ok(edits[0]?.payload.embeds[0]?.title.includes("Updated / no longer ready"));
    assert.ok(edits[0]?.payload.embeds[0]?.description?.includes("New commits pushed"));
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "updated");
    watcher.stop();
  });

  it("posts a fresh alert when a new headSha becomes ready after a previous push", async () => {
    const sent: DiscordAlertMessagePayload[] = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async (_ch, payload) => {
        sent.push(payload);
        return "msg-2";
      },
      editAlert: async () => true,
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "sha-old",
          channelId: "ch-pr",
          messageId: "msg-1",
          title: "Add #pr-ready",
          url: "https://github.com/myk-org/pi-config/pull/1827",
          status: "updated",
          alertedAt: 1_750_000_000_000,
          updatedAt: 1_750_000_100_000,
        },
      },
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [
          {
            repo: "myk-org/pi-config",
            stale: false,
            prs: [makeReadyPr({ head: "sha-new", head_short: "sha-new", merge_ready: true })],
            merged: [],
          },
        ],
      }),
      now: () => 1_750_000_300_000,
    });

    await watcher.pollOnce();
    assert.equal(sent.length, 1);
    assert.equal(watcher.getTrackedAlerts()[key]?.headSha, "sha-new");
    assert.equal(watcher.getTrackedAlerts()[key]?.messageId, "msg-2");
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

  it("fails soft when Status Page is offline without throwing or spamming logs", async () => {
    const debugLogs: string[] = [];
    let pollResult: StatusPagePollResult = { reachable: false, snapshots: [], error: "ECONNREFUSED" };
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async () => true,
      getMentionUserIds: () => ["111222333"],
      fetchSnapshots: async () => pollResult,
      log: {
        debug: (msg) => debugLogs.push(msg),
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    });

    await watcher.pollOnce();
    await watcher.pollOnce();
    assert.equal(debugLogs.filter((m) => m.includes("statuspage unavailable")).length, 1);

    pollResult = { reachable: true, snapshots: [] };
    await watcher.pollOnce();
    watcher.stop();
  });

  it("clears the polling interval cleanly on stop", () => {
    let cleared = false;
    const fakeTimer = { unref() {} };
    const fakeHandle = fakeTimer as unknown as ReturnType<typeof setInterval>;
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => null,
      sendAlert: async () => null,
      editAlert: async () => false,
      getMentionUserIds: () => [],
      fetchSnapshots: async () => ({ reachable: false, snapshots: [] }),
      setIntervalFn: () => fakeHandle,
      clearIntervalFn: (h) => {
        if (h === fakeHandle) cleared = true;
      },
    });

    watcher.start();
    watcher.stop();
    assert.equal(cleared, true);
  });
});

describe("loopback Status Page discovery & HTTP polling (#1827)", () => {
  it("resolves lockfile port and forces loopback host even when lockfile bind is 0.0.0.0", () => {
    const homeDir = makeTempDir("sp-lock-");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "statuspage-server.lock"),
      JSON.stringify({ pid: process.pid, port: 49123, bind: "0.0.0.0" }),
      "utf8",
    );

    const endpoint = resolveStatusPageEndpoint({ homeDir, env: { HOME: homeDir } });
    assert.equal(endpoint.host, "127.0.0.1");
    assert.equal(endpoint.port, 49123);
  });

  it("polls loopback /repos.json and per-repo status.json", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/repos.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          repos: [{ slug: "pi-config", name: "myk-org/pi-config", status_url: "/r/pi-config/status.json" }],
        }));
        return;
      }
      if (req.url === "/r/pi-config/status.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          repo: "myk-org/pi-config",
          prs: [makeReadyPr()],
          merged: [],
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const homeDir = makeTempDir("sp-live-");
      const piDir = path.join(homeDir, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "statuspage-server.lock"),
        JSON.stringify({ pid: process.pid, port, bind: "127.0.0.1" }),
        "utf8",
      );

      const res = await fetchStatusPageSnapshots({ homeDir, env: { HOME: homeDir }, timeoutMs: 2000 });
      assert.equal(res.reachable, true);
      assert.equal(res.snapshots.length, 1);
      assert.equal(res.snapshots[0]?.repo, "myk-org/pi-config");
      assert.equal(res.snapshots[0]?.prs[0]?.number, 1827);
      assert.equal(res.snapshots[0]?.prs[0]?.merge_ready, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("falls back to /api/repos when /repos.json returns 404", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/repos") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          repos: [{ slug: "demo", name: "org/demo", status_url: "/r/demo/status.json" }],
        }));
        return;
      }
      if (req.url === "/r/demo/status.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ repo: "org/demo", prs: [], merged: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;

    try {
      const homeDir = makeTempDir("sp-fallback-");
      const res = await fetchStatusPageSnapshots({
        homeDir,
        env: { HOME: homeDir, PI_STATUSPAGE_PORT: String(port) },
        timeoutMs: 2000,
      });
      assert.equal(res.reachable, true);
      assert.equal(res.snapshots.length, 1);
      assert.equal(res.snapshots[0]?.repo, "org/demo");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("fails soft when no local Status Page server is listening", async () => {
    const homeDir = makeTempDir("sp-offline-");
    const res = await fetchStatusPageSnapshots({
      homeDir,
      env: { HOME: homeDir, PI_STATUSPAGE_PORT: "1" },
      timeoutMs: 500,
    });
    assert.equal(res.reachable, false);
    assert.deepEqual(res.snapshots, []);
  });
});
