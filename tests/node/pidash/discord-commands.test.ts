/**
 * Unit tests for Discord slash command schemas, autocomplete filters, interactive controls,
 * and response formatters (#1843, #1845, and #1846: `/steer`, `/followup`, `/undo`, `/redo`,
 * `/new-session`, `/tasks`, `/worktrees`, `/usage`, `/mcp`, `/coms`, `/memory`, and read-only `/settings`).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import {
  COMS_ACTION_VALUES,
  DISCORD_AUTOCOMPLETE_LIMIT,
  DISCORD_SLASH_COMMAND_NAMES,
  MCP_ACTION_VALUES,
  MEMORY_ACTION_VALUES,
  MEMORY_CATEGORY_VALUES,
  MEMORY_DREAM_ACTION_VALUES,
  NEW_SESSION_SID_VALUE_PREFIX,
  TASK_ACTION_VALUES,
  TASK_ASSIGNEE_VALUES,
  USAGE_PERIOD_VALUES,
  USAGE_SCOPE_VALUES,
  WORKTREE_ACTION_VALUES,
  buildGuildCommandPayloads,
  buildUsageEmbed,
  collectKnownProjectPaths,
  filterComsPeerChoices,
  filterCwdChoices,
  filterMcpServerChoices,
  filterSettingCategoryChoices,
  filterSettingKeyChoices,
  filterWorktreeChoices,
  formatComsListResponse,
  formatComsQueueResponse,
  formatMcpListResponse,
  formatMcpOpResponse,
  formatMemoryAddResponse,
  formatMemoryDreamResponse,
  formatMemoryForgetResponse,
  formatMemorySearchResponse,
  formatMemoryStatusResponse,
  formatNewSessionResponse,
  formatSettingsResponse,
  formatSnapshotResultResponse,
  formatTurnControlReply,
  formatWorktreesResponse,
  normalizeTaskId,
  resolveWorktreeTarget,
  validateNewSessionCwd,
  type UsagePayloadLike,
} from "../../../extensions/pidash/discord-commands.ts";
import {
  TASK_COMPLETION_NOTE_MAX,
  buildTaskCompleteModal,
  buildTaskControls,
  buildWorktreeRemoveConfirmControls,
  parseTaskCustomId,
  parseWorktreeCustomId,
} from "../../../extensions/pidash/discord-prompt-controls.ts";
import type { WorktreeItem, WorktreeListPayload } from "../../../extensions/shared/types.ts";
import { clearSettingsCache, setGlobalSettingsPath } from "../../../extensions/orchestrator/project-settings.ts";
import { makeTempDir } from "../helpers/temp-dirs.js";
import { isolatedGitEnv } from "../helpers/isolated-env.js";

const discordJs = createRequire(import.meta.url)("discord.js");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pidash-discord-commands-"));
after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const guildPayloads = buildGuildCommandPayloads({
  SlashCommandBuilder: discordJs.SlashCommandBuilder,
  ContextMenuCommandBuilder: discordJs.ContextMenuCommandBuilder,
  ApplicationCommandType: discordJs.ApplicationCommandType,
  InteractionContextType: discordJs.InteractionContextType,
  ApplicationIntegrationType: discordJs.ApplicationIntegrationType,
});
const commandPayloads = guildPayloads;

const controlBuilders = {
  ActionRowBuilder: discordJs.ActionRowBuilder,
  ButtonBuilder: discordJs.ButtonBuilder,
  ButtonStyle: discordJs.ButtonStyle,
  StringSelectMenuBuilder: discordJs.StringSelectMenuBuilder,
};

const modalBuilders = {
  ActionRowBuilder: discordJs.ActionRowBuilder,
  ModalBuilder: discordJs.ModalBuilder,
  TextInputBuilder: discordJs.TextInputBuilder,
  TextInputStyle: discordJs.TextInputStyle,
};

function makeWorktree(overrides: Partial<WorktreeItem> = {}): WorktreeItem {
  return {
    id: "/repo/.worktrees/feat-x",
    path: "/repo/.worktrees/feat-x",
    relativePath: ".worktrees/feat-x",
    label: "feat-x",
    head: "111111122222",
    branch: "feat/x",
    detached: false,
    bare: false,
    isMain: false,
    isCurrent: false,
    locked: false,
    prunable: false,
    dirtyText: "clean",
    tags: [],
    peers: [],
    canRemove: true,
    ...overrides,
  };
}

function makeUsagePayload(overrides: Partial<UsagePayloadLike> = {}): UsagePayloadLike {
  return {
    period: "today",
    db_available: true,
    totals: {
      cost_usd: 4.5,
      input_tokens: 100_000,
      output_tokens: 20_000,
      cache_read_tokens: 400_000,
      cache_write_tokens: 50_000,
      reasoning_tokens: 5_000,
      total_tokens: 575_000,
      cache_hit_pct: 72.7,
      turns: 14,
      sessions: 2,
      projects: 2,
    },
    models: [
      {
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        turns: 10,
        input_tokens: 80_000,
        output_tokens: 15_000,
        cache_read_tokens: 350_000,
        cache_write_tokens: 40_000,
        reasoning_tokens: 0,
        total_tokens: 485_000,
        cache_hit_pct: 74.5,
        cost_usd: 3.5,
        share_pct: 77.8,
      },
      {
        provider: "google",
        model: "gemini-2.5-pro",
        turns: 4,
        input_tokens: 20_000,
        output_tokens: 5_000,
        cache_read_tokens: 50_000,
        cache_write_tokens: 10_000,
        reasoning_tokens: 5_000,
        total_tokens: 90_000,
        cache_hit_pct: 62.5,
        cost_usd: 1.0,
        share_pct: 22.2,
      },
    ],
    projects: [
      {
        project_key: "pi-config",
        project_name: "pi-config",
        cost_usd: 3.5,
        total_tokens: 485_000,
        input_tokens: 80_000,
        output_tokens: 15_000,
        cache_read_tokens: 350_000,
        cache_write_tokens: 40_000,
        reasoning_tokens: 0,
        cache_hit_pct: 74.5,
        turns: 10,
        sessions_count: 1,
        models: [
          {
            provider: "anthropic",
            model: "claude-sonnet-4-5",
            turns: 10,
            input_tokens: 80_000,
            output_tokens: 15_000,
            cache_read_tokens: 350_000,
            cache_write_tokens: 40_000,
            reasoning_tokens: 0,
            total_tokens: 485_000,
            cache_hit_pct: 74.5,
            cost_usd: 3.5,
            share_pct: 100,
          },
        ],
        sessions: [
          {
            session_id: "sess-1",
            session_name: "main-session",
            session_cwd: "/repo/pi-config",
            turns: 10,
            cost_usd: 3.5,
            total_tokens: 485_000,
            input_tokens: 80_000,
            output_tokens: 15_000,
            cache_read_tokens: 350_000,
            cache_write_tokens: 40_000,
            reasoning_tokens: 0,
            cache_hit_pct: 74.5,
            models: [
              {
                provider: "anthropic",
                model: "claude-sonnet-4-5",
                turns: 10,
                input_tokens: 80_000,
                output_tokens: 15_000,
                cache_read_tokens: 350_000,
                cache_write_tokens: 40_000,
                reasoning_tokens: 0,
                total_tokens: 485_000,
                cache_hit_pct: 74.5,
                cost_usd: 3.5,
                share_pct: 100,
              },
            ],
          },
          {
            session_id: "peer-1",
            session_name: "peer:worker",
            session_cwd: "/repo/pi-config/.worktrees/w1",
            is_peer: true,
            parent_session_id: "sess-1",
            turns: 2,
            cost_usd: 0.4,
            total_tokens: 40_000,
            input_tokens: 10_000,
            output_tokens: 2_000,
            cache_read_tokens: 25_000,
            cache_write_tokens: 3_000,
            reasoning_tokens: 0,
            cache_hit_pct: 65.8,
            models: [],
          },
        ],
      },
      {
        project_key: "other-repo",
        project_name: "other-repo",
        cost_usd: 1.0,
        total_tokens: 90_000,
        input_tokens: 20_000,
        output_tokens: 5_000,
        cache_read_tokens: 50_000,
        cache_write_tokens: 10_000,
        reasoning_tokens: 5_000,
        cache_hit_pct: 62.5,
        turns: 4,
        sessions_count: 1,
        models: [],
        sessions: [],
      },
    ],
    ...overrides,
  };
}

describe("guild slash command definitions (#1846)", () => {
  const byName = (name: string) => commandPayloads.find((cmd: any) => cmd.name === name);

  it("includes worktrees in canonical slash command names", () => {
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("worktrees"));
  });

  it("includes usage in canonical slash command names", () => {
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("usage"));
  });

  it("defines optional interactive action choices on /tasks", () => {
    const tasks = byName("tasks");
    assert.ok(tasks);
    const action = tasks.options?.find((o: any) => o.name === "action");
    assert.deepEqual(action?.choices?.map((c: any) => c.value), [...TASK_ACTION_VALUES]);
    assert.notEqual(action?.required, true);
  });

  it("defines assignee choices on /tasks", () => {
    const tasks = byName("tasks");
    const assignee = tasks?.options?.find((o: any) => o.name === "assignee");
    assert.deepEqual(assignee?.choices?.map((c: any) => c.value), [...TASK_ASSIGNEE_VALUES]);
  });

  it("defines /worktrees with action choices", () => {
    const wt = byName("worktrees");
    assert.ok(wt);
    const action = wt.options?.find((o: any) => o.name === "action");
    assert.deepEqual(action?.choices?.map((c: any) => c.value), [...WORKTREE_ACTION_VALUES]);
    assert.notEqual(action?.required, true);
  });

  it("enables autocomplete on /worktrees target option", () => {
    const wt = byName("worktrees");
    const target = wt?.options?.find((o: any) => o.name === "target");
    assert.equal(target?.autocomplete, true);
    assert.notEqual(target?.required, true);
  });

  it("defines /usage with period choices", () => {
    const usage = byName("usage");
    assert.ok(usage);
    const period = usage.options?.find((o: any) => o.name === "period");
    assert.deepEqual(period?.choices?.map((c: any) => c.value), [...USAGE_PERIOD_VALUES]);
    assert.notEqual(period?.required, true);
  });

  it("defines /usage with scope choices", () => {
    const usage = byName("usage");
    const scope = usage?.options?.find((o: any) => o.name === "scope");
    assert.deepEqual(scope?.choices?.map((c: any) => c.value), [...USAGE_SCOPE_VALUES]);
    assert.notEqual(scope?.required, true);
  });
});

describe("task interactive controls (#1846)", () => {
  it("normalizes task ids with leading hash prefixes", () => {
    assert.equal(normalizeTaskId(" #42 "), "42");
    assert.equal(normalizeTaskId("7"), "7");
  });

  it("renders Complete buttons exclusively for open user-assigned tasks", () => {
    const rows = buildTaskControls(
      [
        { id: "1", subject: "Agent pending", status: "pending", assignee: "llm" },
        { id: "2", subject: "Merge PR #10", status: "pending", assignee: "user" },
        { id: "3", subject: "Done user task", status: "completed", assignee: "user" },
        { id: "4", subject: "Verify deploy", status: "in_progress", assignee: "user" },
        { id: "5", subject: "Deleted user task", status: "deleted", assignee: "user" },
      ],
      controlBuilders,
    );
    assert.equal(rows.length, 1);
    const buttons = rows[0]!.toJSON().components;
    assert.deepEqual(
      buttons.map((b: any) => b.custom_id),
      ["task-complete-modal:2", "task-complete-modal:4"],
    );
  });

  it("returns empty controls when no open user-assigned tasks exist", () => {
    const rows = buildTaskControls(
      [{ id: "1", subject: "Agent task", status: "pending", assignee: "llm" }],
      controlBuilders,
    );
    assert.deepEqual(rows, []);
  });

  it("builds a completion modal with optional completion_note capped at 200 chars", () => {
    const modal = buildTaskCompleteModal({ id: "9", subject: "Merge PR" }, modalBuilders).toJSON();
    assert.equal(modal.custom_id, "task-complete-submit:9");
    const input = modal.components[0]?.components[0];
    assert.equal(input.custom_id, "completion_note");
    assert.equal(input.required, false);
    assert.equal(input.max_length, TASK_COMPLETION_NOTE_MAX);
  });

  it("parses task modal open custom id", () => {
    assert.deepEqual(parseTaskCustomId("task-complete-modal:12"), { kind: "complete-modal-open", taskId: "12" });
  });

  it("parses task modal submit custom id", () => {
    assert.deepEqual(parseTaskCustomId("task-complete-submit:12"), { kind: "complete-modal-submit", taskId: "12" });
  });

  it("parses tokenized task modal submit custom id", () => {
    assert.deepEqual(parseTaskCustomId("task-complete-submit:12:tok-9"), {
      kind: "complete-modal-submit",
      taskId: "12",
      token: "tok-9",
    });
  });

  it("ignores non-task custom ids in parseTaskCustomId", () => {
    assert.equal(parseTaskCustomId("answer-modal:12"), null);
  });
});

describe("worktrees autocomplete, formatting, and confirmation controls (#1846)", () => {
  it("excludes main or current worktrees from autocomplete choices", () => {
    const choices = filterWorktreeChoices(
      [
        makeWorktree({ path: "/repo", relativePath: ".", branch: "main", isMain: true, canRemove: false }),
        makeWorktree({ path: "/repo/.worktrees/curr", relativePath: ".worktrees/curr", branch: "feat/curr", isCurrent: true, canRemove: false }),
        makeWorktree({ path: "/repo/.worktrees/other", relativePath: ".worktrees/other", branch: "feat/other", canRemove: true }),
      ],
      "",
    );
    assert.equal(choices.length, 1);
    assert.equal(choices[0]?.value, ".worktrees/other");
  });

  it("caps worktree autocomplete choices at Discord's 25-item limit", () => {
    const many = Array.from({ length: 35 }, (_, i) =>
      makeWorktree({
        id: `/repo/.worktrees/wt-${i}`,
        path: `/repo/.worktrees/wt-${i}`,
        relativePath: `.worktrees/wt-${i}`,
        branch: `feat/wt-${i}`,
      }),
    );
    const choices = filterWorktreeChoices(many, "");
    assert.equal(choices.length, DISCORD_AUTOCOMPLETE_LIMIT);
  });

  it("resolves worktree targets by relative path or branch name", () => {
    const wt = makeWorktree({ path: "/repo/.worktrees/foo", relativePath: ".worktrees/foo", branch: "feat/foo" });
    assert.equal(resolveWorktreeTarget([wt], ".worktrees/foo")?.path, "/repo/.worktrees/foo");
    assert.equal(resolveWorktreeTarget([wt], "feat/foo")?.path, "/repo/.worktrees/foo");
    assert.equal(resolveWorktreeTarget([wt], "missing"), null);
  });

  it("formats worktrees list with branch, dirty status, PR link, peer info", () => {
    const payload: WorktreeListPayload = {
      cwd: "/repo",
      linkedCount: 1,
      dirtyCount: 1,
      inLinkedWorktree: false,
      worktrees: [
        makeWorktree({ path: "/repo", relativePath: ".", branch: "main", isMain: true, isCurrent: true, canRemove: false }),
        makeWorktree({
          path: "/repo/.worktrees/pr-1846",
          relativePath: ".worktrees/pr-1846",
          branch: "feat/issue-1846",
          dirty: { total: 2, modified: 1, added: 1, deleted: 0, untracked: 0 },
          dirtyText: "2 dirty",
          pr: { number: 1846, url: "https://github.com/myk-org/pi-config/pull/1846" },
          peers: [{ name: "worker-1", project: "pi-config", cwd: "/repo/.worktrees/pr-1846", busy: true, pid: 123, purpose: "PR" }],
        }),
      ],
    };
    const text = formatWorktreesResponse(payload, "pi-config");
    assert.match(text, /Worktrees — pi-config/);
    assert.match(text, /`feat\/issue-1846`/);
    assert.match(text, /2 dirty/);
    assert.match(text, /\[PR #1846\]\(https:\/\/github\.com\/myk-org\/pi-config\/pull\/1846\)/);
    assert.match(text, /peer: `worker-1`/);
  });

  it("builds standard confirmation buttons for worktree removal", () => {
    const stdButtons = buildWorktreeRemoveConfirmControls("tok-1", { force: false }, controlBuilders)[0]!.toJSON().components;
    assert.deepEqual(
      stdButtons.map((b: any) => b.custom_id),
      ["wt-remove-confirm:tok-1", "wt-remove-cancel:tok-1"],
    );
  });

  it("builds force confirmation buttons for dirty worktree removal", () => {
    const forceButtons = buildWorktreeRemoveConfirmControls("tok-2", { force: true }, controlBuilders)[0]!.toJSON().components;
    assert.deepEqual(
      forceButtons.map((b: any) => b.custom_id),
      ["wt-remove-force:tok-2", "wt-remove-cancel:tok-2"],
    );
  });

  it("parses worktree remove confirm custom id", () => {
    assert.deepEqual(parseWorktreeCustomId("wt-remove-confirm:abc"), { kind: "remove-confirm", token: "abc", force: false });
  });

  it("parses worktree force remove custom id", () => {
    assert.deepEqual(parseWorktreeCustomId("wt-remove-force:abc"), { kind: "remove-confirm", token: "abc", force: true });
  });

  it("parses worktree remove cancel custom id", () => {
    assert.deepEqual(parseWorktreeCustomId("wt-remove-cancel:abc"), { kind: "remove-cancel", token: "abc" });
  });

  it("ignores unrelated custom ids in parseWorktreeCustomId", () => {
    assert.equal(parseWorktreeCustomId("unrelated:abc"), null);
  });
});

describe("buildUsageEmbed (#1846)", () => {
  it("formats session-scoped usage embed with cost breakdown", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload(),
      period: "today",
      scope: "session",
      sessionId: "sess-1",
      sessionName: "main-session",
      updatedAt: 1_750_000_000_000,
    });
    assert.match(embed.title ?? "", /main-session \(Today\)/);
    assert.match(embed.description ?? "", /Spawned peers \(1\): \*\*\$0\.40\*\*/);
    const costField = embed.fields?.find((f) => f.name === "Cost");
    assert.equal(costField?.value, "**$3.50**");
    const modelsField = embed.fields?.find((f) => f.name === "Models");
    assert.match(modelsField?.value ?? "", /anthropic\/claude-sonnet-4-5/);
  });

  it("formats project-scoped usage embed with top sessions", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload(),
      period: "7d",
      scope: "project",
      sessionCwd: "/repo/pi-config/.worktrees/feature-a",
      updatedAt: 1_750_000_000_000,
    });
    assert.match(embed.title ?? "", /pi-config \(Last 7 days\)/);
    const sessionsField = embed.fields?.find((f) => f.name === "Top Sessions");
    assert.match(sessionsField?.value ?? "", /main-session/);
  });

  it("formats all-projects usage embed with top projects", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload(),
      period: "all",
      scope: "all",
      updatedAt: 1_750_000_000_000,
    });
    assert.match(embed.title ?? "", /All Projects \(All time\)/);
    const costField = embed.fields?.find((f) => f.name === "Cost");
    assert.equal(costField?.value, "**$4.50**");
    const projectsField = embed.fields?.find((f) => f.name === "Top Projects");
    assert.match(projectsField?.value ?? "", /pi-config/);
    assert.match(projectsField?.value ?? "", /other-repo/);
  });

  it("does not match another repository sharing the same directory basename in project usage", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload(),
      period: "7d",
      scope: "project",
      sessionCwd: "/different-root/pi-config",
      updatedAt: 1_750_000_000_000,
    });
    assert.match(embed.description ?? "", /No recorded project usage/);
  });

  it("falls back to live session totals when usage db is unavailable for all-time period", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload({ db_available: false }),
      period: "all",
      scope: "session",
      sessionId: "sess-live",
      sessionName: "live-dev",
      liveSessionCostUsd: 0.12,
      liveSessionUsageTotals: { input: 5000, output: 1000, cacheRead: 2000, cacheWrite: 0, totalTokens: 8000, cost: 0.12 },
    });
    assert.match(embed.title ?? "", /live-dev \(Live Session\)/);
    assert.equal(embed.fields?.find((f) => f.name === "Cost")?.value, "**$0.12**");
  });

  it("does not substitute cumulative live totals for today usage when session has no today rows", () => {
    const embed = buildUsageEmbed({
      usage: makeUsagePayload(),
      period: "today",
      scope: "session",
      sessionId: "sess-older",
      sessionName: "older-session",
      liveSessionCostUsd: 5.5,
      liveSessionUsageTotals: { input: 5000, output: 1000, cacheRead: 2000, cacheWrite: 0, totalTokens: 8000, cost: 5.5 },
    });
    assert.match(embed.description ?? "", /No recorded usage for this session in \*\*Today\*\*/);
    assert.equal(embed.fields, undefined);
  });
});

const guildCommandByName = (name: string) => guildPayloads.find((cmd: any) => cmd.name === name);

describe("guild slash command registration for turn/session controls (#1845)", () => {
  const byName = guildCommandByName;

  it("includes all five turn/session control commands in DISCORD_SLASH_COMMAND_NAMES", () => {
    for (const cmd of ["steer", "followup", "undo", "redo", "new-session"]) {
      assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes(cmd), `missing /${cmd}`);
    }
  });

  it("registers /steer with a required message string option", () => {
    const steer = byName("steer");
    assert.ok(steer);
    const opt = steer.options?.find((o: any) => o.name === "message");
    assert.ok(opt);
    assert.equal(opt.required, true);
    assert.deepEqual(steer.contexts, [discordJs.InteractionContextType.Guild]);
  });

  it("registers /followup with a required message string option", () => {
    const followup = byName("followup");
    assert.ok(followup);
    const opt = followup.options?.find((o: any) => o.name === "message");
    assert.ok(opt);
    assert.equal(opt.required, true);
    assert.deepEqual(followup.contexts, [discordJs.InteractionContextType.Guild]);
  });

  it("registers /undo as a zero-option guild slash command", () => {
    const undo = byName("undo");
    assert.ok(undo);
    assert.deepEqual(undo.options ?? [], []);
    assert.deepEqual(undo.contexts, [discordJs.InteractionContextType.Guild]);
  });

  it("registers /redo as a zero-option guild slash command", () => {
    const redo = byName("redo");
    assert.ok(redo);
    assert.deepEqual(redo.options ?? [], []);
    assert.deepEqual(redo.contexts, [discordJs.InteractionContextType.Guild]);
  });

  it("registers /new-session with cwd autocomplete, model autocomplete, optional prompt", () => {
    const cmd = byName("new-session");
    assert.ok(cmd);
    const cwdOpt = cmd.options?.find((o: any) => o.name === "cwd");
    const modelOpt = cmd.options?.find((o: any) => o.name === "model");
    const promptOpt = cmd.options?.find((o: any) => o.name === "prompt");
    assert.equal(cwdOpt?.autocomplete, true);
    assert.notEqual(cwdOpt?.required, true);
    assert.equal(modelOpt?.autocomplete, true);
    assert.notEqual(modelOpt?.required, true);
    assert.ok(promptOpt);
    assert.notEqual(promptOpt.required, true);
  });
});

describe("turn control reply formatting (#1845)", () => {
  it("formats busy /steer confirmation as mid-turn steering", () => {
    const text = formatTurnControlReply("steer", "pi-config", "Check the failing test first", true);
    assert.match(text, /Steering pi-config/);
    assert.match(text, /Check the failing test first/);
  });

  it("formats idle /steer confirmation as immediate delivery", () => {
    const text = formatTurnControlReply("steer", "pi-config", "Run lint", false);
    assert.match(text, /idle/);
    assert.match(text, /Run lint/);
  });

  it("formats busy /followup confirmation as queued after current turn", () => {
    const text = formatTurnControlReply("followup", "pi-config", "Open a PR when done", true);
    assert.match(text, /Queued follow-up/);
    assert.match(text, /Open a PR when done/);
  });

  it("formats idle /followup confirmation as started immediately", () => {
    const text = formatTurnControlReply("followup", "pi-config", "Summarize status", false);
    assert.match(text, /idle/);
    assert.match(text, /Summarize status/);
  });
});

describe("snapshot result formatting (#1845)", () => {
  it("formats a successful /undo snapshot summary", () => {
    const text = formatSnapshotResultResponse(
      "undo",
      { ok: true, action: "undo", level: "info", message: 'Undid turn: "Fix bug"\nRestored (1): a.ts' },
      "pi-config",
    );
    assert.match(text, /↩️/);
    assert.match(text, /\/undo — pi-config/);
    assert.match(text, /Restored \(1\): a\.ts/);
  });

  it("formats an unavailable /redo response with info icon", () => {
    const text = formatSnapshotResultResponse(
      "redo",
      { ok: false, action: "redo", level: "info", message: "Nothing to redo." },
      "pi-config",
    );
    assert.match(text, /ℹ️/);
    assert.match(text, /Nothing to redo\./);
  });

  it("formats a failed /undo response with error icon", () => {
    const text = formatSnapshotResultResponse(
      "undo",
      { ok: false, action: "undo", level: "error", message: "Failed to undo turn snapshot: conflict" },
      "pi-config",
    );
    assert.match(text, /❌/);
    assert.match(text, /conflict/);
  });
});

describe("project cwd autocomplete (#1845)", () => {
  it("collects only active project paths by default", () => {
    const entries = collectKnownProjectPaths({
      sessions: [
        { sessionId: "s1", cwd: "/repo/alpha", name: "alpha-live", active: true },
        { sessionId: "s2", cwd: "/repo/inactive", name: "inactive", active: false },
      ],
      mappings: {
        "old-1": { cwd: "/repo/alpha", projectName: "alpha-old" },
        "old-2": { cwd: "/repo/beta", projectName: "beta" },
      },
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.cwd, "/repo/alpha");
    assert.equal(entries[0]?.active, true);
  });

  it("includes persisted inactive mappings when includeInactive is true", () => {
    const entries = collectKnownProjectPaths({
      sessions: [{ sessionId: "s1", cwd: "/repo/alpha", name: "alpha-live", active: true }],
      mappings: { "old-2": { cwd: "/repo/beta", projectName: "beta" } },
      includeInactive: true,
    });
    assert.equal(entries.length, 2);
    assert.equal(entries.find((e) => e.cwd === "/repo/beta")?.active, false);
  });

  it("prioritizes the preferred cwd first in filterCwdChoices", () => {
    const choices = filterCwdChoices(
      [
        { cwd: "/repo/zeta", label: "zeta", active: true },
        { cwd: "/repo/alpha", label: "alpha", active: true },
        { cwd: "/repo/old", label: "old", active: false },
      ],
      "",
      "/repo/zeta",
    );
    assert.equal(choices[0]?.value, "/repo/zeta");
    assert.match(choices[0]?.name ?? "", /^✓ /);
    assert.equal(choices[1]?.value, "/repo/alpha");
    assert.equal(choices[2]?.value, "/repo/old");
  });

  it("caps cwd autocomplete choices at Discord's 25-item limit", () => {
    const entries = Array.from({ length: 40 }, (_, i) => ({
      cwd: `/repo/project-${i}`,
      label: `project-${i}`,
      active: true,
    }));
    const choices = filterCwdChoices(entries, "");
    assert.equal(choices.length, DISCORD_AUTOCOMPLETE_LIMIT);
  });

  it("uses sid prefix value when a directory path exceeds 100 chars", () => {
    const longCwd = `/repo/${"nested/".repeat(20)}workspace`;
    assert.ok(longCwd.length > 100);
    const choices = filterCwdChoices(
      [{ cwd: longCwd, label: "long-proj", sessionId: "sess-long", active: true }],
      "",
    );
    assert.equal(choices.length, 1);
    assert.equal(choices[0]?.value, `${NEW_SESSION_SID_VALUE_PREFIX}sess-long`);
  });

  it("rejects relative paths in validateNewSessionCwd", () => {
    const res = validateNewSessionCwd("relative/repo");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /absolute path/i);
  });

  it("rejects parent directory traversal segments in validateNewSessionCwd", () => {
    const res = validateNewSessionCwd("/repo/a/../b");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /\.\./);
  });

  it("rejects control characters in validateNewSessionCwd", () => {
    const res = validateNewSessionCwd("/repo/a\nb");
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /control characters/i);
  });

  it("rejects file paths that are not directories in validateNewSessionCwd", () => {
    const filePath = path.join(tmpRoot, "not-a-dir.txt");
    fs.writeFileSync(filePath, "hello", "utf8");
    const res = validateNewSessionCwd(filePath);
    assert.equal(res.ok, false);
    if (!res.ok) assert.match(res.error, /not a directory/i);
  });

  it("accepts an existing directory in validateNewSessionCwd", () => {
    const dirPath = path.join(tmpRoot, "valid-repo");
    fs.mkdirSync(dirPath, { recursive: true });
    const res = validateNewSessionCwd(dirPath);
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.cwd, path.resolve(dirPath));
  });

  it("formats a successful /new-session response with model, prompt, linked channel", () => {
    const text = formatNewSessionResponse(
      { ok: true, cwd: "/repo/pi-config", model: "anthropic/claude-sonnet-4-5", promptSent: true },
      { sessionName: "pi-config", channelId: "chan-99" },
    );
    assert.match(text, /Started a new session in \*\*pi-config\*\*/);
    assert.match(text, /\/repo\/pi-config/);
    assert.match(text, /anthropic\/claude-sonnet-4-5/);
    assert.match(text, /Initial prompt sent/);
    assert.match(text, /<#chan-99>/);
  });

  it("formats a cancelled /new-session response cleanly", () => {
    const text = formatNewSessionResponse({ ok: false, cancelled: true });
    assert.match(text, /cancelled/i);
  });

  it("formats /new-session promptError instead of claiming prompt sent", () => {
    const text = formatNewSessionResponse(
      { ok: true, cwd: "/repo/pi-config", promptSent: false, promptError: "provider rejected" },
      { sessionName: "pi-config" },
    );
    assert.match(text, /Initial prompt failed: provider rejected/);
    assert.doesNotMatch(text, /Initial prompt sent\./);
  });
});

describe("guild slash command schemas (#1843)", () => {
  const byName = guildCommandByName;

  it("includes settings in DISCORD_SLASH_COMMAND_NAMES", () => {
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("settings"));
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("mcp"));
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("coms"));
    assert.ok(DISCORD_SLASH_COMMAND_NAMES.includes("memory"));
  });

  it("registers /mcp action choices", () => {
    const mcp = byName("mcp");
    assert.ok(mcp);
    const actionOpt = mcp.options?.find((o: any) => o.name === "action");
    assert.deepEqual(actionOpt?.choices?.map((c: any) => c.value), [...MCP_ACTION_VALUES]);
  });

  it("enables autocomplete on /mcp server option", () => {
    const mcp = byName("mcp");
    const serverOpt = mcp?.options?.find((o: any) => o.name === "server");
    assert.equal(serverOpt?.autocomplete, true);
  });

  it("registers /coms action choices", () => {
    const coms = byName("coms");
    assert.ok(coms);
    const actionOpt = coms.options?.find((o: any) => o.name === "action");
    assert.deepEqual(actionOpt?.choices?.map((c: any) => c.value), [...COMS_ACTION_VALUES]);
  });

  it("enables peer autocomplete on /coms", () => {
    const coms = byName("coms");
    const peerOpt = coms?.options?.find((o: any) => o.name === "peer");
    assert.equal(peerOpt?.autocomplete, true);
    assert.ok(coms?.options?.find((o: any) => o.name === "message"));
  });

  it("registers /memory action choices", () => {
    const memory = byName("memory");
    assert.ok(memory);
    const actionOpt = memory.options?.find((o: any) => o.name === "action");
    assert.deepEqual(actionOpt?.choices?.map((c: any) => c.value), [...MEMORY_ACTION_VALUES]);
  });

  it("registers /memory category choices", () => {
    const memory = byName("memory");
    const catOpt = memory?.options?.find((o: any) => o.name === "category");
    assert.deepEqual(catOpt?.choices?.map((c: any) => c.value), [...MEMORY_CATEGORY_VALUES]);
  });

  it("registers /memory dream_action choices", () => {
    const memory = byName("memory");
    const dreamOpt = memory?.options?.find((o: any) => o.name === "dream_action");
    assert.deepEqual(dreamOpt?.choices?.map((c: any) => c.value), [...MEMORY_DREAM_ACTION_VALUES]);
  });

  it("registers /settings with read-only filter options only", () => {
    const settings = byName("settings");
    assert.ok(settings);
    const optionNames = (settings.options ?? []).map((o: any) => o.name);
    assert.deepEqual(optionNames, ["key", "category"]);
    assert.equal(settings.options?.[0]?.autocomplete, true);
    assert.equal(settings.options?.[1]?.autocomplete, true);
  });
});

describe("autocomplete helpers (#1843)", () => {
  it("prepends all choice in filterMcpServerChoices when includeAll is enabled", () => {
    const choices = filterMcpServerChoices([{ name: "jira", status: "connected" }], "", { includeAll: true });
    assert.equal(choices[0]?.value, "all");
    assert.equal(choices[1]?.value, "jira");
  });

  it("includes stopped peers in filterComsPeerChoices", () => {
    const choices = filterComsPeerChoices(
      [{ name: "worker-a", busy: true, project: "demo" }],
      [{ name: "worker-b", project: "demo", stopped: true }],
      "worker",
    );
    assert.deepEqual(choices.map((c) => c.value), ["worker-a", "worker-b"]);
    assert.match(choices[1]?.name ?? "", /stopped/);
  });

  it("filters setting keys for /settings autocomplete", () => {
    const keyChoices = filterSettingKeyChoices("enforce_agent");
    assert.ok(keyChoices.some((c) => c.value === "enforce_agent_routing"));
    assert.equal(keyChoices.find((c) => c.value === "enforce_agent_routing")?.name.includes("🔒"), false);
  });

  it("filters setting categories for /settings autocomplete", () => {
    const catChoices = filterSettingCategoryChoices("security");
    assert.ok(catChoices.some((c) => c.value === "Permissions & Security"));
  });
});

describe("response formatters (#1843)", () => {
  it("formats MCP server list with status indicators", () => {
    const listText = formatMcpListResponse(
      { servers: [{ name: "jira", status: "connected", tools: 4 }, { name: "slack", status: "failed", error: "auth expired" }, { name: "docs", status: "disconnected" }] },
      "pi-config",
    );
    const mark = (name: string) => listText.split("\n").find((line) => line.includes(name))?.trim().slice(0, 4);
    assert.notEqual(mark("jira"), mark("docs"), "a disconnected server is not shown as OK");
    assert.match(listText, /MCP Servers — pi-config/);
    assert.match(listText, /jira/);
    assert.match(listText, /auth expired/);
  });

  it("formats MCP op result cleanly", () => {
    const opText = formatMcpOpResponse({ op: "reconnect", server: "jira", ok: true, output: "Reconnected to jira" }, "pi-config");
    assert.match(opText, /MCP reconnect succeeded/);
    assert.match(opText, /Reconnected to jira/);
  });

  it("formats COMS peer list including stopped revivable peers", () => {
    const listText = formatComsListResponse(
      {
        ownProject: "demo",
        peers: [{ name: "peer-1", busy: false, contextUsedPct: 22, queueDepth: 1 }],
        stoppedPeers: [{ name: "peer-2", stopped: true }],
      },
      "demo",
    );
    assert.match(listText, /peer-1/);
    assert.match(listText, /peer-2.*stopped/);
  });

  it("formats COMS inbound with outbound pending queue entries", () => {
    const queueText = formatComsQueueResponse(
      {
        active: true,
        items: [{ msg_id: "in-1", sender_name: "peer-1", status: "pending", prompt: "check build" }],
        outbound: [{ msg_id: "out-1", target_name: "peer-3", status: "pending" }],
      },
      "demo",
    );
    assert.match(queueText, /Inbound \(1\)/);
    assert.match(queueText, /Outbound pending \(1\)/);
    assert.match(queueText, /peer-3/);
  });

  it("formats Memory status response with budget percentage", () => {
    assert.match(
      formatMemoryStatusResponse({ usagePct: 42, topics: [{ name: "lessons", entryCount: 5, hotness: 8 }] }, "demo"),
      /42%.*lessons/s,
    );
  });

  it("formats Memory search hits with entry IDs", () => {
    assert.match(
      formatMemorySearchResponse({ ok: true, query: "dco", results: [{ id: "abc12345", category: "lesson", text: "Always sign off" }] }),
      /abc12345.*Always sign off/,
    );
  });

  it("formats Memory add result", () => {
    assert.match(formatMemoryAddResponse({ ok: true, message: "Added lesson" }), /Memory add.*Added lesson/);
  });

  it("formats ambiguous Memory forget candidates", () => {
    assert.match(
      formatMemoryForgetResponse({ ok: false, ambiguous: true, candidates: [{ id: "111", category: "lesson", text: "foo" }], message: "Multiple" }),
      /111.*foo/,
    );
  });

  it("formats Memory dream status response", () => {
    assert.match(formatMemoryDreamResponse({ ok: true, action: "status", message: "Auto-dreaming: enabled" }), /Dream Status/);
  });

  it("renders read-only formatSettingsResponse without stale terminal-only badges", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-settings-term-"));
    try {
      const piDir = path.join(tmpDir, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "pi-config-settings.json"),
        JSON.stringify({ enforce_agent_routing: "off" }),
        "utf8",
      );
      const keyView = formatSettingsResponse(tmpDir, { key: "enforce_agent_routing", sessionName: "demo" });
      assert.doesNotMatch(keyView, /terminal-only|🔒/);
      assert.match(keyView, /Read-only/);
      assert.match(keyView, /PiDash Settings/);
      const choices = filterSettingKeyChoices("enforce_agent_routing");
      assert.ok(choices.some((c) => c.value === "enforce_agent_routing" && !c.name.includes("🔒")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("names both sources and unioned effective entries when global + untracked project define dangerous_command_allowlist (#1866)", () => {
    const projDir = makeTempDir("discord-settings-union-proj-");
    const globalDir = makeTempDir("discord-settings-union-global-");
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projDir, env: isolatedGitEnv(), stdio: "ignore" });
      fs.mkdirSync(path.join(projDir, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, ".pi", "pi-config-settings.json"),
        JSON.stringify({ dangerous_command_allowlist: ["/srv/project-x"] }),
        "utf8",
      );
      setGlobalSettingsPath(path.join(globalDir, "pi-config-settings.json"));
      fs.writeFileSync(
        path.join(globalDir, "pi-config-settings.json"),
        JSON.stringify({ dangerous_command_allowlist: ["/srv/global-a"] }),
        "utf8",
      );
      clearSettingsCache();

      const keyView = formatSettingsResponse(projDir, { key: "dangerous_command_allowlist", sessionName: "demo" });
      assert.match(keyView, /\[project \+ global\]/);
      assert.match(keyView, /\["\/srv\/global-a","\/srv\/project-x"\]/);

      const summaryView = formatSettingsResponse(projDir, { sessionName: "demo" });
      assert.match(summaryView, /\*\*\[project \+ global\]\*\* `dangerous_command_allowlist`/);
      assert.match(summaryView, /\["\/srv\/global-a","\/srv\/project-x"\]/);
    } finally {
      setGlobalSettingsPath(null);
      clearSettingsCache();
      fs.rmSync(projDir, { recursive: true, force: true });
      fs.rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("redacts inline credentials from formatSettingsResponse output", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "discord-settings-redact-"));
    const syntheticToken = ["ghp", "SyntheticSecretValue987654"].join("_");
    try {
      const piDir = path.join(tmpDir, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "pi-config-settings.json"),
        JSON.stringify({
          dangerous_command_allowlist: [`curl -H 'Authorization: Bearer ${syntheticToken}' https://example.com`],
        }),
        "utf8",
      );
      const keyView = formatSettingsResponse(tmpDir, { key: "dangerous_command_allowlist", sessionName: "demo" });
      assert.doesNotMatch(keyView, new RegExp(syntheticToken));
      assert.match(keyView, /\[REDACTED\]/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
