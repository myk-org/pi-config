import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  DISCORD_AUTOCOMPLETE_LIMIT,
  DISCORD_SLASH_COMMAND_NAMES,
  TASK_ACTION_VALUES,
  TASK_ASSIGNEE_VALUES,
  USAGE_PERIOD_VALUES,
  USAGE_SCOPE_VALUES,
  WORKTREE_ACTION_VALUES,
  buildGuildCommandPayloads,
  buildUsageEmbed,
  filterWorktreeChoices,
  formatWorktreesResponse,
  normalizeTaskId,
  resolveWorktreeTarget,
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

const discordJs = createRequire(import.meta.url)("discord.js");

const commandPayloads = buildGuildCommandPayloads({
  SlashCommandBuilder: discordJs.SlashCommandBuilder,
  ContextMenuCommandBuilder: discordJs.ContextMenuCommandBuilder,
  ApplicationCommandType: discordJs.ApplicationCommandType,
  InteractionContextType: discordJs.InteractionContextType,
  ApplicationIntegrationType: discordJs.ApplicationIntegrationType,
});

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
