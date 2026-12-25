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
  deriveRepoProjectName,
  describeNotReadyReason,
  escapeEmbedMarkdown,
  fetchStatusPageSnapshots,
  PR_MERGED_COLOR,
  PR_READY_COLOR,
  PR_UPDATED_COLOR,
  prAlertKey,
  prDedupKey,
  resolveReachableStatusPageRepoUrl,
  resolveStatusPageEndpoint,
  summarizeBranchSync,
  summarizeCi,
  summarizeE2e,
  summarizeLinkedIssues,
  summarizeReview,
  summarizeStageStatus,
  type DiscordAlertMessagePayload,
  type PrAlertEditResult,
  type StatusPagePollResult,
  type StatusPagePr,
} from "../../../extensions/pidash/discord-pr-alerts.ts";
import { pruneState, readState, writeState, type PersistedPrAlertRecord } from "../../../extensions/shared/chat/chat-state.ts";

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

  it("formats prDedupKey with repo, PR number, and head SHA", () => {
    assert.equal(prDedupKey("myk-org/pi-config", 42, "sha-1234"), "myk-org/pi-config#42@sha-1234");
  });

  it("summarizeReview joins multiple active AI reviewer providers when approved", () => {
    assert.equal(
      summarizeReview(makeReadyPr({
        ai_reviewer: { active: true, providers: ["qodo", "coderabbit"], approved: true, verdict: "approved" },
      })),
      "Qodo + Coderabbit approved",
    );
  });

  it("summarizeReview falls back to open thread count when AI reviewer is inactive", () => {
    assert.equal(
      summarizeReview(makeReadyPr({ ai_reviewer: { active: false }, qodo_approved: false, threads_open: 0 })),
      "0 open threads",
    );
  });

  it("summarizeCi reports passing, failed, and pending counts", () => {
    assert.equal(
      summarizeCi(makeReadyPr({ watched_total: 5, watched_failed: ["tox"], watched_pending: ["lint"] })),
      "3/5 passing · 1 failed · 1 pending",
    );
  });

  it("summarizeE2e reports Not required when e2e is neither blocking nor visible", () => {
    assert.equal(
      summarizeE2e(makeReadyPr({ e2e_badge: null, e2e_blocking: false, e2e_visible: false, e2e_all_green: false })),
      "Not required",
    );
  });

  it("describeNotReadyReason identifies merge conflicts on the same head SHA", () => {
    assert.equal(
      describeNotReadyReason(makeReadyPr({ head: "sha-same", mergeable: "CONFLICTING", merge_state_status: "DIRTY" }), "sha-same"),
      "Merge conflict / dirty branch",
    );
  });

  it("describeNotReadyReason identifies failing CI checks", () => {
    assert.equal(
      describeNotReadyReason(makeReadyPr({ head: "sha-same", watched_failed: ["tox"] }), "sha-same"),
      "Checks failing (tox)",
    );
  });

  it("deriveRepoProjectName falls back to repo basename when project label is absent", () => {
    assert.equal(deriveRepoProjectName("myk-org/pi-config"), "pi-config");
    assert.equal(deriveRepoProjectName("myk-org/pi-config", "custom-proj"), "custom-proj");
  });

  it("resolveReachableStatusPageRepoUrl returns null for loopback binds", () => {
    assert.equal(
      resolveReachableStatusPageRepoUrl({ bind: "127.0.0.1", port: 47145, slug: "pi-config" }),
      null,
    );
  });

  it("resolveReachableStatusPageRepoUrl builds a LAN repo deep-link for wildcard binds", () => {
    const url = resolveReachableStatusPageRepoUrl({
      bind: "0.0.0.0",
      port: 47145,
      slug: "pi-config",
      interfaces: {
        eth0: [{ address: "10.20.30.25", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "10.20.30.25/24" }],
      },
    });
    assert.equal(url, "http://10.20.30.25:47145/?repo=pi-config");
  });

  it("summarizeReview appends open thread count alongside AI reviewer approval", () => {
    assert.equal(
      summarizeReview(makeReadyPr({ threads_open: 0 })),
      "Qodo approved · 0 open threads",
    );
  });

  it("summarizeCi appends compact check names when watched checks pass", () => {
    assert.equal(
      summarizeCi(makeReadyPr({
        watched_total: 5,
        watched: [
          { name: "tox", bucket: "pass" },
          { name: "pre-commit.ci - pr", bucket: "pass" },
          { name: "no-generated-docs", bucket: "pass" },
          { name: "security-committer-identity", bucket: "pass" },
          { name: "security-suspicious-paths", bucket: "pass" },
        ],
      })),
      "5/5 passing (tox, pre-commit.ci - pr, no-generated-docs, +2)",
    );
  });

  it("summarizeE2e appends e2e_note when present", () => {
    assert.equal(
      summarizeE2e(makeReadyPr({ e2e_note: "verified on live Discord guild" })),
      "e2e: 4/4 pass — verified on live Discord guild",
    );
  });

  it("summarizeBranchSync renders branch, short SHA, and rebase_hint", () => {
    assert.equal(
      summarizeBranchSync(makeReadyPr({ rebase_hint: "up to date with main" })),
      "`feat/issue-1827-discord-pr-ready` · `abcdef12` · up to date with main",
    );
  });

  it("summarizeStageStatus formats latest stage and deployed states", () => {
    assert.equal(
      summarizeStageStatus({ stage_state: "latest", deploy_state: "latest" }),
      "in stage · deployed",
    );
  });

  it("summarizeStageStatus formats behind stage and not-deployed states", () => {
    assert.equal(
      summarizeStageStatus({ stage_state: "stale", deploy_state: "absent" }),
      "in stage: behind · not deployed",
    );
  });

  it("summarizeLinkedIssues combines GitHub issues and Jira keys without duplicates", () => {
    assert.equal(
      summarizeLinkedIssues(makeReadyPr({ issues: ["#1827", "#1831"], jira: ["PROJ-1234", "#1827"] })),
      "#1827, #1831, PROJ-1234",
    );
  });

  it("includes enriched Status Page card fields and project link in ready Embed", () => {
    const payload = buildPrReadyAlertMessage({
      repo: "myk-org/pi-config",
      project: "pi-config",
      defaultBranch: "main",
      statusPageUrl: "http://10.20.30.25:47145/?repo=pi-config",
      pr: makeReadyPr({
        author: "dev",
        rebase_hint: "up to date with main",
        threads_open: 0,
        e2e_note: "all Discord flows green",
        issues: ["#1827"],
        jira: ["PROJ-900"],
        stage_status: { stage_state: "latest", deploy_state: "latest" },
      }),
      mentionUserIds: ["111222333"],
      nowMs: 1_750_000_000_000,
    });

    const embed = payload.embeds[0]!;
    assert.equal(embed.author?.name, "pi-config · myk-org/pi-config");
    assert.equal(embed.author?.url, "http://10.20.30.25:47145/?repo=pi-config");
    const fieldsByName = Object.fromEntries((embed.fields ?? []).map((f) => [f.name, f.value]));
    assert.ok(fieldsByName.Project?.includes("pi-config"));
    assert.ok(fieldsByName.Project?.includes("http://10.20.30.25:47145/?repo=pi-config"));
    assert.equal(fieldsByName.Author, "`dev`");
    assert.ok(fieldsByName["Branch & Sync"]?.includes("up to date with main"));
    assert.equal(fieldsByName.Review, "Qodo approved · 0 open threads");
    assert.ok(fieldsByName.E2E?.includes("all Discord flows green"));
    assert.equal(fieldsByName["Stage / Deploy"], "in stage · deployed");
    assert.equal(fieldsByName.Linked, "#1827, PROJ-900");
  });

  it("escapes Markdown link injection in CI check names", () => {
    const text = summarizeCi(makeReadyPr({
      watched_total: 1,
      watched: [{ name: "[Build](https://attacker.example)", bucket: "pass" }],
    }));
    assert.equal(text.includes("[Build](https://attacker.example)"), false);
    assert.equal(text.includes("\\[Build\\]\\(https:\\//attacker.example\\)"), true);
  });

  it("escapes Markdown link injection in review verdicts", () => {
    const injected = "[Click](https://attacker.example)";
    const review = summarizeReview(makeReadyPr({
      ai_reviewer: { active: true, provider: "qodo", approved: false, verdict: injected },
    }));
    assert.equal(review.includes(injected), false);
  });

  it("escapes Markdown link injection in E2E notes", () => {
    const injected = "[Click](https://attacker.example)";
    const e2e = summarizeE2e(makeReadyPr({ e2e_note: injected }));
    assert.equal(e2e.includes(injected), false);
  });

  it("escapes Markdown link injection in linked issues", () => {
    const injected = "[Click](https://attacker.example)";
    const linked = summarizeLinkedIssues(makeReadyPr({ issues: [injected] }));
    assert.equal(linked?.includes(injected), false);
    assert.equal(escapeEmbedMarkdown("<https://attacker.example>"), "\\<https:\\//attacker.example\\>");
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

  it("retries failed transient edits on the next poll without advancing alert status", async () => {
    let attempts = 0;
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async (): Promise<PrAlertEditResult> => {
        attempts += 1;
        return attempts === 1 ? false : true;
      },
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "sha-1111",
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
        snapshots: [{ repo: "myk-org/pi-config", stale: false, prs: [], merged: [{ number: 1827 }] }],
      }),
    });

    await watcher.pollOnce();
    assert.equal(attempts, 1);
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "ready");

    await watcher.pollOnce();
    assert.equal(attempts, 2);
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "merged");
    watcher.stop();
  });

  it("advances alert status without looping when editAlert reports not_found", async () => {
    let attempts = 0;
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async () => "msg-unused",
      editAlert: async (): Promise<PrAlertEditResult> => {
        attempts += 1;
        return "not_found";
      },
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "sha-1111",
          channelId: "ch-pr",
          messageId: "msg-deleted",
          title: "Add #pr-ready",
          url: "https://github.com/myk-org/pi-config/pull/1827",
          status: "ready",
          alertedAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
        },
      },
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [{ repo: "myk-org/pi-config", stale: false, prs: [], merged: [{ number: 1827 }] }],
      }),
    });

    await watcher.pollOnce();
    await watcher.pollOnce();
    assert.equal(attempts, 1);
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "merged");
    watcher.stop();
  });

  it("ignores per-PR stale error cards so ready alerts are not falsely edited", async () => {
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
          headSha: "sha-full-1111",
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
            prs: [makeReadyPr({ head: "sha-full", head_short: "sha-full", merge_ready: false, stale: true })],
            merged: [],
          },
        ],
      }),
    });

    await watcher.pollOnce();
    assert.equal(edits.length, 0);
    assert.equal(watcher.getTrackedAlerts()[key]?.status, "ready");
    watcher.stop();
  });

  it("silently supersedes the previous green alert when a new headSha is already ready", async () => {
    const edits: Array<{ messageId: string; payload: DiscordAlertMessagePayload }> = [];
    const sent: DiscordAlertMessagePayload[] = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async (_ch, payload) => {
        sent.push(payload);
        return "msg-2";
      },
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
            prs: [makeReadyPr({ head: "sha-new", head_short: "sha-new", merge_ready: true })],
            merged: [],
          },
        ],
      }),
    });

    await watcher.pollOnce();
    assert.equal(edits.length, 1);
    assert.equal(edits[0]?.messageId, "msg-1");
    assert.deepEqual(edits[0]?.payload.allowedMentions, { parse: [], users: [] });
    assert.equal(sent.length, 1);
    assert.equal(watcher.getTrackedAlerts()[key]?.messageId, "msg-2");
    watcher.stop();
  });

  it("defers posting a new ready alert when superseding the old green alert fails transiently", async () => {
    let editAttempts = 0;
    const sent: DiscordAlertMessagePayload[] = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr",
      sendAlert: async (_ch, payload) => {
        sent.push(payload);
        return "msg-2";
      },
      editAlert: async (): Promise<PrAlertEditResult> => {
        editAttempts += 1;
        return editAttempts === 1 ? false : true;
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
            prs: [makeReadyPr({ head: "sha-new", head_short: "sha-new", merge_ready: true })],
            merged: [],
          },
        ],
      }),
    });

    await watcher.pollOnce();
    assert.equal(editAttempts, 1);
    assert.equal(sent.length, 0);
    assert.equal(watcher.getTrackedAlerts()[key]?.messageId, "msg-1");

    await watcher.pollOnce();
    assert.equal(editAttempts, 2);
    assert.equal(sent.length, 1);
    assert.equal(watcher.getTrackedAlerts()[key]?.messageId, "msg-2");
    watcher.stop();
  });

  it("reposts ready PR alerts when #pr-ready channel is replaced with a new channel ID", async () => {
    const sent: Array<{ channelId: string; payload: DiscordAlertMessagePayload }> = [];
    const key = prAlertKey("myk-org/pi-config", 1827);
    const pr = makeReadyPr({ head: "sha-same", head_short: "sha-same" });
    const watcher = createPrAlertWatcher({
      ensureChannelId: async () => "ch-pr-new",
      sendAlert: async (channelId, payload) => {
        sent.push({ channelId, payload });
        return "msg-reposted";
      },
      editAlert: async () => true,
      getMentionUserIds: () => ["111222333"],
      initialAlerts: {
        [key]: {
          repo: "myk-org/pi-config",
          prNumber: 1827,
          headSha: "sha-same",
          channelId: "ch-pr-deleted",
          messageId: "msg-old",
          title: pr.title,
          url: pr.url,
          status: "ready",
          alertedAt: 1_750_000_000_000,
          updatedAt: 1_750_000_000_000,
        },
      },
      fetchSnapshots: async () => ({
        reachable: true,
        snapshots: [{ repo: "myk-org/pi-config", stale: false, prs: [pr], merged: [] }],
      }),
    });

    await watcher.pollOnce();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.channelId, "ch-pr-new");
    assert.equal(watcher.getTrackedAlerts()[key]?.channelId, "ch-pr-new");
    assert.equal(watcher.getTrackedAlerts()[key]?.messageId, "msg-reposted");
    watcher.stop();
  });

  it("preserves active ready PR alert records during state pruning even past staleMs or cap", () => {
    const pruned = pruneState(
      {
        version: 2,
        users: {},
        prAlerts: {
          "org/repo#1": {
            repo: "org/repo",
            prNumber: 1,
            headSha: "sha-ready",
            channelId: "ch-pr",
            messageId: "m-ready",
            title: "Long-lived ready PR",
            url: "https://github.com/org/repo/pull/1",
            status: "ready",
            alertedAt: 1_000,
            updatedAt: 1_000,
          },
          "org/repo#2": {
            repo: "org/repo",
            prNumber: 2,
            headSha: "sha-merged",
            channelId: "ch-pr",
            messageId: "m-merged",
            title: "Recent merged PR",
            url: "https://github.com/org/repo/pull/2",
            status: "merged",
            alertedAt: 9_999_999_999,
            updatedAt: 9_999_999_999,
          },
        },
      },
      10_000_000_000,
      { staleMs: 1_000, maxPrAlerts: 1 },
    );
    assert.ok(pruned.prAlerts?.["org/repo#1"]);
    assert.equal(pruned.prAlerts?.["org/repo#2"], undefined);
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

  it("uses concrete local interface IP from lockfile when matching configured statuspage_bind", () => {
    const homeDir = makeTempDir("sp-iface-");
    const piDir = path.join(homeDir, ".pi");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "statuspage-server.lock"),
      JSON.stringify({ pid: process.pid, port: 49124, bind: "10.20.30.25" }),
      "utf8",
    );

    const endpoint = resolveStatusPageEndpoint({
      homeDir,
      env: { HOME: homeDir },
      configuredBind: "10.20.30.25",
      interfaces: {
        eth0: [{ address: "10.20.30.25", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "10.20.30.25/24" }],
      },
    });
    assert.equal(endpoint.host, "10.20.30.25");
    assert.equal(endpoint.port, 49124);
  });

  it("finds a Status Page that follows the bind address of the hub", () => {
    const previous = process.env.PI_WS_BIND;
    process.env.PI_WS_BIND = "10.20.30.25";
    try {
      const eth0 = [{ address: "10.20.30.25", netmask: "255.255.255.0", family: "IPv4" as const, mac: "00:00:00:00:00:00", internal: false, cidr: "10.20.30.25/24" }];
      const endpoint = resolveStatusPageEndpoint({ homeDir: "/nonexistent", env: { PI_STATUSPAGE_PORT: "49127" }, interfaces: { eth0 } });
      assert.deepEqual(endpoint, { host: "10.20.30.25", port: 49127 });
    } finally {
      if (previous === undefined) delete process.env.PI_WS_BIND;
      else process.env.PI_WS_BIND = previous;
    }
  });

  it("rejects non-loopback local interface IP in lockfile when statuspage_bind is loopback", () => {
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

  it("rejects remote IP matching statuspage_bind when absent from local network interfaces", () => {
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
